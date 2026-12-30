'use strict';

// This is an evidence join, not a second outcome classifier. Its inputs are
// decoded native records and the same full native reads used by inspect.
const crypto = require('node:crypto');
const { FIELDS } = require('./fleet-usage');
const { projectOperationalObservation } = require('./fleet-v5-measurements');
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const digest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
const identity = (kind, value) => `${kind}_${digest(value)}`;
const same = (a, b) => stable(a) === stable(b);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

// Exact discovery filters and the declared fallback choose a configuration;
// they do not change the work or the reliability/cost policy being measured.
// All other semantic inputs, including scope, checks, rules and budgets, stay.
function comparisonKey(contract, options = {}) {
  let work;
  try { work = require('./fleet-v5-contracts').selectionWorkIdentity(contract); } catch { return null; }
  if (!work) return null;
  const content = structuredClone(work.semantic);
  for (const key of ['expectedControlRevision', 'computerId', 'provider', 'model', 'vendorEffort']) delete content[key];
  if (content.policy) for (const key of ['baselineCandidateId', 'baselineConfiguration']) delete content.policy[key];
  const isAuto = Boolean(options?.automaticModelSelection
    || (process.env.FLEET_AUTOMATIC_MODEL_SELECTION === '1' || process.env.FLEET_AUTOMATIC_MODEL_SELECTION === 'true'
    || process.env.TESI_AUTOMATIC_MODEL_SELECTION === '1' || process.env.TESI_AUTOMATIC_MODEL_SELECTION === 'true'));
  if (isAuto) {
    delete content.objective;
    if (content.scope && typeof content.scope === 'object') {
      if (content.requirements?.scope === content.scope.prompt) delete content.requirements.scope;
      delete content.scope.prompt;
    }
  }
  return identity('work', content);
}

function prove(record, { job, nativeRead, nativeTask, usage } = {}, options = {}) {
  const no = reason => ({ status: 'unknown', reason });
  const item = job?.items?.[0], execution = record.execution, receipt = record.selectionReceipt;
  let work;
  try { work = require('./fleet-v5-contracts').selectionWorkIdentity(record.reviewSource?.contract); } catch { return no('original-compiled-source-unknown'); }
  if (!work || !same(work.normalized, record.contract) || !same(work.nativeComposition, record.composition || null)) return no('original-compiled-source-unknown');
  if (require('./fleet-v5-contracts').determinacyBlocks(record)) return no('completion-determinacy-incomplete');
  if (record.amendments?.length || job?.items?.length !== 1
      || job.page && (job.page.offset !== 0 || job.page.total !== 1 || job.page.nextOffset !== null)) return no('work-scope-not-single-original-task');
  const { expectedControlRevision: _precondition, ...original } = record.contract;
  if (typeof record.idempotencyKey !== 'string'
      || record.contractId !== `fc_${crypto.createHash('sha256').update(record.idempotencyKey).digest('hex').slice(0,32)}`
      || digest(original) !== record.inputDigest || !receipt?.selectedCandidateId
      || !same(receipt.configuration, record.selection)) return no('original-selection-binding-unknown');
  if (!execution?.nodeId || job.id !== execution.jobId || job.id !== record.contractId
      || job.nodeId !== execution.nodeId || item.n !== 1 || item.status !== 'done'
      || !Number.isSafeInteger(item.taskRevision) || nativeTask?.taskRevision !== item.taskRevision
      || nativeTask.status !== 'completed'
      || nativeRead?.tasks?.[execution.nodeId]?.taskRevision !== item.taskRevision
      || !same(item.requirements, work.nativeRequirements)
      || !same(nativeTask.requirements, work.nativeRequirements)) return no('native-task-binding-unknown');
  const snapshot = nativeRead.executionBindings?.[execution.nodeId], binding = snapshot?.binding;
  const originalBinding = record.ownedExecution?.snapshot?.binding;
  if (!binding || nativeTask.lane !== job.id || binding.jobId !== job.id || binding.nodeId !== job.nodeId
      || binding.launchId !== execution.launchId || binding.taskRevision !== item.taskRevision
      || binding.actor !== nativeRead.nativeIdentity?.actor || binding.treeKey !== nativeRead.nativeIdentity?.treeKey
      || snapshot.conversation?.threadId !== execution.threadId || !execution.threadId
      || snapshot.conversation.provider !== record.selection.provider || snapshot.conversation.model !== record.selection.model
      || binding.memberNodeIds?.length !== 1 || snapshot.pendingConfiguration
      || !originalBinding || ['actor','treeKey','jobId','nodeId','launchId','taskRevision'].some(key => originalBinding[key] !== binding[key])) return no('native-execution-binding-unknown');
  const worker = nativeRead.workers?.find(worker => worker.nodeId === execution.nodeId);
  if (!worker || worker.sessionId !== execution.launchId || worker.threadId !== execution.threadId
      || worker.provider !== record.selection.provider || worker.model !== record.selection.model
      || !['idle', 'none'].includes(worker.turn) || worker.lastTurn?.status !== 'completed'
      || !date(worker.lastTurn.completedAt)) return no('native-closing-turn-not-complete');
  if (!nativeRead.asks || Object.values(nativeRead.asks).some(ask => ask.nodeId === execution.nodeId
      && ask.taskRevision === item.taskRevision && ask.status !== 'answered')) return no('ask-coverage-unknown-or-open');
  if (['pending', 'unknown'].includes(record.operation?.status)
      || ['cancelled', 'cancelling', 'preparing', 'held'].includes(record.status)
      || record.operation?.admission === 'account-exhausted'
      || nativeTask?.status === 'held') return no('operation-not-final');
  const assessment = nativeTask.assessment, verification = nativeTask.verification;
  if (assessment?.source !== 'lead' || assessment.taskRevision !== item.taskRevision
      || !['accepted', 'rejected'].includes(assessment.decision) || !date(assessment.at)
      || !same(item.assessment, assessment)) return no('terminal-authoritative-assessment-missing');
  const checks = work.nativeRequirements.checks || [];
  if (!checks.length || verification?.source !== 'Fleet' || verification.status !== 'passed'
      || !date(verification.finishedAt) || Date.parse(verification.finishedAt) > Date.parse(assessment.at)
      || verification.checks?.length !== checks.length || checks.some(check =>
        verification.checks.filter(result => result.id === check.id && result.status === 'passed').length !== 1)) return no('exact-native-verification-incomplete');
  // Only measured cost dimensions can rank a candidate. Optional provider
  // breakdowns stay unknown, but an unrequested breakdown must not invalidate
  // complete input/output/total accounting. A policy that prices it still
  // requires that exact counter; an unknown cost dimension never learns.
  const costDimensions = Object.entries(record.contract.policy?.costWeights || { totalTokens: 1 })
    .filter(([, weight]) => Number.isFinite(weight) && weight > 0).map(([field]) => field);
  if (costDimensions.some(field => field !== 'checks' && !FIELDS.includes(field))) return no('policy-cost-dimension-unmeasured');
  const requiredFields = [...new Set(['inputTokens', 'outputTokens', 'totalTokens', ...costDimensions.filter(field => FIELDS.includes(field))])];
  const observation = record.operationalObservation;
  const policyVersion = `policy-sha256:${digest({ policy: record.contract.policy || {}, constraints: record.contract.constraints || {}, resourceLimits: record.contract.resourceLimits || {} })}`;
  const measured = projectOperationalObservation({ configuration: record.selection, runtimeRevision: record.selection.runtimeRevision,
    policyVersion, usage, usageQuery: { action: 'usage-read', contractId: record.contractId, view: 'full' },
    job, workers: nativeRead.workers, contractId: record.contractId, verification,
    taskRevision: item.taskRevision, verificationTaskRevision: item.taskRevision });
  if (observation?.schema !== 'ai.toolsenabled/fleet-v5-operational-observation/v1'
      || observation.runtimeRevision !== record.selection.runtimeRevision || observation.policyVersion !== policyVersion
      || !same(observation.configuration, measured.configuration)
      || !same(observation.usage?.tokens, measured.usage.tokens) || !same(observation.usage?.coverage, measured.usage.coverage)
      || observation.groupingFingerprint !== digest({ configuration: observation.configuration,
        runtimeRevision: observation.runtimeRevision, policyVersion })
      || observation.checkedVerification?.revisionBinding !== 'matched'
      || observation.workforce?.complete !== true || observation.workforce.memberCount !== 1
      || observation.usage?.attribution !== 'contract-scoped'
      || observation.usage.attempts < 1 || !usage?.items?.length
      || usage.items.some(row => row.contractId !== record.contractId || row.jobId !== job.id
        || row.nodeId !== job.nodeId || row.taskRevision !== item.taskRevision)
      || requiredFields.some(field => !measured.usage.tokens[field]?.complete || !observation.usage.tokens[field]?.complete
        || !Number.isSafeInteger(observation.usage.tokens[field].subtotal) || observation.usage.tokens[field].subtotal < 0)) return no('complete-scoped-operational-cost-missing');
  const totalCost = Object.fromEntries(requiredFields.map(field => [field, observation.usage.tokens[field].subtotal]));
  totalCost.checks = verification.checks.length;
  const evidence = { schema: 'ai.toolsenabled/fleet-v6-selection-evidence/v1', contractId: record.contractId,
    candidateId: receipt.selectedCandidateId, configuration: structuredClone(record.selection), comparisonKey: comparisonKey(record.reviewSource?.contract, options),
    binding: { actor: binding.actor, treeKey: binding.treeKey, jobId: job.id, nodeId: job.nodeId, taskRevision: item.taskRevision,
      launchId: execution.launchId, threadId: execution.threadId },
    assessment: { source: assessment.source, decision: assessment.decision, at: assessment.at,
      identity: identity('assessment', assessment) },
    verification: { source: 'Fleet', finishedAt: verification.finishedAt, identity: identity('verification', verification),
      checks: structuredClone(checks) },
    closingTurn: { turnId: worker.lastTurn.turnId, completedAt: worker.lastTurn.completedAt }, totalCost,
    observedAt: Date.parse(worker.lastTurn.completedAt) > Date.parse(assessment.at) ? worker.lastTurn.completedAt : assessment.at };
  evidence.trialId = identity('trial', evidence);
  return { status: 'matched', evidence };
}

function retain(record, inputs, options = {}) {
  const proof = prove(record, inputs, options);
  if (!record.selectionEvidence && proof.evidence) record.selectionEvidence = proof.evidence;
  // One contract is one trial. Reassessment/amendment may invalidate its use;
  // neither a refresh timestamp nor a changed assessment relabels its history.
  record.selectionEvidenceCurrent = proof.evidence && same(proof.evidence, record.selectionEvidence)
    ? { status: 'matched', trialId: proof.evidence.trialId }
    : { status: 'unknown', reason: proof.reason || 'original-trial-evidence-changed' };
}
function row(record, contract, candidates, options = {}) {
  const evidence = record.selectionEvidence;
  if (!evidence || record.selectionEvidenceCurrent?.status !== 'matched'
      || record.selectionEvidenceCurrent.trialId !== evidence.trialId) return null;
  const currentKey = comparisonKey(contract, options);
  const isAuto = Boolean(options?.automaticModelSelection
    || (process.env.FLEET_AUTOMATIC_MODEL_SELECTION === '1' || process.env.FLEET_AUTOMATIC_MODEL_SELECTION === 'true'
    || process.env.TESI_AUTOMATIC_MODEL_SELECTION === '1' || process.env.TESI_AUTOMATIC_MODEL_SELECTION === 'true'));
  const matches = evidence.comparisonKey === currentKey || (isAuto && comparisonKey(record.reviewSource?.contract || record.contract, options) === currentKey);
  if (!matches) return null;
  const candidate = candidates.find(candidate => (candidate.id || candidate.candidateId) === evidence.candidateId);
  if (!candidate || !same(candidate.configuration, evidence.configuration)) return null;
  const totalCost = Object.fromEntries(Object.entries(evidence.totalCost)
    .filter(([dimension]) => Object.hasOwn(contract.policy?.costWeights || {}, dimension)));
  return { candidateId: evidence.candidateId, checked: true, outcome: evidence.assessment.decision,
    totalCost, observedAt: evidence.observedAt,
    provenance: { source: 'native-fleet-terminal-assessment', version: evidence.trialId } };
}
module.exports = Object.freeze({ comparisonKey, prove, retain, row });
