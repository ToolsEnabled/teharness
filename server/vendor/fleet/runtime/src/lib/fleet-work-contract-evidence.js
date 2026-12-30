'use strict';
// Read-only completion evidence. A worker's current task is only one job item;
// neither its acceptance nor all-time lifecycle counters accept earlier work.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { decidingRows } = require('./fleet-v5-recovery');
const results = require('./fleet-task-results');
const natural = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => Number.isSafeInteger(n) && n > 0;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = () => { throw Object.assign(new Error('Complete native contract evidence could not be checked.'), {code:'FLEET_WORK_CONTRACT_EVIDENCE_UNKNOWN'}); };
function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key)+':'+stable(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
function itemReady(item) {
  const task = item.taskEvidence;
  if (item.status !== 'done' || task?.status !== 'completed') return false;
  const outcome = results.outcome(item);
  if (!outcome || outcome.reported !== true || outcome.assessment !== 'accepted'
      || outcome.missingOutputs !== 0 || outcome.missingChecks !== 0
      || ['failed','not_run','unknown'].some(key => outcome.checks[key] !== 0)) return false;
  if (task.workStatus && (task.workStatus.status !== 'completed' || task.workStatus.taskRevision !== item.taskRevision)) return false;
  const expected = (item.requirements?.checks || []).filter(check => typeof check.command === 'string').map(check => check.id);
  const verification = task.verification;
  if (!expected.length && verification == null) return true;
  return expected.length > 0 && verification?.source === 'Fleet' && verification.status === 'passed'
    && Array.isArray(verification.checks) && verification.checks.length === expected.length
    && verification.checks.every((check,index) => check.id === expected[index] && check.status === 'passed'
      && check.exitCode === 0 && check.timedOut !== true && (check.signal == null));
}
function validateItem(item) {
  if (!object(item) || !positive(item.n) || !['queued','active','done','held'].includes(item.status)) fail();
  if (item.status === 'queued') {
    if (item.taskRevision != null || item.taskEvidence != null) fail();
    return;
  }
  const task = item.taskEvidence;
  if (!positive(item.taskRevision) || !object(task) || task.taskRevision !== item.taskRevision
      || !isDeepStrictEqual(task.requirements, item.requirements || null)
      || !isDeepStrictEqual(task.submission, item.submission || null)
      || !isDeepStrictEqual(task.assessment, item.assessment || null)
      || item.submission?.taskRevision != null && item.submission.taskRevision !== item.taskRevision
      || item.assessment?.taskRevision != null && item.assessment.taskRevision !== item.taskRevision) fail();
  // Native records validate inputs on mutation; a corrupt/mixed read remains
  // unknown instead of being normalized into a successful empty requirement.
  try {
    if (item.requirements) results.requirements(item.requirements);
    if (item.submission) results.result(item.submission.result);
    if (item.assessment) results.assessment(Object.fromEntries(['decision','note','evidence'].map(key => [key,item.assessment[key]])));
  } catch { fail(); }
}
const quiescentCache = new WeakMap();
async function snapshot(host, contractId, before, sessionId, context) {
  const lookup = host.fleetWorkContractLookup || (typeof host.fleetV5Contracts?.lookup === 'function'
    ? args => host.fleetV5Contracts.lookup(args) : null);
  if (!lookup || !natural(before.revision)) fail();
  const headProbeFn = typeof host.fleetWorkQuiescentHeadProbe === 'function'
    ? id => host.fleetWorkQuiescentHeadProbe(id)
    : (!host.fleetWorkContractLookup && typeof host.fleetV5Contracts?.quiescentHeadProbe === 'function'
      ? id => host.fleetV5Contracts.quiescentHeadProbe(id) : null);
  const hasRetainedFn = typeof host.fleetWorkHasRetainedContractId === 'function'
    ? id => host.fleetWorkHasRetainedContractId(id)
    : (!host.fleetWorkContractLookup && typeof host.fleetV5Contracts?.hasRetainedContractId === 'function'
      ? id => host.fleetV5Contracts.hasRetainedContractId(id) : null);
  const tryRouted = () => (typeof host?.fleetV5Contracts?.routedWorkSnapshot === 'function'
    ? host.fleetV5Contracts.routedWorkSnapshot(contractId, before.revision) : null);
  let probe = null;
  if (headProbeFn) {
    probe = headProbeFn(contractId);
    if (probe?.absent === true) {
      const routed = tryRouted();
      if (routed) return routed;
      fail();
    }
  } else if (hasRetainedFn && !hasRetainedFn(contractId)) {
    const routed = tryRouted();
    if (routed) return routed;
    fail();
  }
  const record = probe && !probe.absent ? probe.summary : await lookup({contractId});
  if (!record) {
    const routed = tryRouted();
    if (routed) return routed;
  }
  if (record?.contractId === contractId && positive(record.revision)
      && (record.status === 'cancelled' || record.operation?.kind === 'cancel')
      && (!record.execution?.jobId || typeof record.execution?.nodeId !== 'string')) {
    throw Object.assign(new Error('Contract was cancelled before native worker execution.'), { code: 'FLEET_V5_CONTRACT_CANCELLED' });
  }
  if (record?.contractId !== contractId || record.execution?.jobId !== contractId
      || typeof record.execution.nodeId !== 'string' || !positive(record.revision)) fail();
  const recordToken = probe && !probe.absent
    ? probe.recordToken
    : (headProbeFn ? (headProbeFn(contractId)?.recordToken || null) : null);
  const nodeId = record.execution.nodeId, current = before.tasks?.[nodeId] ?? null;
  const activeOnNode = current?.lane === contractId;
  if (activeOnNode
    ? (!positive(current.taskRevision) || !positive(current.laneItem))
    : (current != null && current.lane != null && (typeof current.lane !== 'string' || !current.lane))) fail();
  if (activeOnNode) {
    if (object(host)) quiescentCache.get(host)?.delete(contractId);
  } else if (object(host)) {
    const hostCache = quiescentCache.get(host);
    const cached = hostCache?.get(contractId);
    const recordUnchanged = cached && (recordToken && cached.recordToken
      ? recordToken === cached.recordToken
      : cached.record !== undefined && isDeepStrictEqual(record, cached.record));
    const jobTokenFn = typeof host.fleetWorkJobQuiescentToken === 'function'
      ? id => host.fleetWorkJobQuiescentToken(id) : null;
    if (recordUnchanged && isDeepStrictEqual(current, cached.current)) {
      if (recordToken && cached.result.revision === before.revision) return cached.result;
      if (recordToken && cached.jobTok && jobTokenFn) {
        const nowTok = jobTokenFn(contractId);
        if (nowTok && nowTok.revision === before.revision
            && nowTok.laneRef === cached.jobTok.laneRef
            && nowTok.archivedAssessment === cached.jobTok.archivedAssessment) {
          cached.jobTok = nowTok;
          cached.result = {...cached.result, revision:before.revision};
          return cached.result;
        }
      }
      let fenceOk = false, staleControlRevision = false;
      try {
        const fence = await host.fleetControl({action:'job-read',id:contractId,view:'full',offset:0,limit:1,
          expectedRevision:before.revision},sessionId,context);
        fenceOk = (fence?.id === undefined || fence.id === contractId)
          && (fence?.nodeId === undefined || fence.nodeId === nodeId)
          && fence?.revision === before.revision
          && (cached.historyRevision === undefined ? fence.historyRevision === undefined : natural(fence.historyRevision) && fence.historyRevision >= cached.historyRevision)
          && fence.counts?.total === cached.total
          && fence.state === cached.state
          && (fence.assessmentRevision || 0) === (cached.assessmentRevision || 0)
          && isDeepStrictEqual(fence.counts, cached.counts)
          && isDeepStrictEqual(fence.outcomes, cached.outcomes)
          && isDeepStrictEqual(fence.items?.[0] ?? null, cached.firstItem);
      } catch (err) {
        staleControlRevision = err?.code === 'FLEET_CONTROL_STALE_REVISION';
      }
      if (fenceOk) {
        cached.result = {...cached.result, revision:before.revision};
        if (jobTokenFn) cached.jobTok = jobTokenFn(contractId);
        return cached.result;
      }
      if (!staleControlRevision) hostCache.delete(contractId);
    }
  }
  const rows = [], identities = new Set(), revisions = new Set();
  let offset = 0, total = null, historyRevision, state;
  do {
    const page = await host.fleetControl({action:'job-read',id:contractId,view:'full',includeTaskEvidence:true,
      offset,limit:1000,expectedRevision:before.revision,
      ...(historyRevision === undefined ? {} : {expectedHistoryRevision:historyRevision})},sessionId,context);
    const p = page?.page;
    if (page?.id !== contractId || page.nodeId !== nodeId || page.revision !== before.revision
        || !Array.isArray(page.items) || !object(p) || p.offset !== offset || !natural(p.total)
        || p.returned !== page.items.length || p.total !== page.counts?.total
        || page.items.length > 1000 || p.total < offset + page.items.length
        || p.nextOffset !== (offset + page.items.length < p.total ? offset + page.items.length : null)
        || p.nextOffset !== null && page.items.length === 0
        || total !== null && (total !== p.total || state !== page.state)
        || historyRevision !== undefined && page.historyRevision !== historyRevision) fail();
    if (page.historyRevision !== undefined && !natural(page.historyRevision)) fail();
    total = p.total; state = page.state; historyRevision = page.historyRevision;
    for (const item of page.items) {
      validateItem(item);
      if (identities.has(item.n) || item.taskRevision != null && revisions.has(item.taskRevision)) fail();
      identities.add(item.n); if (item.taskRevision != null) revisions.add(item.taskRevision);
      rows.push(item);
    }
    offset = p.nextOffset;
  } while (offset !== null);
  if (!total || rows.length !== total || rows.some((row,index) => row.n !== index + 1)
      || (activeOnNode
        ? !rows.some(item => item.n === current.laneItem && item.taskRevision === current.taskRevision)
        : rows.some(item => item.status === 'active') || !rows.some(item => positive(item.taskRevision)))) fail();
  const taskRevision = activeOnNode
    ? current.taskRevision
    : Math.max(0, ...rows.filter(item => positive(item.taskRevision)).map(item => item.taskRevision));
  if (!positive(taskRevision)) fail();
  // An amendment is not a resolution until its retained link names an actual
  // later item. The shared native decidingRows function decides which holds
  // cease to count; no completion or acceptance is inferred from later work.
  const amendments = (record.amendments || []).filter(amendment => rows.some(item => item.n === amendment.workItemN));
  const deciding = decidingRows(rows, {...record,amendments});
  if (recordToken && headProbeFn) {
    const afterProbe = headProbeFn(contractId);
    if (!afterProbe || afterProbe.absent || afterProbe.recordToken !== recordToken) fail();
  } else {
    const after = await lookup({contractId});
    if (!isDeepStrictEqual(record,after)) fail();
  }
  const fence = await host.fleetControl({action:'job-read',id:contractId,view:'full',offset:0,limit:1,
    expectedRevision:before.revision,...(historyRevision === undefined ? {} : {expectedHistoryRevision:historyRevision})},sessionId,context);
  if (fence.revision !== before.revision || fence.historyRevision !== historyRevision || fence.counts?.total !== total) fail();
  const complete = true;
  const cancelled = record.status === 'cancelled' || record.operation?.kind === 'cancel';
  const closedAfterDone = (state === 'closed' || record.status === 'closed')
    && !cancelled && rows.every(item => item.status !== 'queued');
  const ready = deciding.length > 0 && state !== 'paused' && !cancelled
    && (closedAfterDone || (!['closed'].includes(state) && !['closed'].includes(record.status)))
    && ['confirmed','reconciled'].includes(record.operation?.status) && deciding.every(itemReady);
  const evidence = {contractId,nodeId,state,operation:record.operation?.status || null,
    rows:rows.map(item => ({n:item.n,status:item.status,taskRevision:item.taskRevision ?? null,
      taskEvidence:item.taskEvidence,requirements:item.requirements || null,submission:item.submission || null,assessment:item.assessment || null})),
    deciding:deciding.map(item => item.n),
    resolutions:amendments.map(amendment => ({workItemN:amendment.workItemN ?? null,
      resolvedWorkItems:amendment.resolvedWorkItems || [],resolvedNativeItems:amendment.resolvedNativeItems || []}))};
  const result = {contractId,nodeId,taskRevision,revision:before.revision,total,decisive:deciding.length,complete,ready,
    evidenceDigest:createHash('sha256').update(stable(evidence)).digest('hex')};
  if (!activeOnNode && object(host)) {
    let hostCache = quiescentCache.get(host);
    if (!hostCache) {
      hostCache = new Map();
      quiescentCache.set(host, hostCache);
    }
    hostCache.set(contractId, {
      ...(recordToken ? { recordToken } : { record: structuredClone(record) }),
      current: structuredClone(current),
      historyRevision,
      total,
      state,
      assessmentRevision: fence.assessmentRevision || 0,
      counts: structuredClone(fence.counts),
      outcomes: structuredClone(fence.outcomes),
      firstItem: structuredClone(fence.items?.[0] ?? null),
      jobTok: typeof host.fleetWorkJobQuiescentToken === 'function' ? host.fleetWorkJobQuiescentToken(contractId) : null,
      result,
    });
  }
  return result;
}
module.exports = {snapshot};
