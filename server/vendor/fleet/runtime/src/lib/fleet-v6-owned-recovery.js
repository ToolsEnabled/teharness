'use strict';
const crypto = require('node:crypto');
const identity = require('./fleet-execution-identity');
const { CONTINUABLE_PROVIDERS } = require('./fleet-account-continuation');
const principals = new WeakSet();
const activeOwners=new WeakMap();
const stable = value => Array.isArray(value) ? '['+value.map(stable).join(',')+']' : value && typeof value==='object' ? '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stable(value[key])).join(',')+'}' : JSON.stringify(value);
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
// Minted by the native MCP transport, never from tool arguments or lead labels.
function createPrincipal(actor, evidence = {}, durableOwner = null) {
  const durable=require('./fleet-v6-owner-context').authenticated(durableOwner);
  const value = Object.freeze({ principalId: 'lead_' + crypto.randomUUID(), actor: actor || null,
    origin: 'native-mcp-lead-connection', authority: 'bound-native-transport',
    externalCaller: 'unknown', ...(durable?durable.owner:{}), ...(evidence.verified === true ? { nativePeer: { pid: evidence.pid, program: evidence.program || null, identifiedBy: 'local-runtime' } } : {}) });
  principals.add(value);if(durable)activeOwners.set(value,durable.isActive);return value;
}
function principal(context, {strict=false}={}) {
  const value = context?.fleetContractPrincipal;
  if(!value||!principals.has(value))return null;
  if(activeOwners.has(value)&&!activeOwners.get(value)()){
    if(strict)refuse('FLEET_V6_OWNER_UNAVAILABLE','The native issuer no longer proves this owner context is active; no owned operation was dispatched.');
    return null;
  }
  return {...value};
}
// A durable owner context is a capability row this hub re-authenticates on every later
// connection, so this runtime's own scheduler may carry it to work it submits for the lead
// that asked. An ephemeral per-connection principal proves only a transport that is already
// gone, and is never carried. This reads a descriptor's shape only; the caller checks that the
// binding is this hub's own, and nothing here mints authority.
function durableOwner(value) {
  const binding = value?.ownerBinding;
  if (!value || typeof value !== 'object' || value.origin !== 'native-durable-owner-context'
      || value.authority !== 'native-issued-capability' || typeof value.actor !== 'string' || !value.actor
      || !/^owner_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.principalId || '')
      || !binding || typeof binding !== 'object' || binding.generation !== 6
      || !['stateRoot', 'actor', 'treeKey'].every(key => typeof binding[key] === 'string' && binding[key]))
    return null;
  return Object.freeze({ principalId: value.principalId, actor: value.actor, origin: value.origin,
    authority: value.authority, externalCaller: 'unknown',
    ...(typeof value.ownerIssuedAt === 'string' ? { ownerIssuedAt: value.ownerIssuedAt } : {}),
    ownerBinding: Object.freeze({ generation: 6, stateRoot: binding.stateRoot, actor: binding.actor,
      treeKey: binding.treeKey }) });
}
function rootPrincipal(document, rootId) {
  return { principalId: 'native_root_' + crypto.createHash('sha256').update(rootId).digest('hex'),
    actor: document.root?.actor || null, origin: 'native-root-control', authority: 'bound-tree-root', externalCaller: 'unknown' };
}
function nonRootMembersQuiescent(document, binding) {
  if (!binding || !Array.isArray(binding.memberNodeIds)) return false;
  if (binding.memberNodeIds.length === 1) return binding.memberNodeIds[0] === binding.nodeId;
  const asks = Object.values(document?.fleetControl?.asks || {});
  return binding.memberNodeIds.every(id => {
    if (id === binding.nodeId) return true;
    const member = document?.nodes?.find(row => row.nodeId === id);
    if (!member || !['stopped', 'paused'].includes(member.state) || member.turn !== 'none') return false;
    if (member.pending && Object.keys(member.pending).length) return false;
    if (asks.some(ask => ask.nodeId === id && ask.status === 'open')) return false;
    return true;
  });
}
function snapshot(document, nodeId) {
  const binding = identity.current(document, nodeId);
  const node = document.nodes?.find(row => row.nodeId === nodeId), task = document.fleetControl?.tasks?.[nodeId];
  if (!binding || !node || !task) return null;
  const route = node.accountRoute || node.inheritedBinding || {};
  return { binding, conversation: { threadId: node.threadId || null, provider: node.provider || null, model: node.model || null,
    route: { account: route.account || null, provider: route.provider || null, authentication: route.authentication || null, configDir: route.configDir || null } },
    capabilities: { effort: node.effort || null, surface: Array.isArray(node.surface?.names) ? [...node.surface.names] : [] },
    state: node.state, turn: node.turn, taskStatus: task.status, laneItem: task.laneItem,
    jobState: document.fleetControl.lanes[task.lane]?.state || null,
    pendingConfiguration: Boolean(node.pending && Object.keys(node.pending).length),
    ...(binding.memberNodeIds.length > 1 ? { nonRootMembersQuiescent: nonRootMembersQuiescent(document, binding) } : {}) };
}
function strictSameCapabilities(before, after) {
  return Boolean(before?.capabilities && after?.capabilities && stable(before.capabilities) === stable(after.capabilities));
}
function sameCapabilities(before, after) {
  if (before?.capabilities === undefined) {
    if (after?.capabilities === undefined) return true;
    return Boolean(after.capabilities && typeof after.capabilities === 'object'
      && (after.capabilities.effort === null || typeof after.capabilities.effort === 'string')
      && Array.isArray(after.capabilities.surface));
  }
  return strictSameCapabilities(before, after);
}
function sameAnchor(before, after) {
  return Boolean(before && after && sameCapabilities(before, after)
    && ['actor','treeKey','jobId','nodeId','launchId'].every(key => before.binding?.[key] === after.binding?.[key])
    && stable(before.conversation) === stable(after.conversation));
}
function currentStop(read, snap) {
  if (!snap || !identity.valid(snap.binding)) return null;
  const events = (read?.stopHistory || []).filter(event =>
    ['nodeId','launchId','taskRevision','jobId','actor','treeKey'].every(key=>event.target?.[key]===snap.binding[key])
    && event.target.threadId===snap.conversation.threadId);
  return events.length ? events.at(-1) : null;
}
function validEndpoint(ep, { allowNullAccount = false, allowNullSession = false } = {}) {
  if (!ep || typeof ep !== 'object' || !CONTINUABLE_PROVIDERS.includes(ep.provider)
      || (allowNullAccount ? (ep.account !== null && (typeof ep.account !== 'string' || !ep.account)) : (typeof ep.account !== 'string' || !ep.account))
      || typeof ep.threadId !== 'string' || !ep.threadId) return false;
  if (ep.model === undefined || (ep.model !== null && (typeof ep.model !== 'string' || !ep.model))) return false;
  if (ep.sessionId === undefined || (allowNullSession
      ? (ep.sessionId !== null && (typeof ep.sessionId !== 'string' || !ep.sessionId))
      : (typeof ep.sessionId !== 'string' || !ep.sessionId))) return false;
  return true;
}
// A new task may legitimately retain a later native launch or a TELogins
// continuation of the same owned job. This does not grant account authority:
// every changed conversation must be linked by an unbroken native producer chain.
function continuedAnchor(original, current, job, { amendment = false } = {}) {
  if (!original || !current || !strictSameCapabilities(original, current)
      || !['actor','treeKey','jobId','nodeId'].every(key=>original.binding?.[key]===current.binding?.[key])
      || (amendment ? !(current.binding.taskRevision > original.binding.taskRevision)
        : current.binding.taskRevision !== original.binding.taskRevision)
      || (!amendment && original.laneItem !== undefined && current.laneItem !== undefined && original.laneItem !== current.laneItem)
      || ['authentication','configDir'].some(key=>original.conversation?.route?.[key]!==current.conversation?.route?.[key])) return false;
  const links = job?.accountContinuations;
  if (amendment && (!links || links.length === 0) && stable(original.conversation) === stable(current.conversation))
    return original.binding.launchId === current.binding.launchId;
  if (!Array.isArray(links) || links.length === 0 || !Array.isArray(job?.items)) return false;
  const origThread = original.conversation?.threadId, origAccount = original.conversation?.route?.account,
    origProvider = original.conversation?.provider, origModel = original.conversation?.model ?? null,
    origLaunch = original.binding?.launchId ?? null;
  if (!origThread || !CONTINUABLE_PROVIDERS.includes(origProvider)) return false;
  const seenThreads = new Set(), seenLaunches = new Set();
  let startIdx = -1;
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    if (!link || !validEndpoint(link.from, { allowNullAccount: i === 0, allowNullSession: i === 0 }) || !validEndpoint(link.to)
        || !Number.isSafeInteger(link.taskRevision) || !Number.isSafeInteger(link.n)
        || !job.items.some(item => item.n === link.n && item.taskRevision === link.taskRevision)
        || (link.to.threadId === link.from.threadId && link.to.provider === link.from.provider && link.to.account === link.from.account))
      return false;
    if (link.from.threadId === origThread) {
      if (startIdx !== -1) return false;
      startIdx = i;
    }
    if (i === 0) {
      seenThreads.add(link.from.threadId);
      if (link.from.sessionId) seenLaunches.add(link.from.sessionId);
    } else {
      const prev = links[i - 1];
      if (link.from.threadId !== prev.to.threadId || link.from.account !== prev.to.account
          || link.from.provider !== prev.to.provider
          || (link.from.model ?? null) !== (prev.to.model ?? null)
          || (i !== startIdx && link.from.sessionId !== prev.to.sessionId)
          || link.taskRevision < prev.taskRevision || link.n < prev.n) return false;
    }
    if (seenThreads.has(link.to.threadId) || seenLaunches.has(link.to.sessionId)) return false;
    seenThreads.add(link.to.threadId);
    seenLaunches.add(link.to.sessionId);
  }
  if (startIdx === -1) return false;
  const first = links[startIdx], last = links[links.length - 1];
  if (first.from.provider !== origProvider || first.from.account !== origAccount
      || (first.from.model ?? null) !== origModel
      || (first.from.sessionId ?? null) !== origLaunch) return false;
  for (let i = startIdx; i < links.length; i++) {
    if (links[i].taskRevision < original.binding.taskRevision || links[i].taskRevision > current.binding.taskRevision) return false;
    if (!amendment && original.laneItem !== undefined && links[i].n !== original.laneItem) return false;
  }
  const curModel = current.conversation?.model ?? null;
  if (last.to.threadId !== current.conversation?.threadId
      || last.to.account !== current.conversation?.route?.account
      || last.to.provider !== current.conversation?.provider
      || (current.conversation?.route?.provider && current.conversation.route.provider !== last.to.provider)) return false;
  const sawCrossProvider = links.slice(startIdx).some(l => l.from.provider !== l.to.provider);
  if ((last.to.model ?? null) !== curModel) return false;
  if (sawCrossProvider && (typeof curModel !== 'string' || !curModel)) return false;
  if (last.to.sessionId !== current.binding?.launchId) return false;
  return true;
}
// Follow only contiguous, positively confirmed native administrative receipts.
// A matching thread or the latest root resume alone cannot fill a historical gap.
function administrativeAnchor(original, current, read, {amendment=false}={}) {
  let anchor = original;
  const path = [], seen = new Set([original?.binding?.launchId]);
  for (const proof of read?.administrativeResumes || []) {
    if (!sameAnchor(anchor, proof?.before) || anchor?.binding?.taskRevision !== proof?.before?.binding?.taskRevision) continue;
    if (proof.schema !== 'ai.toolsenabled/fleet-administrative-resume/v1' || proof.status !== 'confirmed'
        || proof.principal?.origin !== 'native-root-control' || proof.principal?.authority !== 'bound-tree-root'
        || proof.principal?.actor !== original.binding.actor || !proof.principal?.principalId?.startsWith('native_root_')
        || !Number.isFinite(Date.parse(proof.at))
        || !Number.isSafeInteger(proof.controlRevision) || proof.controlRevision > read.revision
        || path.length && proof.controlRevision <= path.at(-1).controlRevision
        || !strictSameCapabilities(anchor, proof.before) || !strictSameCapabilities(proof.before, proof.after)
        || stable(anchor.binding.memberNodeIds)!==stable(proof.before.binding?.memberNodeIds)
        || stable(proof.before.binding?.memberNodeIds)!==stable(proof.after?.binding?.memberNodeIds)
        || !administrativeConfirmed(proof.before, proof.after)
        || proof.before.laneItem !== anchor.laneItem
        || !['stopped','paused','failed'].includes(proof.before.state) || proof.before.turn !== 'none'
        || proof.before.pendingConfiguration || proof.after.pendingConfiguration
        || seen.has(proof.after.binding.launchId)) return null;
    anchor = proof.after; path.push(proof); seen.add(anchor.binding.launchId);
    if (sameAnchor(anchor, current) && stable(anchor.binding.memberNodeIds)===stable(current.binding.memberNodeIds)
        && (anchor.binding.taskRevision === current.binding.taskRevision
        && anchor.laneItem === current.laneItem || amendment && anchor.binding.taskRevision < current.binding.taskRevision
          && anchor.laneItem < current.laneItem)) return { anchor, receipts: path };
  }
  return null;
}
function amendedAnchor(original, current, job) {
  return continuedAnchor(original, current, job, { amendment: true });
}
// Appending work changes the task identity, not the stopped process. Preserve
// the original stop receipt; use it only when the exact immediately preceding
// task is retained as completed and the same launch/thread is still quiet.
function amendedStop(read, snap, job, amendment) {
  const events=(read.stopHistory||[]).filter(event=>event.target?.nodeId===snap.binding.nodeId);
  const stop=events.at(-1), target=stop?.target;
  if (!target || !['nodeId','launchId','jobId','actor','treeKey'].every(key=>target[key]===snap.binding[key])
      || target.threadId!==snap.conversation.threadId || target.taskRevision!==snap.binding.taskRevision-1) return null;
  const previous=(read.taskHistory||[]).filter(task=>task.nodeId===snap.binding.nodeId
    && task.taskRevision===target.taskRevision && task.lane===job.id);
  if (previous.length!==1 || !(['completed','held'].includes(previous[0].status))
      || previous[0].status==='held' && !amendment?.resolvedWorkItems?.includes(previous[0].laneItem)
      || !job.items.some(item=>item.n===previous[0].laneItem && item.n<snap.laneItem
        && item.taskRevision===target.taskRevision && item.status===(previous[0].status==='held'?'held':'done')
        && stable(item.requirements)===stable(previous[0].requirements))) return null;
  return stop;
}
// A directed continuation reuses a running idle session. It is separate
// from process recovery and cannot stand in for a stopped-process receipt.
function idleContinuation(snap, task, job, at = Date.now()) {
  const report = task?.workStatus;
  // A worker's unfinished report is execution evidence. A lead's active
  // report is a separate, explicit direction: it retains source=lead and is
  // accepted only when the native control path supplied a nonempty reason.
  // Never treat a lead unfinished report, a worker active report, or a
  // reasonless/malformed active report as continuation evidence.
  const workerReport = report?.status === 'unfinished' && report.source === 'worker'
    && typeof report.remaining === 'string' && report.remaining.trim().length > 0;
  const leadDirective = report?.status === 'active' && report.source === 'lead'
    && typeof report.reason === 'string' && report.reason.trim().length > 0;
  return snap?.state === 'running' && snap.turn === 'idle'
    && snap.taskStatus === 'assigned' && task?.status === 'assigned'
    && job?.state === 'running' && !job.accountWait && !task.submission
    && (workerReport || leadDirective)
    && report.taskRevision === snap.binding?.taskRevision
    && Number.isSafeInteger(report.taskRevision) && report.taskRevision > 0
    && Number.isFinite(Date.parse(report.at || ''))
    && (!task.waitUntil || Number.isFinite(Date.parse(task.waitUntil)) && Date.parse(task.waitUntil) <= at);
}
function evidence(recordOrPromise, read, job, { expectedTaskRevision, requireStopped = true, amendedWork = null, allowIdle = false } = {}) {
  const record = recordOrPromise && typeof recordOrPromise === 'object' && Symbol.for('fleet.v5.syncLookupValue') in recordOrPromise
    ? recordOrPromise[Symbol.for('fleet.v5.syncLookupValue')] : recordOrPromise;
  const snap = read?.executionBindings?.[record?.execution?.nodeId];
  const task = read?.tasks?.[record?.execution?.nodeId];
  const owner = record?.ownedExecution;
  if (!owner?.owner) refuse('FLEET_V6_RECOVERY_OWNER_UNRECORDED', 'This hub retained no owner for this contract.');
  if (!owner.snapshot) refuse('FLEET_V6_RECOVERY_OWNER_UNKNOWN', 'No positive native transport/conversation ownership was retained for this contract.');
  const ownedAnchor=require('./fleet-v6-lineage-reconciliation').anchor(record,read);
  const amendment=amendedWork?.workItemN===snap?.laneItem
    && amendedWork?.reconciliationEvidence?.taskRevision===snap?.binding.taskRevision;
  const retainedAmendment = !amendment && Array.isArray(record.amendments)
    ? record.amendments.findLast(entry => entry?.appendedWork && entry.workItemN === snap?.laneItem) : null;
  const expectedOriginReqs = retainedAmendment?.workBinding?.requirements
    || (!record.composition?.tasks?.length ? record.contract?.requirements : null);
  const lineage=require('./fleet-v6-execution-lineage').path(ownedAnchor,snap,read,job);
  const originTaskMatches = amendment || Boolean(lineage && lineage.proofs.length)
    || (ownedAnchor.binding?.taskRevision === snap?.binding?.taskRevision
      && (ownedAnchor.laneItem === undefined || ownedAnchor.laneItem === snap?.laneItem)
      && (!expectedOriginReqs || stable(expectedOriginReqs) === stable(task?.requirements)));
  if (!snap || !originTaskMatches
      || !(lineage || ownedAnchor.binding.taskRevision===snap.binding.taskRevision
        && stable(ownedAnchor.binding.memberNodeIds)===stable(snap.binding.memberNodeIds)
        && (sameAnchor(ownedAnchor, snap) || administrativeAnchor(ownedAnchor,snap,read) || continuedAnchor(ownedAnchor, snap, job)))
      || snap.binding.jobId !== record.contractId
      || job?.id !== record.execution.jobId || job.nodeId !== record.execution.nodeId
      || read.nativeIdentity?.actor !== snap.binding.actor || read.nativeIdentity?.treeKey !== snap.binding.treeKey
      || !task || task.lane !== job.id || task.taskRevision !== snap.binding.taskRevision
      || !job.items?.some(item => item.n === snap.laneItem && item.taskRevision === task.taskRevision
        && stable(item.requirements) === stable(task.requirements)))
    refuse('FLEET_V6_RECOVERY_IDENTITY_MISMATCH', 'The current native job, task, launch or conversation binding does not match this contract.');
  if (expectedTaskRevision !== undefined && expectedTaskRevision !== task.taskRevision)
    refuse('FLEET_V6_RECOVERY_STALE_REVISION', 'The native task revision changed; inspect before recovery.');
  if (read.closing) refuse('FLEET_V6_RECOVERY_HOST_CLOSING', 'This native host is closing; no recovery was dispatched.');
  if (!snap.conversation.threadId) refuse('FLEET_V6_RECOVERY_THREAD_UNKNOWN', 'The original saved provider conversation is unavailable.');
  if (Object.values(read.asks || {}).some(ask => ask.nodeId === snap.binding.nodeId && ask.status === 'open' && (ask.taskRevision || 1) === task.taskRevision))
    refuse('FLEET_V6_RECOVERY_ASK_OPEN', 'Answer the exact current native Ask before recovery.');
  if (task.status !== 'assigned' || task.submission || ['closed','removed'].includes(job.state)
      || snap.pendingConfiguration || (snap.binding.memberNodeIds.length !== 1 && snap.nonRootMembersQuiescent !== true)
      || ![...(record.composition?.tasks?.length ? record.composition.tasks.map((_,i)=>i+1) : [1]),...(record.amendments || []).map(row => row.workItemN)].includes(snap.laneItem))
    refuse('FLEET_V6_RECOVERY_UNAVAILABLE', 'This native task has no safely resumable unfinished owned execution.');
  if (requireStopped && !(allowIdle && idleContinuation(snap, task, job))) {
    const stop = currentStop(read, snap) || (amendment ? amendedStop(read,snap,job,amendedWork) : null);
    if (!['stopped','paused','failed'].includes(snap.state) || snap.turn !== 'none')
      refuse('FLEET_V6_RECOVERY_UNAVAILABLE', 'Only a retained stopped, paused or exited native execution can be resumed.');
    if (!stop || stop.quiescence !== 'confirmed')
      refuse('FLEET_V6_RECOVERY_QUIESCENCE_UNKNOWN', 'Native quiescence was not positively retained for this launch and task.');
  }
  return snap;
}
function assertNativeRequest(document, request) {
  const actual = snapshot(document, request.before?.binding?.nodeId);
  if (!actual || stable(actual) !== stable(request.before))
    refuse('FLEET_V6_RECOVERY_IDENTITY_MISMATCH', 'The exact native recovery target changed inside the lifecycle queue.');
  const task = document.fleetControl?.tasks?.[actual.binding.nodeId];
  const job = document.fleetControl?.lanes?.[actual.binding.jobId];
  if (request.continuation) {
    if (!idleContinuation(actual, task, job) || stable(task.workStatus) !== stable(request.continuation.report))
      refuse('FLEET_V6_RECOVERY_UNAVAILABLE', 'The exact idle unfinished report is no longer current.');
  } else if (!['paused','stopped','failed'].includes(actual.state) || actual.turn !== 'none')
    refuse('FLEET_V6_RECOVERY_UNAVAILABLE', 'The native recovery target is no longer safely resumable.');
  const startupTarget = request.startupFailure === true && actual.state === 'failed'
    && actual.turn === 'none' && actual.conversation.threadId === null;
  if (actual.taskStatus !== 'assigned' || (!actual.conversation.threadId && !startupTarget) || actual.pendingConfiguration
      || (actual.binding.memberNodeIds.length !== 1 && actual.nonRootMembersQuiescent !== true))
    refuse('FLEET_V6_RECOVERY_UNAVAILABLE', 'The native recovery target is no longer safely resumable.');
  if (Object.values(document.fleetControl.asks || {}).some(ask => ask.nodeId === actual.binding.nodeId
      && ask.status === 'open' && (ask.taskRevision || 1) === actual.binding.taskRevision))
    refuse('FLEET_V6_RECOVERY_ASK_OPEN', 'The exact native task has an open Ask.');
  return actual;
}
function confirmed(before, after) {
  return before && after && identity.valid(after.binding) && sameCapabilities(before, after)
    && ['actor','treeKey','jobId','nodeId','taskRevision'].every(key => before.binding[key] === after.binding[key])
    && stable(before.conversation) === stable(after.conversation) && after.state === 'running'
    && after.turn === 'running' && after.taskStatus === 'assigned' && after.laneItem === before.laneItem;
}
function startupConfirmed(before, after) {
  if (!before || !after || before.state !== 'failed' || before.turn !== 'none'
      || before.conversation?.threadId !== null || !after.conversation?.threadId
      || before.pendingConfiguration || after.pendingConfiguration) return false;
  const nextRoute = !before.conversation?.route?.account && !before.conversation?.route?.authentication
      && !before.conversation?.route?.configDir && after.conversation?.route?.authentication === 'inherited-environment'
      && after.conversation?.route?.account === null && after.conversation?.route?.provider === before.conversation?.provider
    ? after.conversation.route : before.conversation.route;
  return confirmed({ ...before, conversation: { ...before.conversation, threadId: after.conversation.threadId, route: nextRoute } }, after);
}

function administrativeConfirmed(before, after) {
  if (confirmed(before,after)) return true;
  return startupConfirmed(before, after);
}

function resumeProofMatches(operation, proof, ownerPrincipalId, after) {
  const verified = operation?.startupFailure === true
    ? startupConfirmed(operation.before, after)
    : confirmed(operation.before, after);
  return Boolean(typeof operation?.id === 'string' && operation.id.length > 0
    && typeof ownerPrincipalId === 'string' && ownerPrincipalId.length > 0
    && proof?.id === operation.id && proof.status === 'confirmed'
    && proof.principal?.principalId === ownerPrincipalId
    && stable(proof.before) === stable(operation.before)
    && stable(proof.after) === stable(after)
    && verified);
}


// Reconciliation ends a failed continuation's owned execution. It never
// asserts that the previous turn had no effects and never submits another turn.
function failedContinuationEligible(operation, proof, ownerId, snap, task, job, stop = null) {
  const stopMatchesSnap = Boolean(stop?.quiescence === 'confirmed'
    && ['nodeId','launchId','taskRevision','jobId','actor','treeKey'].every(key=>stop.target?.[key]===snap?.binding?.[key])
    && stop.target.threadId===snap?.conversation?.threadId);
  const continuationQuiescent = Boolean(operation?.continuation
    && proof?.before?.state === 'running' && proof.before.turn === 'idle'
    && (snap?.state === 'failed' && ['none','idle'].includes(snap.turn)
      || snap?.state === 'stopped' && snap.turn === 'none' && stop?.action === 'host-close'
        && stop.principal?.origin === 'native-host-close' && stopMatchesSnap
        && Number.isFinite(Date.parse(stop.at)) && Number.isFinite(Date.parse(proof.finishedAt))
        && Date.parse(stop.at)>=Date.parse(proof.finishedAt)));
  const refusedStoppedResumeQuiescent = Boolean(!operation?.continuation
    && ['stopped','paused','failed'].includes(proof?.before?.state) && proof.before.turn === 'none'
    && (snap?.state === 'failed' && ['none','idle'].includes(snap.turn)
      || ['stopped','paused'].includes(snap?.state) && snap.turn === 'none' && stopMatchesSnap));
  return Boolean(operation?.kind === 'resume' && ['pending','unknown'].includes(operation.status)
    && proof?.id === operation.id && proof.status === 'unknown'
    && proof.principal?.principalId === ownerId && stable(proof.before) === stable(operation.before)
    && (continuationQuiescent || refusedStoppedResumeQuiescent)
    && identity.valid(snap?.binding) && sameAnchor(proof.before, snap)
    && proof.before.binding.taskRevision === snap.binding.taskRevision
    && proof.before.laneItem === snap.laneItem && (snap.binding.memberNodeIds.length === 1 || snap.nonRootMembersQuiescent === true)
    && !snap.pendingConfiguration
    && task?.status === 'assigned' && snap.taskStatus === 'assigned' && !task.submission
    && task.taskRevision === snap.binding.taskRevision && task.lane === snap.binding.jobId
    && task.laneItem === snap.laneItem && job?.id === task.lane && job.nodeId === snap.binding.nodeId
    && (['running','assigned','idle'].includes(job.state) || job.state === 'paused'
      && job.lastFailure?.taskRevision === task.taskRevision && job.lastFailure.n === task.laneItem
      && job.lastFailure.status === 'submission-uncertain' && job.lastFailure.code === proof.code)
    && !job.accountWait
    && job.items?.some(item => item.n === task.laneItem && item.taskRevision === task.taskRevision
      && item.status === 'active' && stable(item.requirements) === stable(task.requirements)));
}
function assertFailedContinuation(document, request) {
  const snap = snapshot(document, request.before?.binding?.nodeId);
  const proof = document.fleetControl?.ownedRecovery?.[request.id];
  const task = document.fleetControl?.tasks?.[request.before?.binding?.nodeId];
  const job = document.fleetControl?.lanes?.[task?.lane];
  if (!snap || stable(snap) !== stable(request.before)
      || !failedContinuationEligible(request.operation, proof, request.ownerPrincipalId, snap, task,
        job ? {...job,id:task.lane} : null, currentStop(document.fleetControl,snap)))
    refuse('FLEET_V6_RECOVERY_IDENTITY_MISMATCH', 'Only the exact retained failed idle continuation can be reconciled.');
  if (Object.values(document.fleetControl.asks || {}).some(ask => ask.nodeId === snap.binding.nodeId
      && ask.status === 'open' && (ask.taskRevision || 1) === task.taskRevision))
    refuse('FLEET_V6_RECOVERY_ASK_OPEN', 'The exact native task has an open Ask.');
  return snap;
}
function failedContinuationProofMatches(operation, proof, ownerId, after) {
  const receipt = proof?.failureReconciliation;
  return Boolean(operation?.id && proof?.id === operation.id && proof.status === 'unknown'
    && proof.principal?.principalId === ownerId && stable(proof.before) === stable(operation.before)
    && receipt?.status === 'quiesced' && receipt.priorOutcome === 'unknown'
    && receipt.quiescence === 'confirmed' && receipt.ownerPrincipalId === ownerId
    && sameAnchor(operation.before, after) && identity.valid(after?.binding)
    && operation.before.binding.taskRevision === after.binding.taskRevision
    && operation.before.laneItem === after.laneItem && after.state === 'paused' && after.turn === 'none'
    && after.taskStatus === 'assigned' && !after.pendingConfiguration
    && stable(receipt.after) === stable(after));
}

function stopEvents(document, nodeIds, actor, action, reason, revision, quiescence) {
  const at = new Date().toISOString();
  const safeReason = typeof reason === 'string' ? require('./audit').scrubText(reason, 1000).replace(/[\r\n\0]/g,' ') : null;
  return nodeIds.map(nodeId => { const node = document.nodes.find(row => row.nodeId === nodeId),task = document.fleetControl?.tasks?.[nodeId];
    return { action, at, controlRevision: revision, principal: actor,
      reason: safeReason, quiescence, target: { nodeId, launchId: node?.sessionId || null, threadId: node?.threadId || null,
        taskRevision: task?.taskRevision || null, jobId: task?.lane || null, actor: document.root?.actor || null, treeKey: document.treeKey || null } }; });
}
module.exports = { createPrincipal, principal, durableOwner, rootPrincipal, nonRootMembersQuiescent, snapshot, sameAnchor, administrativeAnchor, continuedAnchor, amendedAnchor, amendedStop, currentStop, idleContinuation, evidence, assertNativeRequest, confirmed, startupConfirmed, administrativeConfirmed, resumeProofMatches, failedContinuationEligible, assertFailedContinuation, failedContinuationProofMatches, stopEvents };
