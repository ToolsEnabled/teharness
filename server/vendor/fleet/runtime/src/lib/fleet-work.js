
'use strict';
// Narrow native lead presentation over the existing durable control record.
// The ordinary lead never receives the administrative fleet.control tool.

// Additive metadata for a human work view. The original reports/tasks below
// stay unchanged: pool observation digests and continuation use that narrow
// report index. Never copy assignments, commands, output, session identities
// or arbitrary native record properties into this presentation.
function interfaceMetadata(value, input, orchestrator) {
  const string = value => typeof value === 'string' ? value : null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const fields = (value, names) => Object.fromEntries(names.filter(key => typeof value?.[key] === 'string').map(key => [key, value[key]]));
  const checks = value => Object.fromEntries(['passed','failed','not_run','unknown'].map(key => [key, count(value?.[key]) || 0]));
  const workers = new Map((Array.isArray(value.workers) ? value.workers : []).map(row => [row.nodeId, row]));
  // The task record describes only the job item last handed to its worker. The
  // compact read carries the job's own item counts at the same revision, so a
  // reader can tell a finished job from one with later items still to do.
  const jobItems = lane => {
    const row = typeof lane === 'string' && Object.hasOwn(value.laneItems || {}, lane) ? value.laneItems[lane] : null;
    const total = count(row?.total), done = count(row?.done);
    return total !== null && done !== null && done <= total ? { jobItems: { total, done } } : {};
  };
  const tasks = Object.entries(value.tasks || {}).filter(([nodeId]) => !input.nodeId || input.nodeId === nodeId).map(([nodeId, task]) => {
    const worker = workers.get(nodeId), outcome = task.outcome, verification = task.verification;
    return { nodeId, taskRevision: task.taskRevision, status: task.status,
      jobId: string(task.lane), jobItem: count(task.laneItem), ...jobItems(task.lane), updatedAt: string(task.progressAt || task.editedAt),
      worker: worker ? { ...fields(worker, ['displayName','provider','model','state','turn']), nodeId } : null,
      workStatus: task.workStatus ? { ...fields(task.workStatus, ['status','reason','remaining','evidence','at','source','reportId']), taskRevision: task.workStatus.taskRevision } : null,
      outcome: outcome ? { reported: outcome.reported === true, assessment: string(outcome.assessment),
        artifacts: count(outcome.artifacts), checks: checks(outcome.checks), missingOutputs: count(outcome.missingOutputs), missingChecks: count(outcome.missingChecks) } : null,
      verification: verification ? { ...fields(verification, ['status','source','startedAt','finishedAt']),
        checks: Array.isArray(verification.checks) ? verification.checks.map(check => ({ status: string(check.status) })) : [] } : null };
  });
  return { version: 1, revision: value.revision, scope: input.nodeId || !orchestrator ? 'node' : 'tree',
    complete: orchestrator && !input.nodeId && !(value.page?.nextOffset != null), updatedAt: string(value.updatedAt), tasks };
}

const interfaceCache = new WeakMap();

function workerStateSig(workers) {
  if (!Array.isArray(workers)) return '';
  let sig = '';
  for (const w of workers) {
    if (!w) continue;
    sig += `${w.nodeId || ''}:${w.state || ''}:${w.turn || ''};`;
  }
  return sig;
}

function cachedInterfaceMetadata(host, value, input, orchestrator) {
  if (input.nodeId) return interfaceMetadata(value, input, orchestrator);
  const wSig = workerStateSig(value.workers);
  const prior = interfaceCache.get(host);
  if (prior && prior.revision === value.revision && prior.updatedAt === value.updatedAt
      && prior.orchestrator === orchestrator && prior.wSig === wSig
      && prior.nextOffset === (value.page?.nextOffset ?? null)) {
    return prior.meta;
  }
  const meta = interfaceMetadata(value, input, orchestrator);
  interfaceCache.set(host, {
    revision: value.revision,
    updatedAt: value.updatedAt,
    orchestrator,
    wSig,
    nextOffset: value.page?.nextOffset ?? null,
    meta,
  });
  return meta;
}

function buildQueueSummary(host, value, input, { contracts, graphs }) {
  if (host.fleetOrchestrator !== true || input.id) return null;
  const intOrZero = n => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
  const contractSet = Array.isArray(input.contractIds) && input.contractIds.length ? new Set(input.contractIds) : null;
  const contractNodes = contractSet && Array.isArray(contracts)
    ? new Set(contracts.map(c => (typeof c?.nodeId === 'string' ? c.nodeId : null)).filter(Boolean))
    : null;

  let slots = null;
  if (typeof host.slotUse === 'function') {
    try {
      const use = host.slotUse({ parentNodeId: null });
      const status = typeof host.slotStatus === 'function' ? host.slotStatus() : null;
      const comp = typeof host.computerUse === 'function' ? host.computerUse() : null;
      if (use && Number.isSafeInteger(use.used) && Number.isSafeInteger(use.limit)) {
        slots = {
          active: use.used,
          widthCeiling: use.limit,
          atCeiling: use.used >= use.limit,
          ...(Number.isSafeInteger(status?.maxDepth) ? { maxDepth: status.maxDepth } : {}),
          ...(comp && Number.isSafeInteger(comp.running) ? {
            computerRunning: comp.running,
            computerCapacity: Number.isSafeInteger(comp.capacity) ? comp.capacity : null,
            computerLimitedBy: typeof comp.limitedBy === 'string' ? comp.limitedBy : null,
          } : {}),
        };
      }
    } catch { slots = null; }
  } else if (Array.isArray(value.workers) && !input.nodeId) {
    const active = value.workers.filter(w => w?.state === 'running').length;
    slots = { active, widthCeiling: null, atCeiling: false };
  }

  let placement = null;
  if (typeof host.fleetV5Contracts?.placementSummary === 'function') {
    try { placement = host.fleetV5Contracts.placementSummary(); } catch { placement = null; }
  }
  if (!placement) {
    placement = {
      mode: host.routingComputerId ? 'routed' : (host.fleetV5Contracts?.placementMode || 'local'),
      localComputerId: typeof host.routingComputerId === 'string' ? host.routingComputerId : null,
    };
  }

  const allOpenAsks = Object.entries(value.asks || {})
    .filter(([, ask]) => ask?.status === 'open'
      && (!input.nodeId || ask.nodeId === input.nodeId)
      && (!contractSet
        || (typeof value.tasks?.[ask.nodeId]?.lane === 'string' && contractSet.has(value.tasks[ask.nodeId].lane))
        || (contractNodes && contractNodes.has(ask.nodeId))))
    .map(([askId, ask]) => ({
      askId,
      nodeId: typeof ask.nodeId === 'string' ? ask.nodeId : null,
      jobId: typeof value.tasks?.[ask.nodeId]?.lane === 'string' ? value.tasks[ask.nodeId].lane : null,
      ageMs: Number.isSafeInteger(ask.ageMs) && ask.ageMs >= 0 ? ask.ageMs : null,
    }));
  const openAskCount = allOpenAsks.length;

  let waitingContracts = [];
  if (!input.nodeId && typeof host.fleetV5Contracts?.waitingSummary === 'function') {
    try {
      waitingContracts = (host.fleetV5Contracts.waitingSummary() || [])
        .filter(row => row && typeof row.contractId === 'string' && (!contractSet || contractSet.has(row.contractId)));
    } catch { waitingContracts = []; }
  }

  const workersById = new Map((Array.isArray(value.workers) ? value.workers : []).filter(w => w?.nodeId).map(w => [w.nodeId, w]));
  const queuedJobs = [];
  let totalQueuedItems = 0;
  let totalHeldItems = 0;
  for (const [jobId, rawCounts] of Object.entries(value.laneItems || {})) {
    if (contractSet && !contractSet.has(jobId)) continue;
    if (!rawCounts || typeof rawCounts !== 'object' || Array.isArray(rawCounts)) continue;
    const queued = intOrZero(rawCounts.queued);
    const held = intOrZero(rawCounts.held);
    if (queued === 0 && held === 0) continue;
    const total = intOrZero(rawCounts.total);
    const done = intOrZero(rawCounts.done);
    const active = intOrZero(rawCounts.active);
    totalQueuedItems += queued;
    totalHeldItems += held;
    const taskEntry = Object.entries(value.tasks || {}).find(([, t]) => t?.lane === jobId);
    const nodeId = taskEntry ? taskEntry[0] : null;
    const task = taskEntry ? taskEntry[1] : null;
    const worker = nodeId ? workersById.get(nodeId) : null;
    const nodeAskIds = nodeId ? allOpenAsks.filter(a => a.nodeId === nodeId).map(a => a.askId) : [];
    const blocker = nodeAskIds.length > 0 ? 'open_ask'
      : (held > 0 && queued > 0 && worker?.turn !== 'running') ? 'prior_item_held'
      : (held > 0 && queued === 0) ? 'item_held'
      : task?.status === 'verifying' ? 'verifying_prior_item'
      : worker?.state === 'paused' ? 'worker_paused'
      : worker?.state === 'stopped' ? 'worker_stopped'
      : (worker?.turn === 'running' || task?.status === 'assigned') ? 'active_prior_item'
      : 'awaiting_turn_handoff';
    queuedJobs.push({
      jobId,
      nodeId,
      queued,
      held,
      active,
      done,
      total,
      blocker,
      ...(nodeAskIds.length ? { askIds: nodeAskIds } : {}),
    });
  }

  const queuedGraphs = [];
  for (const g of graphs || []) {
    if (!g || g.error || !Array.isArray(g.nodes)) continue;
    const pendingNodes = g.nodes.filter(n => n?.status === 'pending' || n?.status === 'queued').length;
    if (pendingNodes === 0) continue;
    const runningNodes = g.nodes.filter(n => n?.status === 'running' || n?.status === 'in_progress').length;
    queuedGraphs.push({
      graphId: g.graphId,
      pendingNodes,
      runningNodes,
      maxConcurrent: Number.isSafeInteger(g.maxConcurrent) ? g.maxConcurrent : null,
    });
  }

  const pendingRemoteCount = Array.isArray(placement?.pendingRemoteContracts) ? placement.pendingRemoteContracts.length : 0;
  const unreachableCount = Array.isArray(placement?.unreachableComputers) ? placement.unreachableComputers.length : 0;
  const routedDegraded = unreachableCount > 0 && ((placement?.routedActiveContractsCount || 0) > 0 || waitingContracts.length > 0);
  const hasWaiting = waitingContracts.length > 0 || queuedJobs.length > 0 || openAskCount > 0 || queuedGraphs.length > 0 || pendingRemoteCount > 0 || routedDegraded;

  if (!hasWaiting && input.includeQueueSummary !== true) return null;

  const reasons = [];
  if (waitingContracts.length > 0) {
    reasons.push(`${waitingContracts.length} contract(s) waiting_capacity${slots && slots.widthCeiling != null ? ` (slots ${slots.active}/${slots.widthCeiling}${slots.atCeiling ? ' at ceiling' : ''})` : ''}`);
  }
  if (totalQueuedItems > 0) {
    const blockers = [...new Set(queuedJobs.filter(j => j.queued > 0).map(j => j.blocker))].join(', ');
    reasons.push(`${totalQueuedItems} job item(s) queued (${blockers})`);
  }
  if (totalHeldItems > 0) reasons.push(`${totalHeldItems} job item(s) held`);
  if (openAskCount > 0) reasons.push(`${openAskCount} open ask(s) (${allOpenAsks.slice(0, 4).map(a => a.askId).join(', ')})`);
  if (queuedGraphs.length > 0) {
    const gp = queuedGraphs.reduce((a, g) => a + g.pendingNodes, 0);
    reasons.push(`${gp} graph node(s) awaiting dependencies/slots`);
  }
  if (pendingRemoteCount > 0) reasons.push(`${pendingRemoteCount} pending remote contract op(s)`);
  if (routedDegraded) reasons.push(`unreachable computer(s): ${placement.unreachableComputers.join(', ')}`);
  const whyWaiting = reasons.length > 0 ? reasons.join('; ') : null;

  return {
    whyWaiting,
    queueSummary: {
      waitingContractsCount: waitingContracts.length,
      queuedItemsCount: totalQueuedItems,
      heldItemsCount: totalHeldItems,
      openAskCount,
      ...(slots ? { slots } : {}),
      placement,
      ...(waitingContracts.length ? { waitingContracts: waitingContracts.slice(0, 16) } : {}),
      ...(queuedJobs.length ? { queuedJobs: queuedJobs.slice(0, 16) } : {}),
      ...(openAskCount > 0 ? { openAsks: allOpenAsks.slice(0, 16) } : {}),
      ...(queuedGraphs.length ? { queuedGraphs: queuedGraphs.slice(0, 16) } : {}),
      whyWaiting,
    },
  };
}

async function request(host, input, context = {}) {
  if (host?.fleetControlVersion !== 1 || typeof host.fleetControl !== 'function')
    throw Object.assign(new Error('Work status requires a native Fleet control host.'), { code: 'FLEET_CONTROL_UNAVAILABLE' });
  if (!['read', 'report'].includes(input.action))
    throw Object.assign(new Error('Work status supports read or report only.'), { code: 'FLEET_WORK_ACTION_INVALID' });
  // An ordinary hub lead has a request-bound orchestrator principal rather
  // than a worker session. Bind only this narrow operation to the native root
  // of an installed orchestrator host, as contract operations already do.
  // Linked worker hosts cannot acquire root identity through this path.
  const sessionId = host.fleetOrchestrator === true
    ? host.rootSessionId : context.agentPrincipal?.sessionId;
  if (input.action === 'report') {
    const { action, ...fields } = input;
    const allowed = new Set(['id','nodeId','expectedRevision','expectedTaskRevision','workStatus','reason','remaining','evidence']);
    if (Object.keys(fields).some(key => !allowed.has(key)))
      throw Object.assign(new Error('Unsupported work report field.'), { code: 'FLEET_WORK_FIELD_INVALID' });
    const result = await host.fleetControl({ ...fields, action: 'work-status' }, sessionId, context);
    return { revision: result.revision, ...(result.workStatus ? { workStatus: result.workStatus } : {}),
      ...(result.task ? { task: { taskRevision: result.task.taskRevision, status: result.task.status, workStatus: result.task.workStatus } } : {}) };
  }
  if (input.includeQueueSummary !== undefined && typeof input.includeQueueSummary !== 'boolean')
    throw Object.assign(new Error('includeQueueSummary must be boolean.'), { code: 'FLEET_WORK_FIELD_INVALID' });
  let contractIds = null;
  if (input.contractIds !== undefined) {
    if (host.fleetOrchestrator !== true) throw Object.assign(new Error('Contract snapshots require the native orchestrator.'), {code:'FLEET_WORK_CONTRACT_SCOPE'});
    if (!Array.isArray(input.contractIds) || input.contractIds.length > 4096 || new Set(input.contractIds).size !== input.contractIds.length
        || input.contractIds.some(id => typeof id !== 'string' || !/^fc_[a-f0-9]{32}$/.test(id)))
      throw Object.assign(new Error('Contract IDs must be an exact bounded set.'), {code:'FLEET_WORK_CONTRACT_IDS_INVALID'});
    contractIds = input.contractIds;
  }
  let graphIds = null;
  if (input.graphIds !== undefined) {
    if (host.fleetOrchestrator !== true) throw Object.assign(new Error('Graph snapshots require the native orchestrator.'), {code:'FLEET_WORK_GRAPH_SCOPE'});
    if (!Array.isArray(input.graphIds) || input.graphIds.length > 4096 || new Set(input.graphIds).size !== input.graphIds.length
        || input.graphIds.some(id=>typeof id !== 'string' || !/^fg_[a-f0-9]{32}$/.test(id)))
      throw Object.assign(new Error('Graph IDs must be an exact bounded set.'), {code:'FLEET_WORK_GRAPH_IDS_INVALID'});
    graphIds = input.graphIds;
  }
  let value, contracts, graphs;
  for (let attempt = 0; ; attempt++) {
    value = await host.fleetControl({ action: 'read', view: 'compact' }, sessionId, context);
    contracts = [];
    for (const contractId of contractIds || []) {
      try {
        contracts.push(await require('./fleet-work-contract-evidence').snapshot(host, contractId, value, sessionId, context));
      } catch (cause) {
        contracts.push({contractId,error:typeof cause?.code === 'string' && /^FLEET_[A-Z0-9_]{1,100}$/.test(cause.code) ? cause.code : 'FLEET_WORK_CONTRACT_EVIDENCE_UNKNOWN'});
      }
    }
    graphs = [];
    for (const graphId of graphIds || []) {
      try {
        if (typeof host.fleetV6Graphs?.snapshot !== 'function') throw Object.assign(new Error('Unavailable'), {code:'FLEET_V6_GRAPH_SNAPSHOT_UNAVAILABLE'});
        const result = await host.fleetV6Graphs.snapshot({graphId});
        if (result?.graph?.graphId !== graphId) throw Object.assign(new Error('Unknown identity'), {code:'FLEET_V6_GRAPH_INCOMPLETE'});
        graphs.push(result.graph);
      } catch (cause) {
        graphs.push({graphId,error:typeof cause?.code === 'string' && /^FLEET_[A-Z0-9_]{1,100}$/.test(cause.code) ? cause.code : 'FLEET_V6_GRAPH_SNAPSHOT_UNAVAILABLE'});
      }
    }
    if (graphIds?.length || contractIds?.length) {
      const after = await host.fleetControl({ action: 'read', view: 'compact', revisionOnly: true }, sessionId, context);
      if (after.revision !== value.revision) {
        if (attempt < 2) continue;
        throw Object.assign(new Error('Native work changed during graph snapshot.'), {code:'FLEET_WORK_SNAPSHOT_CHANGED'});
      }
    }
    break;
  }
  const queueInfo = buildQueueSummary(host, value, input, { contracts, graphs });
  return { revision: value.revision,
    ...(graphIds ? {graphs} : {}),
    ...(contractIds ? {contracts} : {}),
    ...(input.includeInterface === true ? { interface: cachedInterfaceMetadata(host, value, input, host.fleetOrchestrator === true) } : {}),
    ...(queueInfo ? { queueSummary: queueInfo.queueSummary, ...(queueInfo.whyWaiting ? { whyWaiting: queueInfo.whyWaiting } : {}) } : {}),
    workReports: Object.fromEntries(Object.entries(value.workReports || {}).filter(([id]) => !input.id || input.id === id)),
    tasks: Object.fromEntries(Object.entries(value.tasks || {}).filter(([id, task]) => task.workStatus && (!input.nodeId || input.nodeId === id))
      .map(([id, task]) => [id, { taskRevision: task.taskRevision, status: task.status, workStatus: task.workStatus }])) };
}
module.exports = { request };
