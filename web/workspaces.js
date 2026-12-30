// Named workspaces can share a folder, and their leads can work in other folders.
export function workspaceForLead(workspaces, lead) {
  if (lead?.workspaceId) return workspaces.find(w => w.id === lead.workspaceId);
  if (!lead?.workspace) return;
  const matches = workspaces.filter(w => w.path === lead.workspace &&
    (w.computerId || 'local') === (lead.computerId || 'local'));
  return matches.length === 1 ? matches[0] : undefined;
}

export function workspaceConnectorScopesLocked(workspace) {
  // Only customer/family fencedFolder workspaces hard-lock Knowledge & TEVault isolation.
  // Non-fenced workspaces (including encrypted-folder and microvm-luks2) let the operator control
  // what is isolated vs. shared independently.
  return Boolean(workspace?.fencedFolder);
}

export function workspaceFolders(ws) {
  if (Array.isArray(ws?.folders)) return ws.folders;
  return ws?.path ? [{computerId: ws.computerId || 'local', path: ws.path}] : [];
}

export function tesiWorkspaceUrl(ws) {
  if (ws?.managedBy !== 'tesi') return '';
  try {
    const url = new URL(ws.workspaceUrl);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

export function workspacePeople(ws) {
  return (ws?.members || []).map(member => typeof member === 'string' ? member :
    member.displayName || member.name || member.accountId || member.id).filter(Boolean);
}

export function workspaceMembers(ws) {
  if (Array.isArray(ws.computers)) return ws.computers;
  const primary = ws.computerId || 'local';
  const allowed = ws.allowedWorkerComputers ?? [primary];
  return [...new Set([primary, ...allowed])].map(computerId =>
    ({computerId, allowWorkers: allowed.includes(computerId)}));
}

export function computerInventory(configured, connected = [], ws) {
  const hosts = new Map();
  const local = configured?.find(c => c.id === 'local') || {id: 'local', name: 'This computer'};
  for (const c of [local, ...connected.filter(c => c.id === 'local' || String(c.id).startsWith('pair-'))]) {
    if (c.id) hosts.set(c.id, {...hosts.get(c.id), ...c});
  }
  for (const {computerId} of ws ? workspaceMembers(ws) : []) {
    if (computerId?.startsWith('pair-') && !hosts.has(computerId)) hosts.set(computerId, {id: computerId, name: displayComputerName(computerId), status: 'unavailable'});
  }
  return [...hosts.values()];
}

export function workspaceFolderForComputer(ws, computerId, fallback = '') {
  const id = String(computerId || '').trim();
  if (ws && id) {
    const match = workspaceFolders(ws).find(f => f && f.computerId === id && typeof f.path === 'string' && f.path.trim());
    if (match) return match.path.trim();
  }
  return typeof fallback === 'string' ? fallback : '';
}

export function workspaceCrossComputerMode(ws) {
  if (!ws || typeof ws !== 'object') return 'workspace';
  if (ws.fencedFolder) return 'workspace';
  const raw = ws.policy?.crossComputerAccess || ws.crossComputerAccess;
  return ['shared', 'workspace', 'local'].includes(raw) ? raw : 'workspace';
}

export function workerComputers(workspaces, lead, inventory) {
  const ws = workspaceForLead(workspaces, lead);
  if (!ws && lead?.workspaceId) return [];
  const crossMode = workspaceCrossComputerMode(ws);
  if (crossMode === 'local') {
    return inventory.filter(c => c.id === 'local' && c.workAllowed !== false &&
      c.reachable !== false && !['offline', 'paused', 'unavailable'].includes(c.status));
  }
  const allowed = (ws && crossMode !== 'shared')
    ? new Set(workspaceMembers(ws).filter(m => m.allowWorkers !== false).map(m => m.computerId))
    : null;
  if (allowed && lead?.id && !allowed.has(lead.computerId || 'local')) return [];
  if (allowed && lead?.provider === 'custom' && !allowed.has('local')) return [];
  return inventory.filter(c => !c.id.startsWith('pair-') && (!allowed || allowed.has(c.id)) && c.workAllowed !== false &&
    c.reachable !== false && !['offline', 'paused', 'unavailable'].includes(c.status));
}

// Offer local and paired workstations that the workspace permits, keyed by device identity.
export function workerDispatchComputers(workspaces, lead, inventory, fleetComputers = [], connectDevices = []) {
  const base = workerComputers(workspaces, lead, inventory).filter(c => c.id === 'local');
  const ws = workspaceForLead(workspaces, lead);
  if (!ws && lead?.workspaceId) return [];
  const crossMode = workspaceCrossComputerMode(ws);
  if (crossMode === 'local') return base;
  const allowed = (ws && crossMode !== 'shared')
    ? new Set(workspaceMembers(ws).filter(m => m.allowWorkers !== false).map(m => m.computerId))
    : null;
  if (allowed && lead?.id && !allowed.has(lead.computerId || 'local')) return [];
  if (lead?.provider === 'custom') return base;
  const out = [...base];
  const seenIds = new Set(out.map(c => c.id));
  const connById = new Map();
  for (const d of Array.isArray(connectDevices) ? connectDevices : []) {
    if (d && d.id && d.id !== 'local' && d.transport !== 'local') connById.set(d.id, d);
  }
  const addPeer = ({ id, computerId, pairId, name, platform, folder, status, clis, allowWorkers, policyAllowWorkers, deviceWorkAllowed, workAllowed }) => {
    const keyId = pairId || id || computerId;
    if (!keyId || keyId === 'local' || seenIds.has(keyId)) return;
    if (['offline', 'paused', 'unavailable', 'unknown', 'disconnected'].includes(String(status || '').toLowerCase())) return;
    if (allowWorkers === false || policyAllowWorkers === false || deviceWorkAllowed === false || workAllowed === false) return;
    if (allowed && !allowed.has(keyId) && !(computerId && allowed.has(computerId))) return;
    const displayName = name || keyId;
    seenIds.add(keyId);
    if (computerId) seenIds.add(computerId);
    out.push({
      id: keyId,
      computerId: computerId || keyId,
      connectedPairId: pairId || (keyId.startsWith('pair-') ? keyId : null),
      name: displayName,
      platform: platform || '',
      folder: workspaceFolderForComputer(ws, keyId, folder || ''),
      transport: 'Connect',
      status: status || 'connected',
      allowLeads: true,
      allowWorkers: true,
      workAllowed: true,
      reachable: true,
      ...(Array.isArray(clis) && clis.length ? { clis: [...clis] } : {}),
      isConnectComputer: true,
      isConnectWorker: true,
    });
  };
  for (const fc of Array.isArray(fleetComputers) ? fleetComputers : []) {
    if (!fc || fc.transport === 'local' || fc.computerId === 'local') continue;
    const pairId = fc.connectedPairId || (String(fc.computerId || '').startsWith('pair-') ? fc.computerId : null);
    if (!pairId) continue;
    const conn = connById.get(pairId) || null;
    addPeer({
      id: pairId,
      computerId: fc.computerId,
      pairId,
      name: conn?.name || fc.label || fc.name || pairId,
      platform: fc.platform || conn?.platform || '',
      folder: fc.folder || conn?.folder || '',
      status: conn?.status || fc.status || 'connected',
      clis: Array.isArray(conn?.clis) && conn.clis.length ? conn.clis : fc.clis,
      allowWorkers: fc.allowWorkers,
      policyAllowWorkers: fc.policyAllowWorkers,
      deviceWorkAllowed: fc.deviceWorkAllowed,
      workAllowed: conn ? conn.workAllowed : fc.allowWorkers,
    });
  }
  for (const d of connById.values()) {
    addPeer({
      id: d.id,
      computerId: d.id,
      pairId: d.id.startsWith('pair-') ? d.id : null,
      name: d.name || d.id,
      platform: d.platform || '',
      folder: d.folder || '',
      status: d.status || 'connected',
      clis: d.clis,
      allowWorkers: d.allowWorkers,
      policyAllowWorkers: d.allowWorkers,
      deviceWorkAllowed: d.workAllowed,
      workAllowed: d.workAllowed,
    });
  }
  return out;
}

// Workspace computers that cannot currently host a new lead, with the reason: Viewer only, Offline,
// Paused, or unavailable. Online work-allowed Connect workstations are full selectable lead hosts
// in leadComputers, so they never appear here.
export function workspaceOtherComputers(ws, leadComputers, device) {
  if (!ws) return [];
  const can = new Set(leadComputers.map(c => c.id));
  return workspaceMembers(ws).filter(m => (m?.computerId === 'local' || m?.computerId?.startsWith('pair-')) && !can.has(m.computerId)).map(m => {
    const known = device(m.computerId) || {};
    const name = known.name || displayComputerName(m.computerId);
    const paired = m.computerId.startsWith('pair-');
    const role = m.allowWorkers === false || known.allowWorkers === false ||
        known.policyAllowWorkers === false || known.deviceWorkAllowed === false ? 'Viewer only'
      : known.status === 'offline' ? 'Offline'
      : known.status === 'paused' ? 'Paused'
      : known.workAllowed === false ? 'Viewer only'
      : paired ? 'Connect unavailable'
      : 'Lead unavailable';
    return {computerId: m.computerId, name, role, label: `${name} (${role})`};
  });
}

export function workspaceGroups(workspaces, leads, includeEmpty, basename) {
  const groups = new Map();
  function group(ws, lead) {
    const id = ws?.id || lead?.workspaceId || '';
    const computerId = ws?.computerId || lead?.computerId || 'local';
    const workspace = ws ? ws.path || '' : lead?.workspace || '~/workspace/teharness';
    const key = JSON.stringify(id ? [id] : [computerId, workspace]);
    if (!groups.has(key)) groups.set(key, {
      key, id, computerId, workspace, label: ws?.name || id || basename(workspace),
      isGitRepo: Boolean(ws?.isGitRepo), leads: [],
    });
    return groups.get(key);
  }
  if (includeEmpty) for (const ws of workspaces) group(ws);
  for (const lead of leads) {
    const g = group(workspaceForLead(workspaces, lead), lead);
    g.leads.push(lead);
    if (lead.isGitRepo) g.isGitRepo = true;
  }
  return [...groups.values()];
}

export function workspaceSwitchComputer(ws, lead, inventory, fleetComputers = [], connectDevices = []) {
  const choices = workerDispatchComputers([ws], {workspaceId: ws.id, provider: lead.provider}, inventory, fleetComputers, connectDevices);
  return choices.find(c => c.id === lead.computerId)?.id ||
    choices.find(c => c.id === ws.computerId)?.id || choices[0]?.id;
}

function normComputerKey(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function displayComputerName(...values) {
  for (const value of values) {
    const name = String(value || '').trim();
    if (name && !/^(?:pair-[0-9a-f]{32}|device-[0-9a-f]{24}|dev-[0-9a-f]{24})$/i.test(name)) return name;
  }
  return 'Connected computer';
}

function platformDisplayLabel(platform) {
  const p = String(platform || '').trim().toLowerCase();
  if (!p) return '';
  if (p === 'win32' || p === 'windows') return 'Windows';
  if (p === 'darwin' || p === 'macos') return 'macOS';
  if (p === 'linux') return 'Linux';
  return String(platform).trim();
}

function normalizeResourceMetrics(raw, fallback = null) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const b = fallback && typeof fallback === 'object' ? fallback : {};
  const numPos = (...vals) => {
    for (const v of vals) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  };
  const numNonNeg = (...vals) => {
    for (const v of vals) {
      if (v === null || v === undefined || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return null;
  };
  const totalMemBytes = numPos(a.totalMemBytes, a.totalBytes, b.totalMemBytes, b.totalBytes);
  const availMemBytes = numNonNeg(a.availMemBytes, a.availableBytes, b.availMemBytes, b.availableBytes);
  const cpuCount = numPos(a.cpuCount, a.cores, b.cpuCount, b.cores);
  const cpuBusyPercent = numNonNeg(a.cpuBusyPercent, b.cpuBusyPercent);
  const load1m = numNonNeg(a.load1m, b.load1m);
  const freeDiskBytes = numNonNeg(a.freeDiskBytes, b.freeDiskBytes);
  const resourceNote = a.resourceNote || b.resourceNote || null;
  if (totalMemBytes === null && availMemBytes === null && cpuCount === null && cpuBusyPercent === null && load1m === null && freeDiskBytes === null && !resourceNote) {
    return null;
  }
  return {
    totalMemBytes,
    availMemBytes,
    totalBytes: totalMemBytes,
    availableBytes: availMemBytes,
    cpuCount,
    cores: cpuCount,
    cpuBusyPercent,
    load1m,
    freeDiskBytes,
    resourceNote,
  };
}

export function formatComputerResourcesSummary(resources, { compact = false } = {}) {
  if (!resources || typeof resources !== 'object') return '';
  const parts = [];
  if (Number.isFinite(resources.totalMemBytes) && resources.totalMemBytes > 0) {
    const totG = resources.totalMemBytes / (1024 ** 3);
    if (Number.isFinite(resources.availMemBytes) && resources.availMemBytes >= 0) {
      const freeG = resources.availMemBytes / (1024 ** 3);
      parts.push(compact
        ? `${freeG.toFixed(1)}/${totG.toFixed(0)}G`
        : `${freeG.toFixed(1)}/${totG.toFixed(1)} GiB free`);
    } else {
      parts.push(compact ? `${totG.toFixed(0)}G RAM` : `${totG.toFixed(1)} GiB RAM`);
    }
  }
  if (Number.isFinite(resources.cpuCount) && resources.cpuCount > 0) {
    const busy = Number.isFinite(resources.cpuBusyPercent) ? ` (${Math.round(resources.cpuBusyPercent)}%)` : '';
    parts.push(compact ? `${resources.cpuCount}c${busy}` : `${resources.cpuCount} cores${busy}`);
  }
  if (Number.isFinite(resources.load1m)) {
    parts.push(compact ? `ld ${resources.load1m.toFixed(1)}` : `load ${resources.load1m.toFixed(2)}`);
  }
  if (Number.isFinite(resources.freeDiskBytes) && resources.freeDiskBytes >= 0) {
    const diskG = resources.freeDiskBytes / (1024 ** 3);
    const diskStr = diskG >= 1024 ? `${(diskG / 1024).toFixed(1)}T` : `${Math.round(diskG)}G`;
    parts.push(compact ? `${diskStr} disk` : `${diskStr} disk free`);
  }
  if (!parts.length && resources.resourceNote) return String(resources.resourceNote);
  return parts.join(' · ');
}

// A pair owns its canonical ID. A device alias identifies it only when one pair claims that alias.
export function connectedComputerIndex(computers) {
  const index = new Map();
  for (const host of computers) {
    for (const id of host.ids || []) {
      if (!id) continue;
      if (!index.has(id) || index.get(id)?.id === host.id) index.set(id, host);
      else index.set(id, null);
    }
  }
  for (const host of computers) if (host.id) index.set(host.id, host);
  return index;
}

// Inventory of the local hub and its paired computers, using stable pair and device IDs.
// Fleet/FRA peers (`fleetComputers`), live ToolsEnabled Connect broker devices (`connectDevices`),
// live per-computer resource probes (`resourcesById`, `localTelemetry`), and per-workspace roles (`workspaces`).
export function allConnectedComputers({
  configured = [],
  fleetComputers = [],
  connectDevices = [],
  resourcesById = {},
  launchComputers = [],
  localTelemetry = null,
  workspaces = [],
  localComputerId = null,
} = {}) {
  const entries = [];
  const byId = new Map();

  const register = (entry) => {
    entries.push(entry);
    for (const id of entry.ids) if (id) byId.set(id, entry);
  };

  const linkAliases = (entry, ids = []) => {
    for (const id of ids) {
      if (id && !entry.ids.includes(id)) {
        entry.ids.push(id);
        byId.set(id, entry);
      }
    }
  };

  const findExisting = ({ local, ids = [] }) => {
    if (local) return entries.find((e) => e.local) || null;
    for (const id of ids) {
      if (id && byId.has(id)) return byId.get(id);
    }
    return null;
  };

  const addTransport = (entry, transport) => {
    if (transport && !entry.transports.includes(transport)) entry.transports.push(transport);
  };

  const mergeClis = (entry, list) => {
    if (!Array.isArray(list)) return;
    for (const cli of list) {
      if (cli && !entry.clis.includes(cli)) entry.clis.push(cli);
    }
  };

  // Saved SSH profiles are configuration, not paired devices.
  const c = (Array.isArray(configured) ? configured : []).find(row => row?.id === 'local' || row?.local) || {};
  register({
    id: 'local', ids: ['local'], name: displayComputerName(c.name, 'This computer'),
    genericLocalName: !c.name || /^this computer$/i.test(String(c.name).trim()), local: true,
    platform: c.platform || '', transports: ['Local'], sshTarget: null, sshStatus: 'online',
    connectStatus: null, fleetKnown: false, allowLeads: true,
    allowWorkers: c.allowWorkers !== false && c.workAllowed !== false,
    folder: c.folder || c.home || null, clis: Array.isArray(c.clis) ? [...c.clis] : [],
    resources: normalizeResourceMetrics(c.probe?.resources), error: c.probe?.error || null,
  });

  // 2. Fleet / FRA computers (`state.fleet.computers`): hostname, OS platform, folder, allowWorkers, pairId.
  const localFleetRow = fc => fc.transport === 'local' || fc.computerId === 'local'
    || Boolean(localComputerId && fc.computerId === localComputerId);
  const fleet = (Array.isArray(fleetComputers) ? fleetComputers : []).filter(fc =>
    fc && (
      localFleetRow(fc)
      || fc.connectedPairId
      || String(fc.computerId || '').startsWith('pair-')
      || String(fc.computerId || '').startsWith('device-')
      || /connect|fra/i.test(String(fc.transport || ''))
    ));
  const aliases = fleet.map(fc => ({
    id: localFleetRow(fc) ? 'local' : fc.connectedPairId || fc.computerId,
    ids: [fc.computerId, fc.connectedPairId],
  }));
  const fleetIndex = connectedComputerIndex(aliases);
  for (const [i, fc] of fleet.entries()) {
    const isLocal = localFleetRow(fc);
    const ids = aliases[i].ids.filter(id => id && fleetIndex.get(id)?.id === aliases[i].id);
    const label = fc.label || fc.name || fc.computerId || '';
    let entry = findExisting({ local: isLocal, ids });
    if (!entry) {
      entry = {
        id: fc.connectedPairId || fc.computerId || normComputerKey(label) || 'remote',
        ids: [...ids],
        name: displayComputerName(label),
        genericLocalName: false,
        local: isLocal,
        platform: fc.platform || '',
        transports: [],
        sshTarget: null,
        sshStatus: null,
        connectStatus: fc.status || null,
        fleetKnown: true,
        allowLeads: isLocal || fc.allowWorkers !== false,
        allowWorkers: fc.allowWorkers !== false,
        folder: fc.folder || null,
        clis: [],
        resources: null,
        error: null,
      };
      register(entry);
    } else {
      entry.fleetKnown = true;
      linkAliases(entry, ids);
      if (label && entry.genericLocalName) {
        entry.name = label;
        entry.genericLocalName = false;
      }
      if (!entry.platform && fc.platform) entry.platform = fc.platform;
      if (fc.folder && (!entry.folder || entry.folder === '~')) entry.folder = fc.folder;
      if (fc.allowWorkers === false && !entry.sshTarget && !entry.local) entry.allowWorkers = false;
      else if (fc.allowWorkers === true) entry.allowWorkers = true;
    }
    mergeClis(entry, fc.clis);
    addTransport(entry, isLocal ? 'Local' : 'Connect');
  }

  // 3. Live ToolsEnabled Connect broker devices (`/api/connected-computers` or `/api/computers/resources` `devices`).
  for (const d of Array.isArray(connectDevices) ? connectDevices : []) {
    if (!d) continue;
    const isLocal = d.id === 'local' || d.transport === 'local';
    const ids = [d.id].filter(Boolean);
    const label = d.name || d.id || '';
    let entry = findExisting({ local: isLocal, ids });
    if (!entry) {
      entry = {
        id: d.id || normComputerKey(label) || 'connect',
        ids: [...ids],
        name: displayComputerName(label),
        genericLocalName: false,
        local: isLocal,
        platform: d.platform || '',
        transports: [],
        sshTarget: null,
        sshStatus: null,
        connectStatus: d.status || null,
        fleetKnown: false,
        allowLeads: isLocal || (d.status === 'connected' ? d.workAllowed !== false : true),
        allowWorkers: d.status === 'connected' ? d.workAllowed !== false : true,
        folder: d.folder || null,
        clis: Array.isArray(d.clis) ? [...d.clis] : [],
        resources: normalizeResourceMetrics(d.resources, d.resourceNote ? { resourceNote: d.resourceNote } : null),
        error: null,
      };
      register(entry);
    } else {
      linkAliases(entry, ids);
      if (label && entry.genericLocalName) {
        entry.name = label;
        entry.genericLocalName = false;
      }
      if (!entry.platform && d.platform) entry.platform = d.platform;
      if (d.folder && (!entry.folder || entry.folder === '~')) entry.folder = d.folder;
      mergeClis(entry, d.clis);
      if (d.resources || d.resourceNote) {
        entry.resources = normalizeResourceMetrics(
          d.resources || { resourceNote: d.resourceNote },
          entry.resources
        );
      }
      entry.connectStatus = d.status || entry.connectStatus;
      if (d.workAllowed === true) entry.allowWorkers = true;
      else if (d.status === 'connected' && d.workAllowed === false && !entry.sshTarget && !entry.local) entry.allowWorkers = false;
    }
    addTransport(entry, isLocal ? 'Local' : 'Connect');
  }

  // 4. Attach per-computer live resource probes (`resourcesById`), live scheduler CPU readings (`launchComputers`),
  //    and local telemetry fallback so Connected Computers and Launch capacity always report consistent readings.
  const resMap = resourcesById && typeof resourcesById === 'object' ? resourcesById : {};
  const launchById = new Map();
  for (const lc of Array.isArray(launchComputers) ? launchComputers : []) {
    if (lc && typeof lc.id === 'string') launchById.set(lc.id, lc);
  }
  for (const entry of entries) {
    for (const id of entry.ids) {
      const probeRes = resMap[id];
      if (!probeRes || typeof probeRes !== 'object') continue;
      if (!entry.platform && probeRes.platform) entry.platform = probeRes.platform;
      mergeClis(entry, probeRes.clis);
      entry.resources = normalizeResourceMetrics(probeRes, entry.resources);
    }
    const normEntryName = normComputerKey(entry.name);
    const liveMatches = [];
    const seenLaunchIds = new Set();
    for (const id of [...entry.ids, ...(entry.local ? ['local'] : [])]) {
      const lc = launchById.get(id);
      if (lc && !seenLaunchIds.has(lc.id)) {
        seenLaunchIds.add(lc.id);
        liveMatches.push(lc);
      }
    }
    if (normEntryName && !entry.local) {
      for (const lc of launchById.values()) {
        if (!lc || seenLaunchIds.has(lc.id) || lc.id === 'local') continue;
        if (normComputerKey(lc.baseName || lc.name) === normEntryName) {
          seenLaunchIds.add(lc.id);
          liveMatches.push(lc);
        }
      }
    }
    const onlineLive = liveMatches.filter((lc) => lc.status !== 'offline');
    if (onlineLive.length && !entry.viewerOnly && entry.allowWorkers !== false) {
      const liveOverride = {};
      const cpus = onlineLive.map((lc) => lc.cpuPercent).filter(Number.isFinite);
      const cores = onlineLive.map((lc) => lc.cores).filter((c) => Number.isFinite(c) && c > 0);
      if (cpus.length) liveOverride.cpuBusyPercent = Math.max(...cpus);
      if (cores.length) liveOverride.cpuCount = Math.max(...cores);
      if (Object.keys(liveOverride).length) {
        entry.resources = normalizeResourceMetrics(liveOverride, entry.resources);
      }
    }
    if (entry.local && localTelemetry && typeof localTelemetry === 'object') {
      const totGiB = Number(localTelemetry.hostRamTotalGiB);
      const usedGiB = Number(localTelemetry.hostRamUsedGiB);
      const fallback = {
        totalMemBytes: Number.isFinite(totGiB) && totGiB > 0 ? Math.round(totGiB * (1024 ** 3)) : null,
        availMemBytes: (Number.isFinite(totGiB) && totGiB > 0 && Number.isFinite(usedGiB) && usedGiB >= 0)
          ? Math.max(0, Math.round((totGiB - usedGiB) * (1024 ** 3))) : null,
        cpuCount: Number.isFinite(Number(localTelemetry.hostCpuCount)) ? Number(localTelemetry.hostCpuCount) : null,
        load1m: Number.isFinite(Number(localTelemetry.hostLoad1m)) ? Number(localTelemetry.hostLoad1m) : null,
      };
      entry.resources = normalizeResourceMetrics(entry.resources, fallback);
    }
  }

  // 4b. Map unique normalized connected computer names to legacy saved SSH profile IDs (read-only alias list
  //     for lead-count attribution so SSH leads stay counted under the single connected host without creating
  //     duplicate computer rows or merging SSH profiles into connected device status).
  const sshAliasIdsByEntry = new Map();
  const remoteNameCounts = new Map();
  for (const e of entries) {
    if (e.local) continue;
    const key = normComputerKey(e.name);
    if (!key) continue;
    remoteNameCounts.set(key, (remoteNameCounts.get(key) || 0) + 1);
  }
  const configuredSsh = (Array.isArray(configured) ? configured : []).filter(
    (row) => row && row.id && row.id !== 'local' && !row.local && row.sshTarget
  );
  for (const e of entries) {
    if (e.local) continue;
    const key = normComputerKey(e.name);
    if (!key || remoteNameCounts.get(key) !== 1) continue;
    const matched = configuredSsh
      .filter((row) => normComputerKey(row.name || row.id) === key && !e.ids.includes(row.id))
      .map((row) => row.id);
    if (matched.length) sshAliasIdsByEntry.set(e, matched);
  }

  // 5. Normalize status, capability role, per-workspace roles, transport label, and display order.
  const wsList = Array.isArray(workspaces) ? workspaces : [];
  const transportOrder = { Local: 0, Connect: 1, SSH: 2 };
  const normalized = entries.map((e) => {
    let status = 'unchecked';
    if (e.local) status = 'online';
    else if (e.connectStatus === 'connected' || e.sshStatus === 'online') status = 'online';
    else if (e.connectStatus === 'paused') status = 'paused';
    else if (e.connectStatus === 'offline' || e.sshStatus === 'offline') status = 'offline';
    else if (e.fleetKnown) status = 'connected';

    const viewerOnly = !e.local && e.allowWorkers === false;
    const allowLeads = e.local || (!viewerOnly && (e.allowLeads || Boolean(e.sshTarget) || e.transports.includes('Connect')));
    const roleLabel = e.local
      ? 'This computer'
      : viewerOnly
        ? 'Viewer only'
        : allowLeads
          ? 'Leads + Workers'
          : 'Workers';
    const transports = [...e.transports].sort((a, b) => (transportOrder[a] ?? 9) - (transportOrder[b] ?? 9));

    const idSet = new Set(e.ids);
    if (e.local) idSet.add('local');
    const workspaceRoles = [];
    for (const ws of wsList) {
      if (!ws?.id) continue;
      const members = workspaceMembers(ws).filter((m) => m?.computerId && idSet.has(m.computerId));
      const isPrimary = idSet.has(ws.computerId || 'local');
      if (!members.length && !isPrimary) continue;
      const wsAllowsWorkers = isPrimary || members.some((m) => m.allowWorkers !== false);
      const isWsViewer = !isPrimary && (!wsAllowsWorkers || viewerOnly);
      const role = isPrimary
        ? 'Primary'
        : isWsViewer
          ? 'Viewer'
          : allowLeads
            ? 'Leads+Work'
            : 'Workers';
      const roleLong = isPrimary
        ? 'Primary'
        : isWsViewer
          ? 'Viewer'
          : allowLeads
            ? 'Leads + Workers'
            : 'Workers';
      workspaceRoles.push({
        workspaceId: ws.id,
        workspaceName: ws.name || ws.id,
        role,
        roleLong,
        isPrimary,
        allowWorkers: !isWsViewer,
        viewerOnly: isWsViewer,
      });
    }

    let resources = e.resources;
    if (!resources && viewerOnly) resources = { resourceNote: 'Viewer-only (no worker probe)' };
    else if (!resources && status === 'offline') resources = { resourceNote: 'Offline' };
    else if (!resources && status === 'paused') resources = { resourceNote: 'Paused' };

    return {
      id: e.id,
      ids: e.ids,
      ...(sshAliasIdsByEntry.has(e) ? { sshAliasIds: sshAliasIdsByEntry.get(e) } : {}),
      name: e.name,
      local: e.local,
      status,
      online: status === 'online' || status === 'connected',
      platform: e.platform || '',
      platformLabel: platformDisplayLabel(e.platform),
      transports,
      transportLabel: transports.join(' + ') || 'Local',
      sshTarget: e.sshTarget,
      allowLeads,
      allowWorkers: !viewerOnly,
      viewerOnly,
      roleLabel,
      workspaceRoles,
      folder: e.folder,
      clis: e.clis,
      resources,
      error: e.error,
    };
  });

  const rank = (c) => {
    if (c.local) return 0;
    if (c.online && !c.viewerOnly) return 1;
    if (c.online && c.viewerOnly) return 2;
    if (c.status === 'paused') return 3;
    if (c.status === 'offline') return 4;
    return 5;
  };
  normalized.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return normalized;
}

// Accounts belong to the launch computer. Connect currently advertises vendors only.
export function spawnAccountChoices(accounts, computer, provider, model) {
  if (!Array.isArray(accounts) || !computer?.id || computer.transport?.toLowerCase() === 'connect') return [];
  return accounts.filter(account => {
    if (!account.id || account.authKind !== 'local-cli' || account.provider !== provider
        || (account.computerId || 'local') !== computer.id) return false;
    if (!account.enabled || account.needsSignIn || account.isLimited
        || account.catalog?.placeholder || account.catalog?.status === 'unavailable') return false;
    if (computer.id !== 'local' && !account.profileDir?.trim()) return false;
    if (account.roleGrant && !['both', 'lead'].includes(account.roleGrant)) return false;
    const grants = account.modelGrants || {};
    return !model || !Object.keys(grants).length || ['both', 'lead'].includes(grants[model]);
  });
}
