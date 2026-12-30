'use strict';
// Projection and native lifecycle only: this module never resumes a turn,
// schedules work, changes requirements or infers a checked/accepted outcome.
const scrub = value => require('./audit').scrubText(String(value), 2000);
const executionIdentity = require('./fleet-execution-identity');
const { PRE_START_REFUSALS } = require('./openshell-agent-host');
const PRE_START_RECOVERY_REFUSALS = Object.freeze(new Set([
  ...PRE_START_REFUSALS,
  'AGENT_RESOURCE_PROVIDER_UNKNOWN',
]));
function refusal(code, message, quiescence) {
  return Object.assign(new Error(message), { code, ...(quiescence ? { quiescence } : {}) });
}
function ownsTask(record, job, task) {
  return job?.id === record.execution.jobId && (!job.nodeId || job.nodeId === record.execution.nodeId)
    && Number.isSafeInteger(task?.taskRevision) && task.taskRevision > 0
    && (!task.lane || task.lane === job.id)
    && job.items?.some(item => item.taskRevision === task.taskRevision) === true;
}
function workerRows(value) {
  if (Array.isArray(value)) return value;
  const page = value?.page;
  return Array.isArray(value?.items) && (!page || page.offset === 0 && page.returned === page.total) ? value.items : null;
}
function ownedSubtree(record, workers) {
  const rows = workerRows(workers);
  if (!rows?.some(row => row.nodeId === record.execution.nodeId)) return null;
  const ids = new Set([record.execution.nodeId]);
  let size;
  do {
    size = ids.size;
    for (const row of rows) if (ids.has(row.parentNodeId)) ids.add(row.nodeId);
  } while (ids.size !== size);
  return rows.filter(row => ids.has(row.nodeId));
}
function diagnosedStoppedSubtree(record, workers, nativeRead) {
  const inventory = ownedSubtree(record, workers);
  const diagnostics = ownedSubtree(record, nativeRead?.workers);
  if (!inventory || !diagnostics || inventory.length !== diagnostics.length) return null;
  const byId = new Map(diagnostics.map(row => [row.nodeId, row]));
  if (byId.size !== diagnostics.length || new Set(inventory.map(row => row.nodeId)).size !== inventory.length) return null;
  // Inventory establishes complete membership, not cleanup. Every member must
  // also have its full native diagnostic row; omission cannot mean no error.
  const stopped = row => row?.state === 'stopped' && row.turn === 'none' && !row.error;
  return inventory.every(row => stopped(row) && stopped(byId.get(row.nodeId))) ? diagnostics : null;
}
function confirmation(record, proof) {
  return proof?.status === 'confirmed' && proof.nodeId === record.execution.nodeId
    && proof.jobId === record.execution.jobId && proof.total > 0 && proof.quiescent === proof.total;
}

// These fields come from one bound native control read, not workforce's
// deliberately reduced presentation. Missing or ambiguous identity is unknown.
function matchesExecution(record, binding, job, read) {
  const task = read?.tasks?.[binding?.nodeId];
  const worker = read?.workers?.filter(row => row.nodeId === binding?.nodeId);
  return executionIdentity.valid(binding) && record.contractId === binding.jobId
    && record.execution?.jobId === binding.jobId && record.execution?.nodeId === binding.nodeId
    && job?.id === binding.jobId && job.nodeId === binding.nodeId && task?.lane === binding.jobId
    && task.taskRevision === binding.taskRevision && ownsTask(record, job, task)
    && read.nativeIdentity?.actor === binding.actor && read.nativeIdentity?.treeKey === binding.treeKey
    && worker?.length === 1 && worker[0].sessionId === binding.launchId;
}

function matchesConfirmedStartupResume(record, proof, current, recovery) {
  const confirmedTransition = record?.operation?.startupFailure === true
    ? recovery?.startupConfirmed?.(proof?.before, current)
    : recovery?.confirmed?.(proof?.before, current);
  return Boolean(record?.startupFailure?.binding && record.operation?.kind === 'resume'
    && proof?.status === 'confirmed' && proof.id === record.operation.id
    && proof.principal?.principalId === record.ownedExecution?.owner?.principalId
    && stable(proof.before) === stable(record.operation.before)
    && stable(proof.before?.binding) === stable(record.startupFailure.binding)
    && stable(proof.after) === stable(current)
    && confirmedTransition);
}
// Native root control may recover a failed startup independently of its
// creating lead. Require its retained receipt and the exact unchanged task;
// never infer recovery from a display label or from a newer launch alone.
function administrativeStartupResume(record, job, read) {
  const failure=record.startupFailure, original=failure?.binding;
  const current=read?.executionBindings?.[record.execution?.nodeId];
  if(record.operation?.kind!=='submit' || !['pending','unknown'].includes(record.operation.status)
      || failure?.schema!=='ai.toolsenabled/fleet-startup-failure/v1'
      || failure.submitOperation?.kind!=='submit' || !record.ownedExecution?.owner
      || record.ownedExecution.snapshot || !executionIdentity.valid(original)
      || !matchesExecution(record,current?.binding,job,read)
      || original.memberNodeIds.length!==1 || current.binding.memberNodeIds.length!==1
      || !['actor','treeKey','jobId','nodeId','taskRevision'].every(k=>original[k]===current.binding[k])
      || !current.conversation?.threadId || current.pendingConfiguration) return null;
  const task=read.tasks[original.nodeId];
  if(!job.items?.some(item=>item.n===current.laneItem && item.taskRevision===original.taskRevision
      && stable(item.requirements)===stable(task.requirements)))return null;
  const proof=(read.administrativeResumes||[]).filter(p=>p.after?.binding?.nodeId===original.nodeId).at(-1);
  if(proof?.schema!=='ai.toolsenabled/fleet-administrative-resume/v1' || proof.status!=='confirmed'
      || proof.principal?.origin!=='native-root-control' || proof.principal.authority!=='bound-tree-root'
      || proof.principal.actor!==original.actor || !proof.principal.principalId?.startsWith('native_root_')
      || !Number.isSafeInteger(proof.controlRevision) || proof.controlRevision<=failure.controlRevision
      || proof.controlRevision>read.revision
      || !require('./fleet-v6-owned-recovery').administrativeConfirmed(proof.before,proof.after)
      || stable(proof.after.binding)!==stable(current.binding)
      || stable(proof.after.conversation)!==stable(current.conversation)
      || proof.after.laneItem!==current.laneItem) return null;
  return proof;
}
function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function failedStartupBinding(record, { job, read, workers }) {
  const failure = record.startupFailure, binding = failure?.binding;
  const worker = read?.workers?.find(row => row.nodeId === record.execution?.nodeId);
  const inventory = workerRows(workers);
  const inventoryRoot = inventory?.find(row => row.nodeId === binding?.nodeId);
  const task = read?.tasks?.[record.execution?.nodeId];
  const item = job?.items?.find(row => row.taskRevision === binding?.taskRevision);
  const unresolvedStartupOp = (record.operation?.kind === 'submit' || (record.operation?.kind === 'resume' && record.operation.startupFailure === true)) && record.operation?.status === 'unknown';
  const currentErrorMatches = Boolean(
    typeof worker?.error?.code === 'string' && worker.error.code.length > 0
    && typeof worker?.error?.message === 'string'
    && inventoryRoot?.error?.code === worker.error.code
    && inventoryRoot?.error?.message === worker.error.message
    && ((worker.error.code === failure?.error?.code && worker.error.message === failure?.error?.message)
      || PRE_START_RECOVERY_REFUSALS.has(worker.error.code))
  );
  if (!unresolvedStartupOp
      || failure?.schema !== 'ai.toolsenabled/fleet-startup-failure/v1' || failure.source !== 'Fleet resume failure' || failure.submitOperation?.kind !== 'submit'
      || failure.submitOperation.status !== 'unknown' || !matchesExecution(record, binding, job, read)
      || binding.memberNodeIds.length !== 1 || !inventory || inventory.filter(row => row.nodeId === binding.nodeId).length !== 1
      || inventory.find(row => row.nodeId === binding.nodeId).sessionId !== binding.launchId
      || inventoryRoot.state !== 'failed' || inventoryRoot.turn !== 'none' || inventoryRoot.threadId !== null || inventoryRoot.lastTurn !== null
      || inventory.some(row => row.parentNodeId === binding.nodeId)
      || !['assigned', 'running'].includes(job.state) || task.status !== 'assigned' || task.submission || task.verification
      || item?.status !== 'active' || item.turns !== 0 || item.submission
      || worker.state !== 'failed' || worker.turn !== 'none' || worker.threadId !== null || worker.lastTurn !== null
      || failure.state !== 'failed' || failure.turn !== 'none' || failure.threadId !== null || failure.lastTurn !== null
      || !failure.error?.code || !currentErrorMatches)
    throw refusal('FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN', 'The current failed startup does not have complete matching native execution evidence; cleanup was not dispatched.');
  return { ...binding, failureCode: worker.error.code, failureMessage: worker.error.message };
}
// Rows that decide a contract's outcome. A hold remains decisive until an
// amendment explicitly links that exact native item to appended resolution work.
// A held native item stops deciding only when a retained amendment explicitly
// links that exact held item to a later appended work item. Later work alone
// never acknowledges an earlier hold.
function decidingRows(rows, record = null) {
  const resolved = new Set();
  for (const amendment of record?.amendments || []) {
    if (!Number.isSafeInteger(amendment.workItemN) || !Array.isArray(amendment.resolvedWorkItems)
        || !Array.isArray(amendment.resolvedNativeItems)) continue;
    for (const n of amendment.resolvedWorkItems) {
      const row = rows.find(item => item.n === n);
      const evidence = amendment.resolvedNativeItems.find(item => item.n === n && item.status === 'held'
        && item.jobId === record?.execution?.jobId
        && (!Number.isSafeInteger(item.taskRevision) || item.taskRevision === row?.taskRevision));
      if (Number.isSafeInteger(n) && n > 0 && n < amendment.workItemN && evidence && row?.status === 'held') resolved.add(n);
    }
  }
  return rows.filter(row => row.status !== 'held' || !resolved.has(row.n));
}

function projectRecovery(record, { job, nativeRead, currentTask, rows, workers }) {
  const nodeId = record.execution.nodeId;
  const ownsCurrentTask = ownsTask(record, job, currentTask);
  // The workforce inventory omits native diagnostic fields; retain those from
  // the scoped full control read while using the later inventory's state.
  const nativeRoot = nativeRead?.workers?.find(row => row.nodeId === nodeId);
  const inventoryRoot = workerRows(workers)?.find(row => row.nodeId === nodeId);
  const root = nativeRoot || inventoryRoot ? { ...nativeRoot, ...inventoryRoot } : null;
  const asks = Object.entries(nativeRead?.asks || {}).filter(([, ask]) => ownsCurrentTask && ask.nodeId === nodeId && ask.status === 'open'
    && (ask.taskRevision || 1) === (currentTask?.taskRevision || 1));
  record.blockingAsks = asks.map(([id, ask]) => ({ id, nodeId, taskRevision: ask.taskRevision || 1,
    question: ask.question, status: 'open', ...(ask.filedAt ? { filedAt: ask.filedAt } : {}), ...(ask.updatedAt ? { updatedAt: ask.updatedAt } : {}) }));
  const failure = job.lastFailure && (!job.lastFailure.taskRevision || job.lastFailure.taskRevision === currentTask?.taskRevision)
    ? { source: 'native-job', message: job.lastFailure.reason, code: job.lastFailure.code, at: job.lastFailure.at }
    : ownsCurrentTask && root?.error ? { source: 'native-worker', message: root.error.message, code: root.error.code } : null;
  if (failure?.message) record.failure = { ...failure, message: scrub(failure.message) };
  else delete record.failure;

  if (record.operation.kind === 'cancel' && job.state === 'closed') {
    let proof = record.operation.quiescence;
    const subtree = diagnosedStoppedSubtree(record, workers, nativeRead);
    // A lost receipt needs complete stopped native diagnostics for the owned
    // subtree. Paused/idle labels or stripped inventory alone prove no cleanup.
    if (!record.operation.expectedExecution && !confirmation(record, proof) && ownsTask(record, job, currentTask) && subtree) {
      proof = { status: 'confirmed', source: 'native-inventory', nodeId, jobId: job.id,
        taskRevision: currentTask.taskRevision, total: subtree.length, quiescent: subtree.length };
    }
    if (confirmation(record, proof)) {
      record.status = 'cancelled';
      record.operation = { ...record.operation, status: record.operation.status === 'confirmed' ? 'confirmed' : 'reconciled', quiescence: proof };
      record.execution = { ...record.execution, quiescence: proof };
    } else {
      const pending = record.operation.status === 'pending' && !record.operation.expectedExecution;
      record.status = pending ? 'cancelling' : 'unknown';
      record.operation = { ...record.operation, status: pending ? 'pending' : 'unknown' };
      record.execution = { ...record.execution, quiescence: proof || { status: 'unknown' } };
    }
    delete record.recovery;
    return;
  }
  if (record.operation.kind === 'cancel' && ['pending', 'unknown'].includes(record.operation.status)) {
    const unknown = record.operation.status === 'unknown' || record.operation.expectedExecution;
    record.status = unknown ? 'unknown' : 'cancelling';
    if (unknown) record.operation = { ...record.operation, status: 'unknown' };
    if (ownsCurrentTask && root?.state === 'failed') record.execution.status = 'failed';
    delete record.recovery;
    return;
  }
  const terminal = rows.length > 0 && rows.every(row => ['done', 'held'].includes(row.status));
  // A paused job keeps status paused. The worker can still fail or stop, and
  // that requirement has to stay on the record or the lead alert never fires.
  let retainPausedRecovery = false;
  if (!['cancelled', 'closed'].includes(record.status)) {
    if (ownsCurrentTask && currentTask.status !== 'verifying' && !terminal && root?.state === 'failed') {
      if (job.state === 'paused') retainPausedRecovery = true;
      else {
        record.status = 'recovery_required';
        record.reportedOutcome.status = 'recovery_required';
      }
      record.execution.status = 'failed';
      record.recovery = { status: 'required', outcome: 'unknown', automaticReplay: false,
        nodeId, taskRevision: currentTask.taskRevision,
        cause: record.failure || { source: 'native-worker-state', code: 'FLEET_V5_EXECUTION_FAILED',
          message: 'Native worker execution failed; inspect the retained startup or turn failure before any recovery.' } };
    }
    // A failed worker is reported even when its current item is held: the item stays held for the lead, and the
    // failure still reaches the recovery record and the worker-failed event. A held item still hides a stopped worker.
    else if (ownsCurrentTask && currentTask.status === 'held' || terminal && decidingRows(rows, record).some(row => row.status === 'held')) record.status = 'held';
    else if (ownsCurrentTask && currentTask.status !== 'verifying' && !terminal && root?.state === 'stopped') {
      if (job.state === 'paused') retainPausedRecovery = true;
      else {
        record.status = 'recovery_required';
        record.reportedOutcome.status = 'recovery_required';
      }
      record.execution.status = 'stopped';
      record.recovery = { status: 'required', outcome: 'unknown', automaticReplay: false,
        nodeId, taskRevision: currentTask?.taskRevision ?? null,
        cause: record.failure || { source: 'native-worker-state', code: 'FLEET_V5_EXECUTION_STOPPED',
          message: scrub(root.statusNote || 'Native worker stopped with unfinished contract work; the interrupted outcome is unconfirmed.') } };
    }
  }
  if (record.status !== 'recovery_required' && !retainPausedRecovery) delete record.recovery;
}

async function quiesceCancellation({ control, record, reason, expectedRevision, expectedExecution = null }) {
  const nodeId = record.execution.nodeId;
  const inspect = async () => {
    const [job, read] = await Promise.all([
      control.request({ action: 'job-read', id: record.execution.jobId, view: 'full' }),
      control.request({ action: 'read', nodeId, view: 'full' })
    ]);
    const task = read.tasks?.[nodeId];
    if (!ownsTask(record, job, task)) throw refusal('FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN',
      'The current native task no longer belongs to this contract; no execution stop was dispatched.');
    if (expectedExecution && !matchesExecution(record, expectedExecution, job, read))
      throw refusal('FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN', 'The failed startup launch, task, actor or tree changed before cleanup.');
    return { job, read, task };
  };
  const before = await inspect();
  if (before.read.revision !== expectedRevision) throw refusal('FLEET_CONTROL_STALE_REVISION', 'The native control revision changed before cancellation.');
  const fence = expectedExecution ? { expectedExecution } : {};
  const closed = await control.request({ action: 'job-close', id: record.execution.jobId, reason, expectedRevision, ...fence });
  // Re-read ownership as well as revision between the two native mutations.
  // The stop still uses native revision fencing; no stale stop is retried.
  const after = await inspect();
  const stopped = await control.request({ action: 'stop-subtree', nodeId, expectedRevision: after.read.revision, ...fence });
  const result = stopped?.result;
  const root = result?.receipts?.find(row => row.nodeId === nodeId);
  if (result?.ok !== true || result.nodeId !== nodeId || result.action !== 'stop-subtree'
      || !Number.isSafeInteger(result.total) || result.total < 1 || result.quiescent !== result.total
      || result.failed !== 0 || result.fenced === true || root?.quiescent !== true) {
    throw refusal('FLEET_V5_CANCEL_QUIESCENCE_UNCONFIRMED', 'Native execution quiescence was not positively confirmed.',
      { status: 'unknown', source: 'native-stop-subtree' });
  }
  if (expectedExecution) {
    const receipts = result.receipts;
    if (!Array.isArray(receipts) || result.omittedReceipts !== 0 || receipts.length !== result.total
        || receipts.length !== expectedExecution.memberNodeIds.length || new Set(receipts.map(row => row.nodeId)).size !== receipts.length
        || receipts.some(row => row.quiescent !== true || row.state !== 'stopped' || !expectedExecution.memberNodeIds.includes(row.nodeId)))
      throw refusal('FLEET_V5_CANCEL_QUIESCENCE_UNCONFIRMED', 'Native cleanup did not positively cover every bound owned member.');
    const readback = await inspect();
    if (readback.job.state !== 'closed' || readback.read.workers.some(row => row.nodeId === nodeId && (row.state !== 'stopped' || row.turn !== 'none')))
      throw refusal('FLEET_V5_CANCEL_QUIESCENCE_UNCONFIRMED', 'Native stopped execution did not survive its identity-bound readback.');
  }
  return { revision: stopped.revision, closed, stopped, quiescence: { status: 'confirmed', source: 'native-stop-subtree',
    nodeId, jobId: record.execution.jobId, taskRevision: after.task.taskRevision,
    ...(expectedExecution ? { execution: expectedExecution } : {}),
    total: result.total, quiescent: result.quiescent, controlRevision: stopped.revision } };
}
module.exports = { decidingRows, projectRecovery, quiesceCancellation, failedStartupBinding, matchesExecution, matchesConfirmedStartupResume, administrativeStartupResume };
