import { connectedComputerIndex } from './workspaces.js';

function matches(scope, entry) {
  return (!scope.workspaceId || scope.workspaceId === entry.workspaceId)
    && (!scope.computerId || scope.computerId === entry.computerId);
}

const SOURCE = { pair: 'Workspace + computer', computer: 'Computer', workspace: 'Workspace' };

// Readings as people read them: one decimal for CPU, two for load. Unknown values stay unknown.
export function formatLaunchPercent(value) {
  return Number.isFinite(value) ? `${Number(value.toFixed(1))}%` : 'Unavailable';
}

export function formatLaunchLoad(value) {
  return Number.isFinite(value) ? String(Number(value.toFixed(2))) : 'Unavailable';
}

export function launchCapacity(state, scope, connected = []) {
  const { workspaceId, computerId } = scope;
  const { used, limit, slots = [], waits = [], computers = [] } = state.launchStatus || {};
  const workspaces = state.workspaces || [];
  const workspace = workspaces.find(row => row.id === workspaceId);
  const byAlias = connectedComputerIndex(connected);
  const hostId = id => byAlias.get(id)?.id || id;
  const sshIds = new Set((state.computers || []).filter(host => host.sshTarget).map(host => host.id));
  for (const route of computers) if (route.route === 'SSH') sshIds.add(route.id);
  const byHost = new Map();
  const byHostRoutes = new Map();
  const addHostRoute = (id, route) => {
    const list = byHostRoutes.get(id) || [];
    list.push(route);
    byHostRoutes.set(id, list);
  };
  for (const route of computers) {
    const display = byAlias.get(route.id);
    if (!route.id || sshIds.has(route.id) || display?.viewerOnly || display?.allowWorkers === false) continue;
    if (!display && route.id !== 'local' && !route.id.startsWith('pair-')) continue;
    const id = hostId(route.id);
    const current = byHost.get(id);
    const allowed = workspace?.allowedWorkerComputers || [];
    if (workspace && !allowed.some(member => !sshIds.has(member) && hostId(member) === id)) continue;
    addHostRoute(id, route);
    // Use the scheduler route that the workspace grants when available. Prefer the pair ID on a tie.
    const rank = Number(allowed.includes(route.id)) * 2 + Number(route.id === id);
    if (!current || rank > current.rank) byHost.set(id, { route, display, rank });
  }
  // Link online alternate routes (e.g. legacy SSH route to the same physical machine) so a
  // CPU/load-blocked host cannot look Ready via a stale Connect reading, while never conflating
  // two distinct pairings that happen to share a display name.
  const nameHostCounts = new Map();
  const nameToHost = new Map();
  for (const [host, { route, display }] of byHost.entries()) {
    const norm = String(display?.name || route.name || '').trim().toLowerCase();
    if (!norm) continue;
    nameHostCounts.set(norm, (nameHostCounts.get(norm) || 0) + 1);
    nameToHost.set(norm, host);
  }
  for (const route of computers) {
    if (!route?.id || !sshIds.has(route.id)) continue;
    const aliasHost = byAlias.get(route.id)?.id;
    if (aliasHost && byHost.has(aliasHost)) {
      addHostRoute(aliasHost, route);
      continue;
    }
    const norm = String(route.name || '').trim().toLowerCase();
    if (norm && nameHostCounts.get(norm) === 1) {
      addHostRoute(nameToHost.get(norm), route);
    }
  }
  const targets = [...byHost.entries()].map(([host, { route, display }]) => {
    const allowed = workspace?.allowedWorkerComputers || [];
    // The limits API accepts the exact membership ID, even on older hubs reporting the other alias.
    const id = !workspace || allowed.includes(route.id) ? route.id
      : allowed.find(member => !sshIds.has(member) && hostId(member) === host);
    return { ...route, id, name: display?.name || route.name, status: display?.status || route.status };
  });
  const eligible = targets.map(row => {
    const sameName = targets.some(other => other.id !== row.id && other.name === row.name);
    return { ...row, baseName: row.name, routeTag: sameName ? row.id : '',
      name: sameName ? `${row.name} · ${row.id}` : row.name };
  });
  const workspaceName = id => workspaces.find(row => row.id === id)?.name || 'Workspace unavailable';
  const computerName = id => eligible.find(row => hostId(row.id) === hostId(id))?.name
    || (sshIds.has(id) ? 'SSH worker host' : id ? 'Computer unavailable' : 'Placement pending');
  const onHost = (selection, entry) => (!selection.workspaceId || selection.workspaceId === entry.workspaceId)
    && (!selection.computerId || hostId(selection.computerId) === hostId(entry.computerId));
  // Admission caps are enforced on exact route IDs; the machine row includes all of its identified slots.
  const count = selection => slots.filter(slot => matches(selection, slot)).length;
  const selectedSlots = slots.filter(slot => onHost(scope, slot));
  const unlistedSlots = selectedSlots.filter(slot => !byHost.has(hostId(slot.computerId)));
  const sshRunning = unlistedSlots.filter(slot => sshIds.has(slot.computerId)).length;
  const otherRunning = unlistedSlots.length - sshRunning;
  const rulesFor = selection => {
    const rules = (state.launchOverrides || []).filter(rule => matches(rule, selection));
    return {
      workspace: rules.find(rule => rule.workspaceId && !rule.computerId),
      computer: rules.find(rule => !rule.workspaceId && rule.computerId),
      pair: rules.find(rule => rule.workspaceId && rule.computerId),
    };
  };
  // Same precedence as the hub: workspace, then computer, then the workspace + computer pair.
  const limitsFor = selection => {
    const rules = rulesFor(selection);
    const ordered = ['workspace', 'computer', 'pair'].filter(kind => rules[kind]);
    const threshold = field => {
      const kind = ordered.findLast(key => Object.hasOwn(rules[key].limits, field));
      return { value: kind ? rules[kind].limits[field] : state[field], source: kind ? SOURCE[kind] : 'Hub default' };
    };
    const kindOf = field => ordered.findLast(key => Object.hasOwn(rules[key].limits, field)) || 'hub';
    return { rules, ordered, cpu: threshold('maxCpuPercent'), load: threshold('maxLoadPerCore'),
      cpuKind: kindOf('maxCpuPercent'), loadKind: kindOf('maxLoadPerCore') };
  };
  const selectedComputer = eligible.find(row => hostId(row.id) === hostId(computerId));
  const selected = limitsFor({workspaceId, computerId: selectedComputer?.id || computerId});
  const rows = eligible.map(row => {
    const rowScope = { workspaceId, computerId: row.id };
    const { rules, ordered, cpu, load, cpuKind, loadKind } = limitsFor(rowScope);
    const offline = row.status === 'offline';
    const host = hostId(row.id);
    const siblings = (byHostRoutes.get(host) || [row]).filter(r => r.status !== 'offline');
    let verdict = row.admission?.[workspaceId || ''] ?? row.admission?.[''];
    let cpuPercent = row.cpuPercent;
    let loadPerCore = row.loadPerCore;
    if (!offline && siblings.length) {
      const cpuVals = siblings.map(s => s.cpuPercent).filter(Number.isFinite);
      const loadVals = siblings.map(s => s.loadPerCore).filter(Number.isFinite);
      if (cpuVals.length) cpuPercent = Math.max(...cpuVals);
      if (loadVals.length) loadPerCore = Math.max(...loadVals);
      if (verdict?.ok !== false) {
        const blocked = siblings
          .map(s => s.admission?.[workspaceId || ''] ?? s.admission?.[''])
          .find(v => v && v.ok === false);
        if (blocked) verdict = blocked;
      }
    }
    const caps = ordered.map(kind => rules[kind])
      .filter(rule => Number.isSafeInteger(rule.limits.maxConcurrentClis))
      .map(rule => ({ used: count(rule), limit: rule.limits.maxConcurrentClis }));
    // The cap closest to full; on a tie the narrower scope, which is listed later.
    const tightest = caps.reduce((best, cap) => (!best || cap.limit - cap.used <= best.limit - best.used ? cap : best), null);
    return {
      ...row,
      cpuPercent,
      loadPerCore,
      used: slots.filter(slot => onHost(rowScope, slot)).length,
      waiting: waits.filter(wait => onHost(rowScope, wait)).length,
      cpuLimit: cpu.value,
      loadLimit: load.value,
      cpuKind,
      loadKind,
      slotCap: tightest,
      state: offline ? 'offline' : verdict ? (verdict.ok ? 'ready' : 'waiting') : 'unknown',
      reason: offline ? 'Offline' : verdict && !verdict.ok ? verdict.message : '',
    };
  });
  const inSelection = computerId ? rows.filter(row => row.id === selectedComputer?.id) : rows;
  const ready = inSelection.filter(row => row.state === 'ready');
  const known = inSelection.every(row => row.state !== 'unknown');
  const where = workspace ? ` in ${workspace.name}` : '';
  const viewerOnlyInScope = [];
  const seenViewerHosts = new Set();
  for (const comp of Array.isArray(connected) ? connected : []) {
    if (!comp?.id || comp.local) continue;
    if (!(comp.viewerOnly || comp.allowWorkers === false)) continue;
    if (comp.status === 'offline') continue;
    const id = hostId(comp.id);
    if (seenViewerHosts.has(id)) continue;
    if (computerId && hostId(computerId) !== id) continue;
    if (workspace) {
      const compIds = new Set([id, comp.id, ...(Array.isArray(comp.ids) ? comp.ids : [])].filter(Boolean));
      const wsMembers = [
        workspace.computerId,
        ...(Array.isArray(workspace.computers) ? workspace.computers.map(m => m?.computerId) : []),
        ...(Array.isArray(workspace.allowedWorkerComputers) ? workspace.allowedWorkerComputers : []),
      ].filter(Boolean);
      if (!wsMembers.some(member => compIds.has(member) || compIds.has(hostId(member)))) continue;
    }
    seenViewerHosts.add(id);
    viewerOnlyInScope.push(comp);
  }
  const viewerOnlyNames = viewerOnlyInScope.map(c => c.name || c.id);
  const viewerOnlyNotice = viewerOnlyNames.length === 1
    ? `${viewerOnlyNames[0]} is connected via ToolsEnabled Connect (Viewer only — switch to Work computer in Connected Computers below to run launches${where}).`
    : viewerOnlyNames.length > 1
      ? `${viewerOnlyNames.join(', ')} are connected via ToolsEnabled Connect (Viewer only — switch to Work computer in Connected Computers below to run launches${where}).`
      : '';
  const summaryText = !inSelection.length ? (viewerOnlyNotice || 'No computer in this selection can run launches.')
    : !known ? 'This hub does not report launch readiness yet.'
      : inSelection.length === 1 ? `${inSelection[0].name} ${ready.length ? 'can' : 'cannot'} take a launch now${where}.`
        : ready.length === inSelection.length ? `All ${inSelection.length} computers can take a launch now${where}.`
          : ready.length ? `${ready.length} of ${inSelection.length} computers can take a launch now${where}.`
            : `No computer can take a launch now${where}.`;
  return {
    workspaces,
    computers: rows,
    viewerOnlyComputers: viewerOnlyInScope.map((c) => ({
      id: c.id,
      name: c.name || c.id,
      status: c.status || 'online',
      platformLabel: c.platformLabel || '',
      transportLabel: c.transportLabel || 'Connect',
    })),
    viewerOnlyNotice,
    workspace,
    computer: rows.find(row => row.id === selectedComputer?.id),
    scoped: Boolean(workspaceId || computerId),
    used: workspaceId || computerId ? selectedSlots.length : used,
    additionalUsage: [
      sshRunning && `${sshRunning} running via SSH`,
      otherRunning && `${otherRunning} running on other routes`,
    ].filter(Boolean),
    summary: { ready: ready.length, total: inSelection.length, known, text: summaryText },
    caps: [
      { scope: 'Hub', name: 'All workspaces and computers', used, limit },
      ...selected.ordered.map(kind => selected.rules[kind]).filter(rule => Number.isSafeInteger(rule.limits.maxConcurrentClis)).map(rule => ({
        scope: rule === selected.rules.pair ? SOURCE.pair : rule === selected.rules.workspace ? SOURCE.workspace : SOURCE.computer,
        name: [rule.workspaceId && workspaceName(rule.workspaceId), rule.computerId && computerName(rule.computerId)]
          .filter(Boolean).join(' / '),
        used: count(rule),
        limit: rule.limits.maxConcurrentClis,
      })),
    ],
    cpu: selected.cpu,
    load: selected.load,
    waits: waits.filter(wait => onHost(scope, wait)).map(wait => ({
      ...wait,
      workspaceName: workspaceName(wait.workspaceId),
      computerName: computerName(wait.computerId),
    })),
  };
}

export function formatLaunchCpuLimit(value) {
  return value === 100 ? 'Off' : Number.isFinite(value) ? `${value}%` : 'Unavailable';
}

const RANK = { hub: 0, workspace: 1, computer: 2, pair: 3 };

// What a CPU or load limit typed for this scope would do with the current readings: which computers here would hold
// launches. A limit applies to a computer unless a more specific limit (workspace < computer < workspace + computer)
// already sets that field for it, the same precedence the hub uses. Returns { text, warn }; warn means launches would wait.
const NONE = { text: '', warn: false };

export function launchLimitEffect(launch, scope, field, value) {
  const cpu = field === 'maxCpuPercent';
  if (cpu ? !(Number.isInteger(value) && value >= 1 && value <= 100) : !(Number.isFinite(value) && value > 0)) return NONE;
  if (cpu && value === 100) return { text: '100% turns the CPU check off.', warn: false };
  const edited = scope.workspaceId && scope.computerId ? 'pair' : scope.computerId ? 'computer' : scope.workspaceId ? 'workspace' : 'hub';
  const rows = (scope.computerId ? launch.computers.filter(row => row.id === scope.computerId) : launch.computers)
    .filter(row => row.state !== 'offline');
  if (!rows.length) return NONE;
  const affected = rows.filter(row => RANK[cpu ? row.cpuKind : row.loadKind] <= RANK[edited]);
  const shown = cpu ? `${value}%` : `${formatLaunchLoad(value)} per CPU`;
  if (!affected.length) {
    return { text: `A narrower limit already applies to ${rows.length === 1 ? rows[0].name : 'every computer here'}.`, warn: false };
  }
  const measure = row => (cpu ? row.cpuPercent : row.loadPerCore);
  const reading = row => cpu ? formatLaunchPercent(row.cpuPercent) : formatLaunchLoad(row.loadPerCore);
  const over = affected.filter(row => cpu
    ? !Number.isFinite(row.cpuPercent) || row.cpuPercent > value
    : Number.isFinite(row.loadPerCore) && row.loadPerCore >= value);
  if (!over.length) {
    if (affected.length === 1) return { text: `${affected[0].name} is at ${reading(affected[0])}, under ${shown}.`, warn: false };
    const busiest = affected.reduce((top, row) => (measure(row) > measure(top) ? row : top));
    return { text: `All ${affected.length} computers are under ${shown}. Busiest: ${busiest.name} at ${reading(busiest)}.`, warn: false };
  }
  const names = over.map(row => `${row.name} (${Number.isFinite(measure(row)) ? reading(row) : 'no reading'})`);
  return {
    text: over.length <= 2 ? `At ${shown}, ${names.join(' and ')} would wait.`
      : `At ${shown}, ${over.length} of ${affected.length} computers would wait.`,
    warn: true,
  };
}

// The CLI cap counts running CLIs in the edited scope; a scope with no cap of its own still sits under the hub cap.
export function launchClisEffect({ used, hubLimit, scoped }, value) {
  if (!Number.isSafeInteger(used)) return NONE;
  const where = scoped ? 'here' : 'across the hub';
  if (value === null) {
    return scoped ? { text: `${used} running here. No extra cap; the hub cap of ${hubLimit} applies.`, warn: false } : NONE;
  }
  if (!(Number.isSafeInteger(value) && value >= 1)) return NONE;
  return value > used ? { text: `${used} running ${where}; ${value - used} more can start.`, warn: false }
    : { text: `${used} running ${where}. New launches wait until ${value === 1 ? 'none are' : `fewer than ${value} are`} running; running CLIs keep going.`, warn: true };
}

const MIN_FALLBACK_SEC = 35;

function formatSeconds(value) {
  return value < 120 ? `${value} seconds` : `${Number((value / 60).toFixed(1))} minutes`;
}

// remoteFallbackSec: a worker whose computer drops it and stays unreachable this long restarts once elsewhere.
export function launchFallbackEffect(value) {
  if (!(Number.isSafeInteger(value) && value >= 1)) return NONE;
  const effective = Math.max(MIN_FALLBACK_SEC, value);
  return {
    text: `After a computer is unreachable for ${formatSeconds(effective)}, its running workers restart once on another allowed computer.`
      + (value < MIN_FALLBACK_SEC ? ` ${MIN_FALLBACK_SEC} seconds is the minimum.` : ''),
    warn: false,
  };
}

export function managedComputerChoices(state, computers) {
  if (state?.automaticComputeManagement === false || !computers.length) return computers;
  return [{ id: 'auto', name: 'Automatic' }, ...computers];
}

export function defaultLeadComputerId(state, workspaceId, choices, preferredId) {
  if (choices.some(c => c.id === 'auto')) return 'auto';
  return preferredLaunchComputerId(state, workspaceId, choices, preferredId);
}

// When automaticComputeManagement is on (or when the preferred computer is currently blocked by CPU,
// load, memory or slot limits), prefer the least-busy Ready computer in the same workspace so new
// launches spread onto idle workstations instead of overloading busy CPUs.
export function preferredLaunchComputerId(state, workspaceId, candidates, preferredId) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length) return '';
  const fallback = list.find((c) => c?.id === preferredId)?.id || list[0]?.id || '';
  const statusRows = state?.launchStatus?.computers;
  if (!Array.isArray(statusRows) || !statusRows.length) return fallback;
  const byId = new Map(statusRows.filter((r) => r?.id).map((r) => [r.id, r]));
  const sshIds = new Set((state?.computers || []).filter((host) => host?.sshTarget).map((host) => host.id));
  for (const r of statusRows) if (r?.route === 'SSH' && r?.id) sshIds.add(r.id);
  const nonSshNameCounts = new Map();
  const nonSshByName = new Map();
  for (const r of statusRows) {
    if (!r?.id || sshIds.has(r.id)) continue;
    const norm = String(r.baseName || r.name || '').trim().toLowerCase();
    if (!norm) continue;
    nonSshNameCounts.set(norm, (nonSshNameCounts.get(norm) || 0) + 1);
    nonSshByName.set(norm, r);
  }
  const hostKeyForRow = (row) => {
    if (!row) return '';
    if (row.id === 'local') return 'local';
    const norm = String(row.baseName || row.name || '').trim().toLowerCase();
    if (norm && nonSshNameCounts.get(norm) === 1) {
      const target = nonSshByName.get(norm);
      if (target && (target.id === row.id || sshIds.has(row.id))) return `host:${target.id}`;
    }
    return `id:${row.id}`;
  };
  const siblingsByHost = new Map();
  for (const r of statusRows) {
    if (!r?.id) continue;
    const key = hostKeyForRow(r);
    const group = siblingsByHost.get(key) || [];
    group.push(r);
    siblingsByHost.set(key, group);
  }
  const siblingsOf = (id) => {
    const row = byId.get(id);
    if (!row) return [];
    return siblingsByHost.get(hostKeyForRow(row)) || [row];
  };
  const verdictOf = (id) => {
    const row = byId.get(id);
    if (!row) return null;
    if (row.status === 'offline') return { ok: false };
    const siblings = siblingsOf(id).filter((s) => s.status !== 'offline');
    for (const s of siblings) {
      const v = s.admission?.[workspaceId || ''] ?? s.admission?.[''] ?? null;
      if (v && v.ok === false) return v;
    }
    return row.admission?.[workspaceId || ''] ?? row.admission?.[''] ?? null;
  };
  const preferredVerdict = fallback ? verdictOf(fallback) : null;
  const autoBalance = state?.automaticComputeManagement === true;
  if (!autoBalance && (!preferredVerdict || preferredVerdict.ok !== false)) return fallback;
  const slotCounts = new Map();
  for (const s of Array.isArray(state?.launchStatus?.slots) ? state.launchStatus.slots : []) {
    if (s?.computerId) slotCounts.set(s.computerId, (slotCounts.get(s.computerId) || 0) + 1);
  }
  const workingCounts = new Map();
  for (const l of Array.isArray(state?.leads) ? state.leads : []) {
    if (l?.status === 'working') {
      const cid = l.computerId || 'local';
      workingCounts.set(cid, (workingCounts.get(cid) || 0) + 1);
    }
  }
  const loadScore = (id) => {
    const siblings = siblingsOf(id).filter((s) => s.status !== 'offline');
    const cpus = siblings.map((s) => s.cpuPercent).filter(Number.isFinite);
    if (!cpus.length) return null;
    const cpu = Math.max(...cpus);
    const siblingIds = new Set(siblings.map((s) => s.id));
    let slots = 0;
    let working = 0;
    for (const sid of siblingIds) {
      slots += slotCounts.get(sid) || 0;
      working += workingCounts.get(sid) || 0;
    }
    const active = Math.max(slots, working);
    return cpu + active * 6;
  };
  const ready = list
    .filter((c) => c?.id && verdictOf(c.id)?.ok === true)
    .sort((a, b) => {
      const aScore = loadScore(a.id);
      const bScore = loadScore(b.id);
      const aNum = aScore !== null;
      const bNum = bScore !== null;
      if (aNum !== bNum) return aNum ? -1 : 1;
      if (aNum && bNum && aScore !== bScore) return aScore - bScore;
      const aPref = a.id === fallback ? 0 : 1;
      const bPref = b.id === fallback ? 0 : 1;
      return aPref - bPref;
    });
  if (!ready.length) return fallback;
  if (autoBalance && preferredVerdict?.ok !== false) {
    const bestScore = loadScore(ready[0].id);
    const prefScore = loadScore(fallback);
    if (bestScore === null || (prefScore !== null && prefScore <= bestScore)) return fallback;
  }
  return ready[0].id || fallback;
}
