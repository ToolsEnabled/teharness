'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
// Bounded re-reads when another writer moved the control revision before this submission's job write.
const JOB_STALE_RETRIES = 8;
const { selectConfiguration, operationalSupplyMetadata } = require('./fleet-v5-selector');
const taskResults = require('./fleet-task-results');
const { decidingRows, projectRecovery, quiesceCancellation, failedStartupBinding, matchesExecution, matchesConfirmedStartupResume, administrativeStartupResume } = require('./fleet-v5-recovery');
const { projectOperationalObservation, workforceProjection } = require('./fleet-v5-measurements');
const contractReview = require('./fleet-v5-review');
const catalogLib = require('./fleet-v5-catalog');
const determinacyLib = require('./fleet-v5-determinacy');
const verification = require('./fleet-contract-verification');
const recordParts = require('./fleet-v5-record-parts');
const { assertNoPlaintextMemorySecrets } = require('./state-store');
const ownerDecisions = require('./fleet-v6-owner-decisions');

const NAMESPACE = 'fleet.v5.contracts';
const WAIVER_NAMESPACE = 'fleet.v5.determinacy-waivers';
const KEY_PREFIX = 'submission-';
function error(code, message, details) {
  const err = Object.assign(new Error(message), { code });
  if (details && typeof details === 'object') {
    for (const [key, value] of Object.entries(details)) {
      if (key !== 'code' && key !== 'message') err[key] = value;
    }
  }
  throw err;
}
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function json(value) { return JSON.stringify(value); }
function assertObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) error('FLEET_V5_CONTRACT_INVALID', `${field} must be an object.`);
}
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function contractDigest(contract) { return hash(stable(contract)); }
function keyFor(idempotencyKey) { return KEY_PREFIX + hash(idempotencyKey); }
// Pure identity calculation shared with the central router. Filesystem and
// account admission still run only in the native service on the destination.
function submissionIdentity({ contract, idempotencyKey } = {}) {
  assertObject(contract, 'contract');
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(idempotencyKey))
    error('FLEET_V5_IDEMPOTENCY_KEY_INVALID', 'A stable idempotencyKey is required.');
  normalizeScope(contract.scope);
  const compiled = compiledComposition(contract);
  const work = structuredClone(composedWork(contract, compiled).contract);
  // workspaceRoot is native admission data and is not retained in normalized
  // requirements. A central Linux Hub must not parse a Windows target path.
  if (work.requirements) delete work.requirements.workspaceRoot;
  const normalized = ownerDecisions.applyOwnerDecisionClasses({ ...structuredClone(contract), rules: validateRules(contract.rules),
    requirements: normalizedRequirements(work),
    resourceLimits: normalizedResourceLimits(contract.resourceLimits || {}) });
  const { expectedControlRevision: _precondition, ...content } = normalized;
  return { key: keyFor(idempotencyKey), contractId: `fc_${hash(idempotencyKey).slice(0, 32)}`,
    inputDigest: contractDigest(content) };
}
const MAX_INSPECT_WAIT_MS = 600000;
const INSPECT_POLL_MS = 250;
// A retained record can outgrow one Fleet memory value (reports, amendments).
// Its large subtrees then move to immutable content-addressed part entries and
// the record entry lists their paths; nothing is dropped or truncated.
const PART_KEY_PREFIX = 'part-';
const PART_BYTES = 24 * 1024;
const INLINE_BYTES = 1024;
function jsonBytes(value) { return Buffer.byteLength(json(value), 'utf8'); }
function textChunks(text) {
  const chunks = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + PART_BYTES);
    while (jsonBytes(text.slice(start, end)) > PART_BYTES) end = start + Math.floor((end - start) / 2);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
    chunks.push(text.slice(start, end)); start = end;
  }
  return chunks;
}
function packRecord(record) {
  const parts = new Map(), storageParts = [];
  const put = value => { const key = PART_KEY_PREFIX + hash(json(value)); parts.set(key, value); return key; };
  function visit(value, path) {
    if (jsonBytes(value) <= PART_BYTES) return value;
    if (typeof value === 'string') { storageParts.push({ path, text: textChunks(value).map(put) }); return null; }
    if (!value || typeof value !== 'object') return value;
    const copy = Array.isArray(value) ? [...value] : { ...value };
    for (const key of Object.keys(copy)) copy[key] = visit(copy[key], [...path, Array.isArray(copy) ? Number(key) : key]);
    const largest = Object.keys(copy).filter(key => copy[key] !== null && jsonBytes(copy[key]) > INLINE_BYTES)
      .sort((a, b) => jsonBytes(copy[b]) - jsonBytes(copy[a]));
    for (const key of largest) {
      if (path.length && jsonBytes(copy) <= PART_BYTES) break;
      storageParts.push({ path: [...path, Array.isArray(copy) ? Number(key) : key], part: put(copy[key]) }); copy[key] = null;
    }
    return copy;
  }
  return { main: { ...visit(record, []), storageParts }, parts };
}
function originalTaskChecks(contract) {
  if (!contract?.compose) return [];
  const compiled = catalogLib.compileContract({ catalog: contract.catalog, compose: contract.compose });
  if (compiled.status !== 'compiled') error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Retained task snippet checks cannot be compiled.');
  return taskResults.requirements({ checks: withoutCovers(compiled.tasks.flatMap(task => task.checks)) }).checks || [];
}
function activeCompletionChecks(record) {
  const original = !(record.amendments || []).some(row => row.appendedWork === true);
  return mergeById(record.contract?.requirements?.checks || [], original ? originalTaskChecks(record.contract) : []);
}
function declaredFolder(contract) {
  const scope = contract?.scope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || scope.mode !== 'folder'
      || typeof scope.folder !== 'string' || !scope.folder.trim()) return null;
  return scope.folder;
}
function gateMaterial(record) {
  const contract = record?.contract || {};
  const checks = activeCompletionChecks(record).filter(check => check && typeof check.command === 'string' && check.command);
  const prompt = typeof contract.scope === 'string' ? contract.scope : (typeof contract.scope?.prompt === 'string' ? contract.scope.prompt : '');
  const taskText = [contract.objective, contract.definitionOfDone, prompt].filter(value => typeof value === 'string').join('\n');
  const inputs = Array.isArray(contract.requirements?.inputs) ? contract.requirements.inputs : [];
  return { checks, taskText, inputs };
}
function determinacyBlocks(record) {
  if (!declaredFolder(record.contract)) return false;
  const material = gateMaterial(record);
  if (!material.checks.length) return false;
  const digest = determinacyLib.gateDigest(material);
  if (!record.determinacy || record.determinacy.digest !== digest) return true;
  // Reconstruct the gate from its retained native run and digest. Cached
  // presentation rows are not proof that an unrun check was qualified.
  return determinacyLib.projectGate({ gate: record.determinacy, checks: material.checks,
    waivers: record.determinacyWaivers || [], digest })
    .some(row => row.status !== 'passed' && row.status !== 'waived');
}
function observeRecord(record) {
  const observedAt = new Date().toISOString();
  const { observeAsk } = require('./fleet-v2-control-surface');
  for (const field of ['asks', 'blockingAsks']) if (record[field]) record[field] = record[field].map(ask => observeAsk(ask, observedAt));
  record.completion = contractReview.completionSummary(activeCompletionChecks(record), record.checkedOutcome?.status || 'unknown');
  // View only. The stored contract keeps an explicit list and otherwise omits
  // the field, so existing submission identities stay unchanged.
  if (record.contract && typeof record.contract === 'object' && !Array.isArray(record.contract)) {
    record.ownerDecisionClasses = ownerDecisions.effectiveClasses(
      Object.hasOwn(record.contract, 'ownerDecisionClasses') ? record.contract.ownerDecisionClasses : undefined);
    if (record.contract.modelPolicy !== undefined && record.modelPolicy === undefined) {
      record.modelPolicy = record.contract.modelPolicy;
    }
    const taintItems = [record.taint, record.contract.taint, record.checkedOutcome?.taint].filter(t => t && typeof t === 'object');
    if (taintItems.length) {
      const sources = new Set();
      let tainted = false;
      for (const item of taintItems) {
        if (item.tainted === true || item.trustLevel === 'untrusted') tainted = true;
        if (Array.isArray(item.untrustedSources)) {
          for (const s of item.untrustedSources) {
            if (typeof s === 'string' && s.trim()) { sources.add(s.trim()); tainted = true; }
          }
        }
      }
      record.taint = { tainted, untrustedSources: [...sources], trustLevel: tainted ? 'untrusted' : 'verified' };
    }
  }
  return record;
}
// A refusal code alone is insufficient: a later start can fail with the same
// code after a worker/job exists. Require the native pre-mutation receipt,
// bound to this contract, and inspect it only during capabilities.apply.
function preparationAdmission(value, contractId) {
  if (value?.schema !== 'ai.toolsenabled/fleet-preparation-admission/v1'
      || value.source !== 'native-add-worker' || value.contractId !== contractId
      || value.parentNodeId !== null || value.prepared !== false || value.nodeId !== null
      || value.jobCreated !== false || !['width', 'depth', 'retained-nodes'].includes(value.reason)
      || !Number.isSafeInteger(value.used) || value.used < 0
      || !Number.isSafeInteger(value.limit) || value.limit < 0
      || (value.reason === 'depth' ? value.used <= value.limit : value.used < value.limit)
      || value.retryable !== (value.reason === 'width' && value.limit > 0)) return null;
  return structuredClone(value);
}
function resumeAdmission(value, contractId, nodeId) {
  if (value?.schema !== 'ai.toolsenabled/fleet-resume-admission/v1'
      || value.source !== 'native-resume-worker'
      || value.contractId !== contractId || value.jobId !== contractId
      || typeof nodeId !== 'string' || !nodeId || value.nodeId !== nodeId
      || value.started !== false || value.firstTurnDispatched !== false
      || !['width', 'depth'].includes(value.reason)
      || !Number.isSafeInteger(value.used) || value.used < 0
      || !Number.isSafeInteger(value.limit) || value.limit < 0
      || (value.reason === 'depth' ? value.used <= value.limit : value.used < value.limit)
      || value.retryable !== (value.reason === 'width' && value.limit > 0)) return null;
  return structuredClone(value);
}
function waitingPrePreparation(record) {
  return record?.status === 'waiting_capacity' && record.execution?.nodeId === null
    && record.execution.jobId === null && record.operation?.kind === 'submit'
    && record.operation.status === 'waiting_capacity'
    && preparationAdmission(record.operation.admission, record.contractId)?.retryable === true;
}
function waitingPreFirstTurnResume(record) {
  return record?.status === 'waiting_capacity'
    && typeof record.execution?.nodeId === 'string' && Boolean(record.execution.nodeId)
    && record.execution.jobId === record.contractId
    && record.execution.status === 'assigned'
    && !record.ownedExecution?.snapshot
    && record.operation?.kind === 'submit'
    && record.operation.status === 'waiting_capacity'
    && resumeAdmission(record.operation.admission, record.contractId, record.execution.nodeId)?.retryable === true;
}
function waitingCapacity(record) {
  return waitingPrePreparation(record) || waitingPreFirstTurnResume(record);
}
function recordView(record) { const {reviewSource:_privateSource,capacityRequest:_queuedRequest,capacityInternal:_internalSource,...view}=record;return observeRecord(structuredClone(view)); }
// Rule IDs are schema-validated identifiers, but StateStore quite correctly
// treats arbitrary object keys as potentially credential-bearing. Persist the
// typed rule map as entries so IDs occupy a value field at the generic memory
// boundary; decode only the explicit versioned envelope on contract reads.
const RULE_MAP_STORAGE_KEY = '__fleetRuleMapV1';
function mapRuleStorage(value, direction) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(entry => mapRuleStorage(entry, direction));
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'rules' && direction === 'decode' && entry && typeof entry === 'object'
        && Object.keys(entry).length === 1 && Array.isArray(entry[RULE_MAP_STORAGE_KEY])) {
      const rules = {};
      for (const row of entry[RULE_MAP_STORAGE_KEY]) {
        if (!row || typeof row.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.id)
            || typeof row.text !== 'string' || !row.text.trim() || Object.hasOwn(rules, row.id))
          error('FLEET_V5_CONTRACT_STORAGE_INVALID', 'A retained typed rule map is malformed.');
        rules[row.id] = row.text;
      }
      result[key] = rules;
    } else if (key === 'rules' && direction === 'encode' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rows = Object.entries(entry);
      if (rows.some(([id, text]) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || typeof text !== 'string' || !text.trim()))
        error('FLEET_V5_CONTRACT_STORAGE_INVALID', 'Only validated Fleet rule maps can use typed contract storage.');
      result[key] = { [RULE_MAP_STORAGE_KEY]: rows.map(([id, text]) => ({ id, text })) };
    } else result[key] = mapRuleStorage(entry, direction);
  }
  return result;
}
// Native account-continuation links carry a Fleet launch identifier under the
// historical sessionId field. Encode only that typed root metadata, never
// arbitrary contract input, while leaving every value subject to secret scanning.
function mapAccountContinuationStorage(record, direction) {
  const marker = '__fleetNativeLaunchV1';
  function identity(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const source = direction === 'encode' ? 'sessionId' : marker;
    if (direction === 'encode' && Object.hasOwn(value, marker))
      error('FLEET_V5_CONTRACT_STORAGE_INVALID', 'Native continuation launch metadata is reserved.');
    if (!Object.hasOwn(value, source)) return value;
    const launchId = value[source];
    if ((launchId !== null && (typeof launchId !== 'string' || !/^openshell-[A-Za-z0-9-]{1,128}$/.test(launchId)))
        || (direction === 'decode' && Object.hasOwn(value, 'sessionId')))
      error('FLEET_V5_CONTRACT_STORAGE_INVALID', 'Native continuation launch identity is malformed.');
    const { [source]: _source, ...rest } = value;
    return { ...rest, [direction === 'encode' ? marker : 'sessionId']: launchId };
  }
  function link(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return { ...value, ...(value.from ? { from: identity(value.from) } : {}),
      ...(value.to ? { to: identity(value.to) } : {}) };
  }
  return { ...record, ...(record.accountWait ? { accountWait: link(record.accountWait) } : {}),
    ...(Array.isArray(record.accountContinuations) ? { accountContinuations: record.accountContinuations.map(link) } : {}) };
}
// Only this native-owned root index may encode its derived digest. The
// complete definition array remains plaintext and credential-scanned before
// any parts or native worker effect. Arbitrary digest fields are not metadata.
function mapCheckHistoryStorage(record, direction) {
  const history = record?.checkIdentityHistory;
  if (!history) return record;
  if (record.schema !== 'ai.toolsenabled/fleet-v5-contract/v1'
      || record.contractId !== `fc_${hash(record.idempotencyKey).slice(0, 32)}`
      || history.version !== 1 || typeof history.complete !== 'boolean'
      || !Array.isArray(history.definitions)
      || Object.keys(history).some(key => !['version', 'complete', 'definitions', 'digest'].includes(key)))
    error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Native check identity storage has invalid producer context.');
  let digest = history.digest;
  if (direction === 'decode' && digest && typeof digest === 'object') {
    const words = digest.__fleetCheckDigestV1;
    if (Object.keys(digest).length !== 1 || !Array.isArray(words) || words.length !== 4
        || words.some(word => typeof word !== 'string' || !/^[0-9a-f]{16}$/.test(word)))
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Native check identity digest encoding is malformed.');
    digest = words.join('');
  }
  let definitions;
  try { definitions = taskResults.requirements({ checks: history.definitions }).checks; }
  catch { error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Native check identity definitions are invalid.'); }
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)
      || stable(definitions) !== stable(history.definitions) || hash(stable(definitions)) !== digest)
    error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Native check identity digest does not match its exact definitions.');
  return { ...record, checkIdentityHistory: { ...history,
    digest: direction === 'encode' ? { __fleetCheckDigestV1: digest.match(/.{16}/g) } : digest } };
}
// Only native operational observation policy digests are represented as words.
// The retained contract is the authority: a caller string or stale digest cannot
// use this representation to bypass the unchanged generic credential scan.
function mapPolicyObservationStorage(record, direction) {
  const marker='__fleetPolicyDigestV1';
  function observation(value, contract) {
    if(!value || !Object.hasOwn(value,'policyVersion')) return value;
    if(record.schema!=='ai.toolsenabled/fleet-v5-contract/v1'
        || record.contractId!==`fc_${hash(record.idempotencyKey).slice(0,32)}`
        || value.schema!=='ai.toolsenabled/fleet-v5-operational-observation/v1' || !contract)
      error('FLEET_V5_OBSERVATION_POLICY_INVALID','The observation has no native retained contract context.');
    const expected=hash(stable({policy:contract.policy||{},constraints:contract.constraints||{},resourceLimits:contract.resourceLimits||{}}));
    let version=value.policyVersion;
    if(direction==='decode' && version && typeof version==='object'){
      const words=version[marker];
      if(Object.keys(version).length!==1 || !Array.isArray(words) || words.length!==4
          || words.some(word=>typeof word!=='string' || !/^[0-9a-f]{16}$/.test(word)))
        error('FLEET_V5_OBSERVATION_POLICY_INVALID','Malformed native observation policy digest.');
      version='policy-sha256:'+words.join('');
    }
    if(version!=='policy-sha256:'+expected)
      error('FLEET_V5_OBSERVATION_POLICY_INVALID','Observation policy digest does not match its exact retained contract.');
    return {...value,policyVersion:direction==='encode'?{[marker]:expected.match(/.{16}/g)}:version};
  }
  return {...record,
    ...(record.operationalObservation?{operationalObservation:observation(record.operationalObservation,record.contract)}:{}),
    ...(Array.isArray(record.effortHistory)?{effortHistory:record.effortHistory.map(row=>({...row,
      ...(row.operationalObservation?{operationalObservation:observation(row.operationalObservation,row.contract)}:{})}))}:{})};
}
// Review-source proofs. Proving a stored review re-derives it from the
// original source (normalize, compile, review, gkat reach), and a proven result
// is kept under a sha256 of the exact stored inputs that were proven: in this
// process, and per contract in the store (createFleetV5Contracts reviewProofs).
// A changed or tampered input hashes differently and is fully validated again;
// cheap identity checks always run.
//
// The key covers the stored inputs ONLY. It used to cover analysisCodeDigest()
// as well, so that a release re-validated every retained review against the new
// analysis code. That cost far more than it bought. The digest hashes every
// module in this directory plus the Node version, so changing any one file --
// or upgrading Node -- discarded every proof in the store at once and forced a
// full re-derivation of every retained contract. A retained review is the
// analysis the submitting lead saw, produced by the build that reviewed it, and
// a later build whose normalization or review wording moved on cannot reproduce
// it. That contract then refused for ever, on read as well as write, taking its
// status, phase and work items down with it, and each release froze a new set.
// Re-validating history against today's analysis code is not what keeps a
// review honest: the key is not a secret -- anything that can write this store
// can also read this directory and compute either form -- so dropping the code
// digest from it removes no barrier to forgery. Tampering still fails closed,
// because edited review bytes or an edited source change the stored inputs, so
// the key no longer matches, the proof is not read and the full re-derivation
// runs and refuses, exactly as before. The digest is still recorded on the row
// as provenance: it names the build that proved it.
//
// Rows written before that change carry no provenance and a key that covers the
// proving build's analysisCodeDigest() as well. Re-deriving them under a later
// build is exactly what froze them (historical contracts on a local workstation:
// every one proven by a genuine shipped build, none damaged). Such a
// legacy row is accepted when its key is the former key of the same stored
// inputs under one of LEGACY_PROOF_BUILDS, the analysis digests of the Fleet
// builds TEHarness shipped while that form was written (each release tree's lib
// directory under Node v22.23.4). It is then re-keyed in the current form with
// that build as its provenance. A legacy row that matches none of them is a
// cache miss, as any other, and the full re-derivation runs.
const PROOF_NAMESPACE = 'fleet.v5.contract-proofs';
// Distinct analysisCodeDigest() values of historical Fleet lib trees for backward-compatible proof re-keying.
const LEGACY_PROOF_BUILDS = Object.freeze([
  '00598df6e05bb26b8771cf33514d2dabb90344627c56f9b2865762e966b9a3e6',
  '076564063c533b2cb7c2306106df8dd556a3d3b856d362539bc994122afb384f',
  '0a451dfbc681292418f97e1c6dcdbec2f14765803edabe24a1c4543aa038a465',
  '0b64025b668c34e3b3987ef5e0e23060a32a55697e6cd250896f97363e3e6cb7',
  '0d352368e2ccce11bf9612f63d084cc30a15ebaf8cbde335d652afc209c6e410',
  '116eb2b6e59c688eaae9efc6a0f2723c863a134687cafec6ef5dba50f38f6ccf',
  '1a7f143836ef7fcec3811bfaea57a12495f9396843f4388c5ee484a7aca3c9b4',
  '1c68d05ea308a6a5cf1b153aef9b8917671687287deb5bcafcb8770ddd2ce99e',
  '1cc200b4efa03e29ba48e6e83e0208739c2637af42571d5b91774b4205f57986',
  '228cb270dd78ac190aece26d6a64067f857d10eb816fdb06209436a976fa578b',
  '24e2f97eeccb682f1f6635c7747d938414235203eb462c94b5e69e303bec9ba3',
  '2a948bbc752f11521d9b0eece8e575c4acb6d5e1789b8c5e7bffd508cb3be04a',
  '2ea3f0bf428353e11661c86ed3840c76e90c7cd2e729ec0a9e8f4784dfe83deb',
  '2ff3d134637f04cd274da2ddcb83d059d0b4497d7d88e26ea1713d4efde8729e',
  '31fdbf9becc2a12df09c622017fcb8b9f83957544a205e612c12787a7a48eded',
  '36a07258f2ab441e2268789f94e9379b291ba08279fd8c9c67359f6d6f87e0a9',
  '3b1fbe9bb93492cd86db0276fa7ecae3565705df4862513f8a27b1d1a4af3c8a',
  '3d19702fd0d80347eedbdf94ef29b550130827fb2f55adaf48ac743795ade884',
  '445a6258fec3ac8cc805f9433b12e95057715e1dd9cc1eaaef422fa8a7f27633',
  '44bca05b27a226bac67c3577b763f47b3222d18d3b8088207c3ee9a8e0a8188b',
  '470c33f026d04123d3899c50d620ddddf182d882861d2147225d361e5f2cebfa',
  '4a8179dcaf72de3e501648fbf5818050145195aec1aef08eb5d36fc94ef65069',
  '518c254f6816926f9143244fe64fa5c15d4b56834c0fa9455ea4ce2b8424370f',
  '52c86b4adc1080f6d50ecb75c22a85c88289072d7e5658a86445f48605acdd49',
  '584389af04ba3caffd1eb2b701106be783045c5c3e4aacf858be37648a8db6cf',
  '65083c227959fb0e09dce647069f3af78fc4df5cf6e3d73af677edb31e695c21',
  '68734be2355ca894a22f4544f07ae5c0482dbedb282cd3df6e3f92e552c97d45',
  '69cc195c63c59c0d07ed8a9ff243fdb44d23401db1aacc31c3d25f03249b5565',
  '6b35eeb65bef5d1d037893b373fa4f8cba28a141fe18ff1717735e247a012f54',
  '6cae43582506a9f1594f16c1c59841708fe266f5efda0a31d3c23cfd2c5cf362',
  '6f28230a9d543c70a3d258b16d3073f71a2fe08d5357e91cbcaa3bada2be0d45',
  '710c46086cc2ad58be1da0174d322ea17836296a2b7d423b0194d6685bcf96f7',
  '7123da572ec6ec9b9195fc37afe1dfbcae02664bf0e853c87487e2ff0e7055ef',
  '719b33ac6ccf38035dffcd752ca4e90d1f3e0631dce5ee119926e0af1a1e8bfb',
  '7257eaa9af2a7fb4e120ea7a856ec362e2454cb76551fae63b0122bcb24a8662',
  '746fdb34a9e1207d65a41732026018835532cbcf85a702e1850fa1a6aa3f52a6',
  '75086a40a90dd1ebc1a65ebc0629ef551d1b064d6eb1f8fb5d51681e30ffed2f',
  '78a7eb1e7b6bc1443e077c12356131d5da0f2ecd0078a2963edb823a90ef7646',
  '7d7afd62d5677e8e83176c72b5a2a7c880be31e2a9e9e32fc7fecf452e574083',
  '7ed44b780defb524422471955d68b9297776b06c007faf40aa1fac0f971873c2',
  '7f0ba695b773145f2b8440e27214d21da0b26334d1725087eb0212734c5e5c41',
  '7fa1c23c8dc9ffb2f61401dcfa9149f55556b0af56633f17588ed4bb4e4c508b',
  '7fbfab1c1514b0921ec6b3de22c3a30d9128973a85c0d9015672750451f6d64a',
  '88456902ad090eeb1c2959de8ebc40b776875c5219521256298f54d08d9bcfb4',
  '89ea52a216d3c1b66ce9bf2850fdad84a034dc5c13cdea0852f9ad3a5ba95e61',
  '8c6e58de311a0b760e14956bf2d72291d86672da59bb862e254a267bfb564d44',
  '8d3402a39016499269fa43c2e04f8ca4124ab52aa70a76d95788ea369ab82878',
  '8ee51896336bfad61d208eb87778d593320555bd1618a531581a477d2b319b0a',
  '922dc6cf9fae8de2bc28ac34cb4e0ba4776ddd4a95ffd540f671e1d0b523db41',
  '9524f25b14f8f4dd522a169a6dd39ec914ab7799ca55890e165c4dcf0ddef904',
  '95a9680ebace6f55d5b8fed529a4d0209950c01b2534437fe9cdb04206b2c1a9',
  '95ea6d38aed13d311c1f946313812bd1a74098f727e676b78dcb683442df764a',
  '96009a85649011acd47016fd33696f3b7297bb86cd05941dd54cc2f8c4256f1d',
  '96599f03aa1daa87d24b38bd871238b11224996dc4b981a7e85e6e4c7d9f42be',
  '96d09f0df1790ad0b46cf054769005c553c5987dd6a0e38df3c41b8c9a174cf5',
  'a2bb79460e6627fc5d8531c7a84dd34fa66370203604c3a30f89cd1ea84d2325',
  'a3b9bd7c5ebd9f1bd0310cc3b3379adaf3262b402cd381c510e0393b61327715',
  'aece6b490ee55c9467cc2ce9338b92b8d9901f5d3958badf0167e7663ce1aa97',
  'af70ac2335f786f9323f75bbd2bcbddf5e2de8c8b72a7dbdcc9225ab137f3f1d',
  'affca8df3f6ab7bc96456a6f679ba11d2aa54ae42cc2ea63e5e1a212883ee7e4',
  'b098397bd24b55f62106514b037f4ecffb10db120b0bae961a8538b23fdfdd65',
  'b6368f677b3f9f275f8e6377432d89c1ee06424359c34aac9207afb9fadaebf3',
  'b73d37f5b91b213e177244317944921c5c5e5e7b8a283e45a1c3d2d01814a6d1',
  'b77e3786dd300b586c16bb46b5b9fadab32b57991d8068ecbc5f835d66c4b459',
  'b8e5182e81db0b9c8a210e615822cce7d59f0b11eef53356637883b50b32b9c9',
  'b8e6f8cafc5dfcbe5322bf7eb59b4a59784b7d94f6b205d764488b3b78184960',
  'b961d2b4cd75acfc173473ff7a869a9743071b27889c8ed68a6fb98276f253b1',
  'bbcfdd7f661c3a351fb69043fcbbfadefc2a6363501cfea1ce409bdc6d1a24df',
  'c10447f94994b811200701467c0efaded20369e7ff64e9bbdf2561b8afb3be1e',
  'c895b7cb90b388193ffce4c8d3b046cf0a9fd1e3a6f6a230adc0a01b9d7e81b7',
  'cb8e897b3c3177402e8e5b02092fcfbd19653ef5bd9e3880037c575f2a314f43',
  'd181358ed08adf043a9a4fe8f39c780afb17a832c3ba5ac5f82def2a7a4c73d5',
  'd39a3d8d43e6d1cabe848529ef20fe1496fb03876c2d62a62a9316d8e30d2830',
  'd97a75e5562e28a77496ddb05cd330edc5cb3288c5bc97918c25f62c22be740a',
  'da3eb201a199c18e3198509afa5b0473841de3bc764d24ceee634b6e7b489203',
  'dc36fd5c6c575afc15a9c054c70eacdc83313213669c2b6430c69dc26351ab2b',
  'e661f7795e6c750cdfa0d9beb1352fb5c4c469f217f71a887c91a54c09ceff5d',
  'e69d471f80133f4acf5e5ca0ccbace9bcbd8d4753ebf7f6e4c42ee90e71baed2',
  'e9688061c961dca3ea84c881147f0a9a908d8a148916f13df0a9bd24472e7655',
  'e993f10f9eef4be847fe0fca2d0514822f5c304be0c943d1351ad292f7ce1dba',
  'eab9cb2f0f04c7ed77868a9d10f9c65a33e1c1fff2fe77ecbf89c6550b86eca0',
  'eec3009434cc0e61c96440959c00636ac68b0b7d1dd60f856f9b6b390972f2d3',
  'f23e81f12e91ad6410b55ba5b90a96a425fa942af57c2ae90460e1bf668e5649',
  'f2cae6bedc00a6a53fd319d6c51dde5b74fe4c42a3e0841abff56376fcc0d3b9',
  'f2ede9c252a72210bbd10da7896275bef0e29b271ce6f85aabb0eefef00a661e',
  'f4001ad4a1a62049117dd078372599d35b0cec15ce2f2e61ed5a81a370bedb6b',
  'fa1f11c8701c357e5aecf77fe937a9c9c6c94e3b0de82a80f5eb426d8e6869d6',
]);
const PROOF_SCHEMA = 'ai.toolsenabled/fleet-v5-review-proof/v1';
const PROOF_MEMORY_MAX = 512;
const provenReviews = new Map();
let analysisCode = null;
// The analysis code is every module beside this one, with the Node version.
function analysisCodeDigest() {
  if (analysisCode) return analysisCode;
  const fs = require('node:fs'), path = require('node:path');
  const digest = crypto.createHash('sha256').update(process.version);
  for (const name of fs.readdirSync(__dirname).filter(name => name.endsWith('.js')).sort())
    digest.update(`\0${name}\0`).update(fs.readFileSync(path.join(__dirname, name)));
  return (analysisCode = digest.digest('hex'));
}
function reviewBody(value) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== '__fleetReviewSourceV1' && key !== 'gkat' && key !== 'fixes'));
}
function compatibleRetainedReview(storedBefore, canonicalBefore) {
  if (!storedBefore || typeof storedBefore !== 'object' || Array.isArray(storedBefore)) return false;
  const canonKeys = new Set(Object.keys(canonicalBefore));
  for (const key of Object.keys(storedBefore)) {
    if (!canonKeys.has(key)) return false;
  }
  for (const key of Object.keys(canonicalBefore)) {
    if (key === 'structure' || key === 'wording') {
      if (!Array.isArray(storedBefore[key]) || !Array.isArray(canonicalBefore[key])) return false;
      if (storedBefore[key].length > canonicalBefore[key].length) return false;
      const allowedRows = new Set(canonicalBefore[key].map(stable));
      const seenRows = new Set();
      for (const row of storedBefore[key]) {
        const serialized = stable(row);
        if (!allowedRows.has(serialized) || seenRows.has(serialized)) return false;
        seenRows.add(serialized);
      }
      continue;
    }
    if (!Object.hasOwn(storedBefore, key) || stable(storedBefore[key]) !== stable(canonicalBefore[key])) {
      return false;
    }
  }
  return true;
}
function reviewProofKey(idempotencyKey, source, inputDigest, beforeText) {
  return hash([idempotencyKey, stable(source), inputDigest, beforeText].join('\0'));
}
// The former key, hash([analysisCodeDigest(), idempotencyKey, stable(source), inputDigest, beforeText]).
function legacyReviewProofKeys(idempotencyKey, source, inputDigest, beforeText) {
  const inputs = [idempotencyKey, stable(source), inputDigest, beforeText].join('\0');
  return build => hash(`${build}\0${inputs}`);
}
function rememberProof(key, proof) {
  provenReviews.delete(key);
  provenReviews.set(key, proof);
  if (provenReviews.size > PROOF_MEMORY_MAX) provenReviews.delete(provenReviews.keys().next().value);
}
// The canonical review hashes the original submitted contract, not the latest
// amended one. Keep that preimage privately and bind its native normalization
// to the immutable submission identity before encoding the derived review and
// original semantic-input digests. Generic/free-text digests remain scanned.
const ISSUE_FRAGMENT_STORAGE_KEY = '__fleetMatchedFragmentV1';
function mapStructureIssueFragmentStorage(structure, direction, invalid) {
  if (!Array.isArray(structure)) return structure;
  return structure.map(finding => {
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)
        || finding.code !== 'check-os-mismatch' || !Array.isArray(finding.issues)) return finding;
    return {
      ...finding,
      issues: finding.issues.map(issue => {
        if (!issue || typeof issue !== 'object' || Array.isArray(issue)) return issue;
        if (direction === 'encode') {
          if (Object.hasOwn(issue, ISSUE_FRAGMENT_STORAGE_KEY)) invalid();
          if (!Object.hasOwn(issue, 'token')) return issue;
          const { token, ...rest } = issue;
          if (typeof token !== 'string') invalid();
          return { ...rest, [ISSUE_FRAGMENT_STORAGE_KEY]: token };
        }
        if (!Object.hasOwn(issue, ISSUE_FRAGMENT_STORAGE_KEY)) return issue;
        if (Object.hasOwn(issue, 'token')) invalid();
        const { [ISSUE_FRAGMENT_STORAGE_KEY]: fragment, ...rest } = issue;
        if (typeof fragment !== 'string') invalid();
        return { ...rest, token: fragment };
      }),
    };
  });
}
function mapReviewStorage(record, direction, proofs = null) {
  const before = record?.review?.before;
  const embedded = before?.__fleetReviewSourceV1;
  if(record?.reviewSource && embedded) error('FLEET_V5_REVIEW_SOURCE_UNKNOWN','Native review source is ambiguous.');
  const source = record?.reviewSource || embedded;
  const encoded = before?.contractDigest && typeof before.contractDigest === 'object';
  const inputEncoded = record?.inputDigest && typeof record.inputDigest === 'object';
  if (!source) {
    if (encoded || inputEncoded) error('FLEET_V5_REVIEW_SOURCE_UNKNOWN', 'An encoded native review has no retained original source.');
    return record; // Legacy string-form reviews remain readable, without guessing.
  }
  const invalid = () => error('FLEET_V5_REVIEW_SOURCE_UNKNOWN', 'The original native review source or its submission binding is not proven.');
  if (record.schema !== 'ai.toolsenabled/fleet-v5-contract/v1' || typeof record.idempotencyKey !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(record.idempotencyKey)
      || record.contractId !== `fc_${hash(record.idempotencyKey).slice(0,32)}`
      || source.version !== 1 || Object.keys(source).sort().join(',') !== 'contract,version'
      || !source.contract || typeof source.contract !== 'object' || Array.isArray(source.contract)
      || before?.schema !== contractReview.REVIEW_SCHEMA) invalid();
  let inputDigest = record.inputDigest;
  if (inputEncoded) {
    const words = inputDigest.__fleetInputDigestV1;
    if (direction !== 'decode' || Object.keys(inputDigest).length !== 1 || !Array.isArray(words) || words.length !== 4
        || words.some(word => typeof word !== 'string' || !/^[0-9a-f]{16}$/.test(word))) invalid();
    inputDigest = words.join('');
  }
  if(typeof inputDigest!=='string') invalid();
  let digest=before.contractDigest;
  if(encoded){
    const words=digest.__fleetReviewDigestV1;
    if(direction!=='decode' || Object.keys(digest).length!==1 || !Array.isArray(words) || words.length!==4
        || words.some(word=>typeof word!=='string'||!/^[0-9a-f]{16}$/.test(word))) invalid();
    digest=words.join('');
  }
  if(typeof digest!=='string' || !/^[0-9a-f]{64}$/.test(digest)) invalid();
  // `gkat` is a review section, not part of the retained review.before
  // plaintext. The part digest stays the pre-section body; a read attaches
  // the section again from the same deterministic review.
  const logicalBefore = direction === 'decode' && Array.isArray(before.structure)
    ? { ...before, structure: mapStructureIssueFragmentStorage(before.structure, 'decode', invalid) }
    : before;
  const beforeText=stable(reviewBody({...logicalBefore,contractDigest:digest}));
  const proofKey=reviewProofKey(record.idempotencyKey,source,inputDigest,beforeText);
  let proof=provenReviews.get(proofKey) || proofs?.read(record,proofKey) || null;
  if(!proof && proofs?.readLegacy){
    const legacy=proofs.readLegacy(record,legacyReviewProofKeys(record.idempotencyKey,source,inputDigest,beforeText));
    if(legacy){ proof=legacy.proof; proofs.write(record,proofKey,proof,legacy.build); }
  }
  if(!proof){
    let canonical;
    try {
      const input = source.contract;
      const allowed = new Set(['objective','scope','rules','inputs','outputs','checks','definitionOfDone','requirements',
        'computerId','workforce','role','roles','coordination','provider','model','modelPolicy','taint','productEffort','userEffort','vendorEffort',
        'resourceLimits','constraints','policy','expectedControlRevision','expectations','variance','determinacy','compose','ownerDecisionClasses',
        ...(input.compose !== undefined ? ['catalog','reviews'] : [])]);
      if (Object.keys(input).some(key=>!allowed.has(key)) || typeof input.objective !== 'string' || !input.objective.trim()) invalid();
      validateReviewFields(input);
      const scope=normalizeScope(input.scope),work=composedWork(input,compiledComposition(input));
      const normalized=ownerDecisions.applyOwnerDecisionClasses({...structuredClone(input),scope:structuredClone(input.scope),rules:validateRules(input.rules),
        requirements:normalizedRequirements(work.contract,scope.folder),resourceLimits:normalizedResourceLimits(input.resourceLimits||{})});
      const {expectedControlRevision:_precondition,...content}=normalized;
      if(contractDigest(content)!==inputDigest) invalid();
      canonical=contractReview.reviewContract(input);
    } catch { invalid(); }
    const storedBody = reviewBody({ ...logicalBefore, contractDigest: digest });
    const canonicalBody = reviewBody(canonical);
    const allowRetainedCompat = direction === 'decode' || (Number.isInteger(record.revision) && record.revision > 1);
    if (digest !== canonical.contractDigest
        || (beforeText !== stable(canonicalBody) && !(allowRetainedCompat && compatibleRetainedReview(storedBody, canonicalBody)))) invalid();
    proof=canonical.gkat===undefined?{}:{gkat:canonical.gkat};
    proofs?.write(record,proofKey,proof);
  }
  rememberProof(proofKey,proof);
  const {reviewSource:_rootSource,...body}=record;
  const {__fleetReviewSourceV1:_embeddedSource,gkat:_storedGkat,...publicBefore}=logicalBefore;
  const mappedStructure = direction === 'encode' && Array.isArray(publicBefore.structure)
    ? mapStructureIssueFragmentStorage(publicBefore.structure, 'encode', invalid)
    : publicBefore.structure;
  return {...body,inputDigest:direction==='encode'?{__fleetInputDigestV1:inputDigest.match(/.{16}/g)}:inputDigest,...(direction==='decode'?{reviewSource:source}:{}),review:{...record.review,before:{...publicBefore,
    ...(mappedStructure !== undefined ? { structure: mappedStructure } : {}),
    ...(direction==='decode' && proof.gkat !== undefined ? { gkat: structuredClone(proof.gkat) } : {}),
    ...(direction==='encode'?{__fleetReviewSourceV1:source}:{}),contractDigest:direction==='encode'
      ? {__fleetReviewDigestV1:digest.match(/.{16}/g)} : digest}}};
}
// Alpha.12 measures the retained contract body with JSON.stringify against one
// memory value. The review is part of the record and of the part store; it is
// not part of that body measurement. Callers read record.review.
function presentRecord(record) {
  delete record.reviewSource;
  if (record.inspectError) delete record.resumeReadiness;
  delete record.capacityRequest;
  observeRecord(record);
  if (record?.review && typeof record.review === 'object' && !Array.isArray(record.review)) {
    Object.defineProperty(record.review, 'toJSON', { configurable: true, enumerable: false, value: () => undefined });
  }
  return record;
}
function reviewForStorage(record) {
  if (record?.review && typeof record.review.toJSON === 'function') record.review = { ...record.review };
  return record;
}
function mergeById(...lists) {
  const rows = new Map();
  for (const list of lists) for (const row of list || []) {
    const previous = rows.get(row.id);
    if (previous && stable(previous) !== stable(row))
      error('FLEET_V5_REQUIREMENT_ID_CONFLICT', `Requirement ID ${row.id} already exists with different content; use a new ID so prior scope and checks remain retained.`);
    rows.set(row.id, row);
  }
  return [...rows.values()];
}
// Every revision's check identity is immutable for the life of a retained
// contract, even after a check is no longer active. The initial normalized
// contract includes submitted and compiled-composition checks; amendment
// patches retain each later declaration. Rebuild this index from the record
// on every mutation so it also works after a service/store restart.
function historicalChecks(record) {
  const definitions = new Map(), ambiguous = new Set();
  const add = (checks, source) => {
    if (checks === undefined) return;
    if (!Array.isArray(checks)) error('FLEET_V5_CHECK_HISTORY_UNKNOWN', `Retained check history is malformed at ${source}.`);
    let normalized;
    try { normalized = taskResults.requirements({ checks: withoutCovers(checks) }).checks || []; }
    catch { error('FLEET_V5_CHECK_HISTORY_UNKNOWN', `Retained check history is invalid at ${source}.`); }
    for (const check of normalized) {
      if (!check || typeof check.id !== 'string' || !check.id)
        error('FLEET_V5_CHECK_HISTORY_UNKNOWN', `Retained check history has no stable ID at ${source}.`);
      const previous = definitions.get(check.id);
      if (previous && stable(previous) !== stable(check)) ambiguous.add(check.id);
      else if (!previous) definitions.set(check.id, check);
    }
  };
  let complete = true;
  const storedHistory = record?.checkIdentityHistory;
  if (storedHistory !== undefined) {
    if (!storedHistory || typeof storedHistory !== 'object' || Array.isArray(storedHistory)
        || storedHistory.version !== 1 || typeof storedHistory.complete !== 'boolean'
        || !Array.isArray(storedHistory.definitions) || typeof storedHistory.digest !== 'string')
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Retained immutable check identity history is malformed.');
    let storedDefinitions;
    try { storedDefinitions = taskResults.requirements({ checks: withoutCovers(storedHistory.definitions) }).checks || []; }
    catch { error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Retained immutable check definitions are corrupt.'); }
    if (hash(stable(storedDefinitions)) !== storedHistory.digest)
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Retained immutable check identity history failed its digest check.');
    add(storedDefinitions, 'checkIdentityHistory.definitions');
    complete = storedHistory.complete;
  } else {
    // Before the immutable index existed, the original submitted checks may
    // have been overwritten by an amendment. A contract with amendments
    // therefore cannot prove that an unseen ID has never had another meaning.
    complete = (record?.amendments || []).length === 0;
  }
  const addContract = (contract, source) => {
    if (contract === undefined || contract === null) return;
    if (typeof contract !== 'object' || Array.isArray(contract))
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', `Retained contract check history is malformed at ${source}.`);
    add(contract.checks, `${source}.checks`);
    add(contract.requirements?.checks, `${source}.requirements.checks`);
    add(originalTaskChecks(contract), `${source}.taskCompletion.checks`);
  };
  addContract(record?.contract, 'contract');
  if (record?.amendments !== undefined && !Array.isArray(record.amendments))
    error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Retained amendment check history is malformed.');
  for (const [index, amendment] of (record?.amendments || []).entries()) {
    if (!amendment || typeof amendment !== 'object' || Array.isArray(amendment))
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', `Retained amendment ${index + 1} is malformed.`);
    add(amendment.patch?.checks, `amendments[${index}].patch.checks`);
    add(amendment.patch?.requirements?.checks, `amendments[${index}].patch.requirements.checks`);
    addContract(amendment.nextContract, `amendments[${index}].nextContract`);
  }
  const pendingAmendment = record?.operation?.amendment;
  if (pendingAmendment) {
    add(pendingAmendment.patch?.checks, 'operation.amendment.patch.checks');
    add(pendingAmendment.patch?.requirements?.checks, 'operation.amendment.patch.requirements.checks');
    addContract(pendingAmendment.nextContract, 'operation.amendment.nextContract');
  }
  if (ambiguous.size) error('FLEET_V5_CHECK_HISTORY_AMBIGUOUS', `Retained definitions conflict for check ID(s): ${[...ambiguous].sort().join(', ')}.`);
  return { definitions, complete };
}
function checkIdentityHistory(definitions, complete = true) {
  const rows = [...definitions.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { version: 1, complete, definitions: rows, digest: hash(stable(rows)) };
}
function normalizedRequirements(contract, workspaceRoot = null) {
  const base = taskResults.requirements(contract.requirements || {});
  const suppliedRaw = { scope: typeof contract.scope === 'string' ? contract.scope : contract.scope?.prompt };
  if (workspaceRoot) suppliedRaw.workspaceRoot = workspaceRoot;
  for (const field of ['inputs', 'outputs', 'checks']) if (contract[field] !== undefined) suppliedRaw[field] = contract[field];
  if (Array.isArray(suppliedRaw.checks)) suppliedRaw.checks = withoutCovers(suppliedRaw.checks);
  const supplied = taskResults.requirements(suppliedRaw);
  const criterion = typeof contract.definitionOfDone === 'string' && contract.definitionOfDone.trim()
    ? `\nDefinition of done: ${contract.definitionOfDone.trim()}` : '';
  const declaredScope = typeof base.scope === 'string' && base.scope !== supplied.scope
    ? `${supplied.scope}\nAdditional authorized requirements scope: ${base.scope}${criterion}` : `${supplied.scope}${criterion}`;
  return taskResults.requirements({ scope: declaredScope,
    inputs: mergeById(base.inputs, supplied.inputs),
    outputs: mergeById(base.outputs, supplied.outputs),
    checks: mergeById(base.checks, supplied.checks) });
}

// checks[].covers names the expectations a check proves. It is review data:
// Fleet's native check record and what Fleet runs stay exactly as before.
function withoutCovers(checks) {
  return checks.map(check => {
    if (!check || typeof check !== 'object' || Array.isArray(check) || !('covers' in check)) return check;
    const { covers: _covers, ...rest } = check;
    return rest;
  });
}
function validateReviewFields(contract) {
  for (const [field, required] of [['expectations', ['id', 'text']], ['variance', ['id', 'choice']]]) {
    if (contract[field] === undefined) continue;
    if (!Array.isArray(contract[field]) || contract[field].some(item => !item || typeof item !== 'object' || Array.isArray(item)
        || required.some(key => typeof item[key] !== 'string' || !item[key].trim())))
      error('FLEET_V5_CONTRACT_INVALID', `${field} must be a list of objects with nonempty ${required.join(' and ')}.`);
    const ids = contract[field].map(item => item.id);
    if (new Set(ids).size !== ids.length) error('FLEET_V5_CONTRACT_INVALID', `${field} repeats an id.`);
  }
  for (const check of Array.isArray(contract.checks) ? contract.checks : [])
    if (check && typeof check === 'object' && check.covers !== undefined
        && (!Array.isArray(check.covers) || check.covers.some(id => typeof id !== 'string' || !id)))
      error('FLEET_V5_CONTRACT_INVALID', 'checks[].covers must be a list of expectation IDs.');
  // determinacy is review data too: only its shape is checked here. Each
  // mutant is judged when it runs, and a bad one is reported there as invalid.
  const determinacy = contract.determinacy;
  if (determinacy !== undefined && (!determinacy || typeof determinacy !== 'object' || Array.isArray(determinacy)
      || Object.keys(determinacy).some(key => key !== 'mutants')
      || !(determinacy.mutants === 'worker' || (Array.isArray(determinacy.mutants)
        && determinacy.mutants.every(item => item && typeof item === 'object' && !Array.isArray(item))))))
    error('FLEET_V5_CONTRACT_INVALID', 'determinacy must be {mutants: "worker"} or {mutants: [{id, omits, why, files}]}.');
}
// A composed contract is compiled before anything else. An invalid
// composition, malformed snippet reviews, or a compiled check or rule id that
// collides with the lead's own is refused before any Fleet request.
function compiledComposition(contract) {
  if (contract.compose === undefined) return null;
  const refuse = message => error('FLEET_V5_COMPOSITION_INVALID', message);
  if (contract.reviews !== undefined && (!Array.isArray(contract.reviews) || contract.reviews.some(row => !row || typeof row !== 'object'
      || Array.isArray(row) || typeof row.bundleId !== 'string' || typeof row.sha256 !== 'string')))
    refuse('reviews must be a list of {bundleId, sha256, reviewer, at, decision?} snippet review records.');
  const compiled = catalogLib.compileContract({ catalog: contract.catalog, compose: contract.compose });
  if (compiled.status !== 'compiled')
    refuse(`The composition does not compile: ${compiled.problems.map(item => `${item.code}: ${item.message}`).join(' ')}`);
  const leadChecks = new Set([...(Array.isArray(contract.checks) ? contract.checks : []),
    ...(Array.isArray(contract.requirements?.checks) ? contract.requirements.checks : [])].map(check => check?.id));
  const checkClash = [...compiled.checks, ...compiled.tasks.flatMap(task => task.checks)].filter(check => leadChecks.has(check.id)).map(check => check.id);
  const ruleClash = Object.keys(compiled.rules).filter(id => contract.rules && typeof contract.rules === 'object' && Object.hasOwn(contract.rules, id));
  if (checkClash.length || ruleClash.length)
    refuse(`Compiled snippet ids collide with the contract's own: ${[...checkClash.map(id => `check ${id}`), ...ruleClash.map(id => `rule ${id}`)].join(', ')}. Rename the contract's check or rule.`);
  return compiled;
}
// What Fleet receives for a composed contract: the objective, a blank line and
// the compiled text; the lead's checks, rules and variance merged with the
// compiled ones.
function composedWork(contract, compiled) {
  if (!compiled) return { contract, rules: contract.rules };
  const variance = [...(Array.isArray(contract.variance) ? contract.variance : []),
    ...compiled.variance.map(item => ({ id: item.id, choice: item.choice.replace(/\.\s*$/, ''), allowed: item.allowed.join(', ') }))];
  const checks = [...(Array.isArray(contract.checks) ? contract.checks : []), ...compiled.checks];
  const rules = { ...(contract.rules || {}), ...compiled.rules };
  return { contract: { ...contract, objective: `${contract.objective}\n\n${compiled.text}`, ...(checks.length ? { checks } : {}),
    ...(variance.length ? { variance } : {}) }, rules: Object.keys(rules).length || contract.rules ? rules : undefined };
}
// A job written as task snippets is one native work item per task, in node
// order, so Fleet tracks and verifies each task on its own. Every item keeps
// the contract's scope and inputs and carries its task's completion checks;
// the contract's own checks and outputs go on the last item.
function taskWorkItems(contract, compiled, before, requirements, roleLookup) {
  let texts;
  try { texts = contractReview.taskWorkTexts(contract, before, compiled); }
  catch { texts = compiled.tasks.map(task => task.text); }
  const permissions = require('./fleet-v6-task-permissions');
  const context = permissions.contractContext(contract, roleLookup);
  return compiled.tasks.map((task, index) => {
    const item = { text: texts[index], requirements: taskWorkRequirements(compiled, requirements, index) };
    if (task.permissions) item.permissions = permissions.resolveTaskPermissions(task.permissions, context);
    return item;
  });
}
function taskWorkRequirements(compiled, requirements, index) {
  const { checks: contractChecks, outputs, ...shared } = requirements;
  const last = index === compiled.tasks.length - 1;
  const checks = [...withoutCovers(compiled.tasks[index].checks), ...(last ? contractChecks || [] : [])];
  return taskResults.requirements({ ...shared, ...(last && outputs ? { outputs } : {}), ...(checks.length ? { checks } : {}) });
}
// Pure native compiler/normalizer join for observation identity. Original
// catalogs/reviews stay retained; only validated compiled semantics compare.
function selectionWorkIdentity(source) {
  if (!source || typeof source.objective !== 'string') return null;
  const scope = normalizeScope(source.scope), compiled = compiledComposition(source);
  if (compiled && compiled.tasks.length !== 1) return null;
  const work = composedWork(source, compiled), requirements = normalizedRequirements(work.contract, scope.folder);
  const normalized = { ...structuredClone(source), rules: validateRules(source.rules), requirements,
    resourceLimits: normalizedResourceLimits(source.resourceLimits || {}) };
  const semantic = structuredClone(normalized);
  let nativeComposition = null;
  if (compiled) {
    for (const key of ['catalog','reviews','compose']) delete semantic[key];
    semantic.rules = work.rules || {};
    semantic.requirements = taskWorkRequirements(compiled, requirements, 0);
    semantic.compiledWork = { text: compiled.text, nodes: compiled.nodes.map(({ source: _auditSource, ...node }) => node),
      tasks: compiled.tasks, checks: compiled.checks, rules: compiled.rules, variance: compiled.variance,
      bundles: compiled.bundles.map(({ id, version }) => ({ id, version })),
      reviewStates: contractReview.reviewContract(source).snippets.map(({ id, review }) => ({ id, review })) };
    nativeComposition = { promptSha256: compiled.promptSha256, compositionSha256: compiled.compositionSha256,
      checklist: compiled.checklist, bundles: compiled.bundles, tasks: compiled.tasks.map((task, index) => ({
        requirementId: task.requirementId, bundleId: task.bundleId, item: index + 1, checks: task.checks.map(check => check.id) })) };
  }
  return { normalized, semantic, nativeRequirements: compiled ? taskWorkRequirements(compiled, requirements, 0) : requirements,
    nativeComposition };
}
// resolves names open points (op-N), the units they are on (objective:2,
// done:1, ...) or, for a composed contract, requirement ids
// (root/part-N/...#bundle-id) of its composition.
function validateResolves(resolves, record) {
  if (resolves === undefined) return [];
  const composed = Boolean(record.composition);
  if (!Array.isArray(resolves) || resolves.some(id => typeof id !== 'string' || !id))
    error('FLEET_V5_RESOLVES_INVALID', composed ? 'resolves must be a list of open point IDs such as op-1, or requirement IDs of the composition.'
      : 'resolves must be a list of open point IDs such as op-1, or the units they are on.');
  const known = new Set([...(record.review?.before?.openPoints || []).flatMap(point => [point.id, point.unitId]),
    ...(record.composition?.checklist || []).filter(row => row.path !== 'root').map(row => row.requirementId)]);
  const unknown = resolves.filter(id => !known.has(id));
  if (unknown.length) error('FLEET_V5_RESOLVES_INVALID', composed ? `resolves names open points or requirement ids this contract does not have: ${unknown.join(', ')}.`
    : `resolves names open points this contract's review does not have: ${unknown.join(', ')}.`);
  return [...new Set(resolves)];
}
function reviewEvents(record) { return Array.isArray(record.review?.events) ? record.review.events : []; }
function withEvent(record, event, same) {
  if (!record.review) return record;
  if (reviewEvents(record).some(same)) return record;
  return { ...record, review: { ...record.review, events: [...reviewEvents(record), event] } };
}
function answerEvent(operation, at) {
  return { type: 'answer', askId: operation.askId, answerDigest: operation.answerDigest, taskRevision: operation.taskRevision,
    resolves: [...(operation.resolves || [])], at };
}
function amendmentEvent(amendment) {
  return { type: 'amendment', revision: amendment.revision, marker: amendment.marker, ruleKeys: Object.keys(amendment.patch?.rules || {}),
    fields: Object.keys(amendment.patch || {}), resolves: [...(amendment.resolves || [])], at: amendment.at };
}
// An answer that resolves an open point also links the ask it answers.
function recordAnswer(record, operation, at) {
  let next = withEvent(record, answerEvent(operation, at),
    event => event.type === 'answer' && event.askId === operation.askId && event.answerDigest === operation.answerDigest);
  if (!next.review || !(operation.resolves || []).length) return next;
  const events = reviewEvents(next);
  const hasAsk = events.some(event => event.type === 'ask' && event.askId === operation.askId);
  const linked = hasAsk ? events.map(event => event.type === 'ask' && event.askId === operation.askId
    ? { ...event, resolves: [...new Set([...(event.resolves || []), ...operation.resolves])] } : event)
    : [...events, { type: 'ask', askId: operation.askId, taskRevision: operation.taskRevision, resolves: [...operation.resolves], at }];
  return { ...next, review: { ...next.review, events: linked } };
}

function normalizedRequirementPatch(patch, fallbackScope) {
  const nested = taskResults.requirements(patch.requirements || {});
  const topRaw = { scope: fallbackScope };
  for (const field of ['inputs', 'outputs', 'checks']) if (patch[field] !== undefined) topRaw[field] = patch[field];
  if (Array.isArray(topRaw.checks)) topRaw.checks = withoutCovers(topRaw.checks);
  const top = taskResults.requirements(topRaw);
  const nestedScope = nested.scope;
  return taskResults.requirements({
    ...(nestedScope ? { scope: nestedScope } : top.scope ? { scope: top.scope } : {}),
    inputs: mergeById(nested.inputs, top.inputs),
    outputs: mergeById(nested.outputs, top.outputs),
    checks: mergeById(nested.checks, top.checks)
  });
}

function normalizeScope(scope) {
  if (typeof scope === 'string' && scope.trim()) return { prompt: scope.trim(), folder: null };
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)
      || scope.mode !== 'folder' || !['read-write', 'read-only'].includes(scope.access)
      || typeof scope.folder !== 'string' || !scope.folder.trim()
      || typeof scope.prompt !== 'string' || !scope.prompt.trim())
    error('FLEET_V5_SCOPE_INVALID', 'scope must be descriptive text or the native {mode:"folder",access:"read-write"|"read-only",folder,prompt} shape.');
  return { prompt: scope.prompt.trim(), folder: scope.folder };
}
function normalizedResourceLimits(value = {}) {
  assertObject(value, 'resourceLimits');
  const unsupported = Object.keys(value).filter(key => key !== 'maxAgents');
  if (unsupported.length) error('FLEET_V5_RESOURCE_LIMIT_UNSUPPORTED', `Fleet V5 cannot enforce these resource limit dimensions before execution: ${unsupported.join(', ')}.`);
  if (value.maxAgents !== undefined && (!Number.isSafeInteger(value.maxAgents) || value.maxAgents < 1))
    error('FLEET_V5_RESOURCE_LIMIT_INVALID', 'resourceLimits.maxAgents must be a positive whole number.');
  return structuredClone(value);
}
function validateRules(rules) {
  if (rules === undefined) return {};
  assertObject(rules, 'rules');
  for (const [id, text] of Object.entries(rules))
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || typeof text !== 'string' || !text.trim())
      error('FLEET_V5_RULES_INVALID', 'Rules must map bounded lowercase rule IDs to nonempty text.');
  return structuredClone(rules);
}
function baselineId(resolved, policy = {}) {
  if (policy.baselineConfiguration !== undefined) {
    const matches = (resolved?.candidates || []).filter(candidate => stable(candidate.configuration) === stable(policy.baselineConfiguration));
    if (matches.length !== 1)
      error('FLEET_V5_BASELINE_CONFIGURATION_INVALID', 'policy.baselineConfiguration must match exactly one current whole configuration.');
    if (policy.baselineCandidateId !== undefined && policy.baselineCandidateId !== matches[0].id)
      error('FLEET_V5_BASELINE_CONFIGURATION_CONFLICT', 'The configured baseline ID and whole configuration identify different choices.');
    return matches[0].id;
  }
  if (typeof policy.baselineCandidateId === 'string') return policy.baselineCandidateId;
  if (typeof resolved?.baselineCandidateId === 'string') return resolved.baselineCandidateId;
  if (typeof resolved?.baseline?.candidateId === 'string') return resolved.baseline.candidateId;
  const marked = (resolved?.candidates || []).filter(candidate => candidate.baseline === true || candidate.supply?.configuredBaseline === true);
  if (marked.length === 1) return marked[0].id;
  return marked.length === 0 && resolved?.candidates?.length === 1 ? resolved.candidates[0].id : null;
}
function currentControlRevision(result, expectedControlRevision, action) {
  if (!Number.isSafeInteger(result?.revision) || result.revision < 0)
    error('FLEET_V5_CONTROL_REVISION_UNKNOWN', `Fleet did not provide the current control revision for ${action}.`);
  if (expectedControlRevision !== undefined && result.revision !== expectedControlRevision)
    error('FLEET_V5_STALE_CONTROL_REVISION', `Fleet control changed before ${action}; no operation was started.`);
  return result.revision;
}
function workforceMemberView(record, workers) {
  if (!record.selection?.workforce) return { status: 'not-configured', members: [] };
  const rows = Array.isArray(workers) ? workers : Array.isArray(workers?.items) ? workers.items : null;
  const page = Array.isArray(workers) ? null : workers?.page;
  const pageComplete = !page || Number.isSafeInteger(page.offset) && page.offset === 0
    && Number.isSafeInteger(page.total) && Number.isSafeInteger(page.returned) && page.returned === page.total;
  if (!rows || !pageComplete) return { status: 'unknown', members: [], memberCount: null };
  const members = rows.filter(row => row?.workforceMembership?.contractId === record.contractId
    && typeof row.nodeId === 'string');
  if (!members.some(row => row.nodeId === record.execution?.nodeId))
    return { status: 'unknown', members: [], memberCount: null };
  const allowedStates = new Set(['starting', 'running', 'paused', 'stopped', 'completed', 'held', 'failed', 'removed']);
  const safe = members.map(row => ({ nodeId: row.nodeId, parentNodeId: row.parentNodeId || null,
    state: allowedStates.has(row.state) ? row.state : 'unknown',
    turn: ['idle', 'running', 'waiting', 'stopped'].includes(row.turn) ? row.turn : 'unknown',
    role: typeof row.role === 'string' ? row.role : null,
    provider: typeof row.provider === 'string' ? row.provider : null
  })).sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  return { status: 'measured', memberCount: safe.length, maximumAgents: record.selection.workforce.maxAgents,
    minimumAgents: record.selection.minimumAgents ?? (record.selection.workforce.topology === 'solo' ? 1 : null), members: safe };
}
function cleanupLifecycleView(workers, nodeId) {
  const rows = Array.isArray(workers) ? workers : Array.isArray(workers?.items) ? workers.items : null;
  const page = Array.isArray(workers) ? null : workers?.page;
  const pageComplete = !page || Number.isSafeInteger(page.offset) && page.offset === 0
    && Number.isSafeInteger(page.total) && Number.isSafeInteger(page.returned) && page.returned === page.total;
  const node = pageComplete ? rows?.find(row => row?.nodeId === nodeId) : null;
  const state = typeof node?.state === 'string' ? node.state : null;
  const turn = typeof node?.turn === 'string' ? node.turn : null;
  const status = state === 'running' && turn === 'idle' ? 'retained-idle'
    : state === 'starting' || state === 'running' && ['running', 'waiting'].includes(turn) ? 'active' : 'unknown';
  return { status, source: 'Fleet worker snapshot', workerState: state, turn,
    remainingProcesses: null, remainingTokens: null };
}
// Lead-readable contract records carry no account identity (owner rule: TEHarness
// receives only models and availability). Fleet's native account-read and the
// private account service keep the identity; records keep provider, model,
// worker state and usage windows only.
const ACCOUNT_IDENTITY_KEYS = new Set(['account', 'accountLabel', 'accountHome', 'credentialHome', 'canonicalLoginHome',
  'configDir', 'keySource', 'authentication', 'workspaceId', 'email', 'creditAuthority', 'creditAuthoritySource', 'grantedAt',
  'home', 'custody', 'identity']);
function withoutAccountIdentity(value) {
  if (Array.isArray(value)) return value.map(withoutAccountIdentity);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) if (!ACCOUNT_IDENTITY_KEYS.has(key)) out[key] = withoutAccountIdentity(item);
  return out;
}
function accountUsageView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = {
    outcome: value.outcome === 'observed' ? 'observed' : 'unavailable',
    usageKnown: value.usageKnown === true,
  };
  const window = row => row && typeof row === 'object' && Number.isFinite(row.usedPercent)
    && row.usedPercent >= 0 && row.usedPercent <= 100
    ? { usedPercent: row.usedPercent, resetsAt: typeof row.resetsAt === 'string' && Number.isFinite(Date.parse(row.resetsAt)) ? row.resetsAt : null }
    : null;
  if (value.windows && typeof value.windows === 'object' && !Array.isArray(value.windows)) {
    result.windows = {};
    for (const [name, row] of Object.entries(value.windows))
      if (/^(five_hour|seven_day(?:_.*)?)$/.test(name) && name !== 'seven_day_breakdown') result.windows[name] = window(row);
  }
  if (value.fiveHour !== undefined) result.fiveHour = window(value.fiveHour);
  if (value.sevenDay !== undefined) result.sevenDay = window(value.sevenDay);
  if (typeof value.hasExtraUsageEnabled === 'boolean' || value.hasExtraUsageEnabled === null)
    result.hasExtraUsageEnabled = value.hasExtraUsageEnabled;
  if (value.extraUsage && typeof value.extraUsage === 'object') {
    const balance = item => typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : null;
    result.extraUsage = {
      isEnabled: typeof value.extraUsage.isEnabled === 'boolean' ? value.extraUsage.isEnabled : null,
      monthlyLimit: balance(value.extraUsage.monthlyLimit), usedCredits: balance(value.extraUsage.usedCredits),
    };
  }
  if (value.credits && typeof value.credits === 'object') {
    const balance = value.credits.balance;
    result.credits = {
      hasCredits: typeof value.credits.hasCredits === 'boolean' ? value.credits.hasCredits : null,
      unlimited: typeof value.credits.unlimited === 'boolean' ? value.credits.unlimited : null,
      balance: typeof balance === 'number' && Number.isFinite(balance) && balance >= 0 ? balance : null,
    };
  } else if (value.credits === null) result.credits = null;
  if (typeof value.providerAllowed === 'boolean' || value.providerAllowed === null) result.providerAllowed = value.providerAllowed;
  if (typeof value.providerLimitReached === 'boolean' || value.providerLimitReached === null)
    result.providerLimitReached = value.providerLimitReached;
  return result;
}
function safeResumeReceipt(resume) {
  const result = {};
  for (const key of ['resumed', 'replay']) if (typeof resume?.[key] === 'boolean') result[key] = resume[key];
  for (const key of ['code', 'reason']) if (typeof resume?.[key] === 'string') result[key] = resume[key];
  if (resume?.attempt && typeof resume.attempt === 'object') {
    const attempt = {};
    for (const key of ['state', 'taskRevision', 'at', 'finishedAt', 'code', 'reason'])
      if (resume.attempt[key] !== undefined) attempt[key] = resume.attempt[key];
    result.attempt = attempt;
  }
  return result;
}
function safeContractText(value, maximum = 12000) {
  const redactor = require('./agent-engine/stream-redactor').createEnvironmentRedactor(process.env);
  const redacted = redactor.write(String(value ?? '')) + redactor.end();
  return require('./audit').scrubText(redacted, maximum);
}
function nonemptyText(value) { return typeof value === 'string' && value.trim() ? value : null; }
function configurationEffort(configuration) { return nonemptyText(configuration?.vendorEffort); }
function configurationCeiling(configuration) {
  for (const value of [configuration?.maxAgents, configuration?.workforce?.maxAgents, configuration?.agentCount])
    if (Number.isSafeInteger(value) && value >= 1) return value;
  return null;
}
function configurationAllowsTeam(configuration) {
  if (configuration?.workforce?.topology === 'adaptive') return true;
  if (Number.isSafeInteger(configuration?.agentCount) && configuration.agentCount > 1) return true;
  return Number.isSafeInteger(configuration?.maxAgents) && configuration.maxAgents > 1 && configuration?.workforce?.topology !== 'solo';
}
function providerAccount(defaults, provider, rows) {
  let account = defaults.get(provider) || null;
  const named = new Set();
  for (const row of rows) {
    const value = nonemptyText(row?.supply?.account) || nonemptyText(row?.configuration?.account);
    if (value) named.add(value);
  }
  if (named.size > 1) return null;
  if (named.size === 1) {
    const only = [...named][0];
    return account === null || account === only ? only : null;
  }
  return account;
}
function summarizeProviders(candidates, defaults) {
  const groups = new Map();
  for (const candidate of candidates) {
    const configuration = candidate.configuration;
    const provider = nonemptyText(configuration?.provider);
    if (!provider) continue;
    let group = groups.get(provider);
    if (!group) {
      group = { provider, rows: [], models: new Map(), team: false, maxAgents: null };
      groups.set(provider, group);
    }
    group.rows.push(candidate);
    if (configurationAllowsTeam(configuration)) group.team = true;
    const ceiling = configurationCeiling(configuration);
    if (ceiling !== null) group.maxAgents = group.maxAgents === null ? ceiling : Math.max(group.maxAgents, ceiling);
    const model = nonemptyText(configuration.model) || '';
    let efforts = group.models.get(model);
    if (!efforts) { efforts = new Set(); group.models.set(model, efforts); }
    const effort = configurationEffort(configuration);
    if (effort) efforts.add(effort);
  }
  return [...groups.keys()].sort((left, right) => left.localeCompare(right)).map(provider => {
    const group = groups.get(provider);
    return {
      provider, account: providerAccount(defaults, provider, group.rows), team: group.team, maxAgents: group.maxAgents,
      models: [...group.models.keys()].sort((left, right) => left.localeCompare(right)).map(model => ({
        model: model || null, efforts: [...group.models.get(model)].sort((left, right) => left.localeCompare(right))
      }))
    };
  });
}

/**
 * Production adapter over Fleet's existing control plane.
 *
 * Exports: createFleetV5Contracts({store, control, capabilities, selector?, reviewer?, now?, determinacy?, contractEvents?, roleLookup?, capacity?, capacityRetryMs?})
 * -> {options, review, library, submit, inspect, determinacy, waiveDeterminacy, answer, amend, cancel, events, reconcileLeadAlerts, admitWaiting}.
 * A submit refused only for tree width stays waiting_capacity; admitWaiting
 * resubmits the retained request oldest first when capacity() reports a free
 * root slot. Only an explicit cancel ends the wait.
 *
 * Contract: {objective, scope, rules?, inputs?, definitionOfDone?, checks?,
 * productEffort?, userEffort?, provider?, model?, resourceLimits?, policy?,
 * expectations?, variance?, determinacy?, compose?, catalog?, reviews?,
 * ownerDecisionClasses?}. ownerDecisionClasses, when omitted, is exactly
 * payment/purchase, physical security key or MFA, publishing/public release,
 * and irreversible deletion of unverified unique data. An explicit list
 * replaces that default. compose is compiled
 * by fleet-v5-catalog.js: Fleet receives the objective, a blank line and the
 * compiled text, the merged checks and rules, and the record keeps
 * composition {promptSha256, compositionSha256, checklist, bundles}; catalog
 * and reviews accompany compose and are refused without it, as before.
 * Persisted schema `ai.toolsenabled/fleet-v5-contract/v1`:
 * {contractId,idempotencyKey,inputDigest,revision,status,contract,
 * selection,selectionReceipt,execution,reportedOutcome,checkedOutcome,
 * operation,review,createdAt,updatedAt}. `execution` references the existing Fleet
 * job. `review` holds {before, events, after?, determinacy?} from fleet-v5-review
 * and fleet-v5-determinacy; the omission-mutant run is
 * feedback only and never refuses or changes a submission beyond the assignment text.
 * A declared folder workspace also stores `determinacy`, the absence gate: each
 * completion command must fail on an empty copy and on an omitted workspace
 * for the current check, task and input digest, or the lead records a waiver
 * with a reason. Submit refuses a folder contract before any worker is prepared
 * when a completion command passes on an empty or omitted workspace, unless a
 * waiver for that check id and gate digest was recorded first. Amend refuses
 * the same way when the amendment introduces such a check. A string scope has
 * no workspace to empty and is unchanged. Until a command has passed or been
 * waived, checkedOutcome cannot become verified or accepted.
 * Status `unknown` is terminal for automatic replay and requires inspection.
 */
function createFleetV5Contracts({ store, control, capabilities, selector = selectConfiguration, listWorkers,
  generation = 5, authorizeWorkspace, reviewer = contractReview.reviewContract, roleLookup = null,
  contractEvents = null, now = () => new Date().toISOString(),
  askOpenThresholdMs = null, idleProgressThresholdMs = null,
  capacity = null, capacityRetryMs = 30000, warmReviewProofs = false,
  determinacy: determinacyOptions = {}, automaticModelSelection = false, automaticSelectionPolicy = null, requestFacts = null, admissionPreview = null,
  // This hub's own native identity ({ generation, stateRoot, actor, treeKey }), supplied by the application
  // (host-agent-mode.js). Without it no owner is carried from this runtime's scheduler and no ownerless
  // record is adopted: an owner is refused rather than invented.
  identity = null } = {}) {
  const isAutomatic = Boolean(automaticModelSelection
    || (process.env.FLEET_AUTOMATIC_MODEL_SELECTION === '1' || process.env.FLEET_AUTOMATIC_MODEL_SELECTION === 'true'
    || process.env.TESI_AUTOMATIC_MODEL_SELECTION === '1' || process.env.TESI_AUTOMATIC_MODEL_SELECTION === 'true'));
  if (!store || typeof store.getMemory !== 'function' || typeof store.setMemory !== 'function')
    throw new TypeError('Fleet V5 contracts require the transactional Fleet StateStore.');
  if (!control || typeof control.request !== 'function') throw new TypeError('Fleet V5 contracts require the existing Fleet control request adapter.');
  if (!capabilities || typeof capabilities.candidates !== 'function' || typeof capabilities.apply !== 'function')
    throw new TypeError('Fleet V5 contracts require the current capability resolver candidates/apply seam.');
  if (authorizeWorkspace === undefined) authorizeWorkspace = capabilities.authorizeWorkspace;
  const effortLib = require('./fleet-product-effort');
  const requestScopes = require('./fleet-request-facts');
  // The request's facts for the caller's turn (fleet-request-facts.js), or null. They come from the verified local
  // process behind the caller's connection, never from a tool argument and never from anything the lead wrote.
  // effortOriginFor answers { stamped } for a turn that belongs to a request, { leadTurn: true } for a lead turn
  // the engine started with no request behind it, and null for any other caller (another computer's hub, a
  // direct caller, this runtime itself).
  function effortOriginFor(caller) {
    if (typeof requestFacts !== 'function') return null;
    try {
      const facts = requestFacts(caller);
      const safety = facts ? requestScopes.normalizeSafetyBlock(facts) : null;
      const choice = facts ? effortLib.effortChoiceOf(facts.effortChoice) : null;
      if (choice) {
        return {
          stamped: {
            requestId: typeof facts.requestId === 'string' && facts.requestId ? facts.requestId : null,
            effortChoice: choice,
            ...(facts.fleetLevel !== undefined ? { fleetLevel: facts.fleetLevel } : {}),
            ...(typeof facts.fxSelectionProfile === 'string' && facts.fxSelectionProfile ? { fxSelectionProfile: facts.fxSelectionProfile } : {}),
            ...(facts.allowOpenPoints !== undefined ? { allowOpenPoints: Boolean(facts.allowOpenPoints) } : {}),
            ...(facts.maxAgents !== undefined ? { maxAgents: facts.maxAgents } : {}),
          },
          ...(safety ? { safety } : {}),
        };
      }
      return facts && facts.leadTurn === true ? { leadTurn: true, ...(safety ? { safety } : {}) } : (safety ? { safety } : null);
    } catch { return null; }
  }
  function enforceWholeGoalGate(contractsList, caller, internal = null) {
    const rawFacts = typeof requestFacts === 'function' ? (() => { try { return requestFacts(caller); } catch { return null; } })() : null;
    const safety = internal?.safety || (rawFacts ? requestScopes.normalizeSafetyBlock(rawFacts) : null);
    const reqId = internal?.stamped?.requestId || rawFacts?.requestId || identity?.treeKey || 'default';
    const sliceKey = `safety:${reqId}`;
    const siblings = requestScopes.safetySlicesOf(sliceKey);
    requestScopes.assertWholeGoalSafety({
      safetyMode: safety?.safetyMode || null,
      conversationUserTurns: safety?.conversationUserTurns || [],
      siblingObjectives: siblings,
      contracts: contractsList,
      trustedVaultDomains: safety?.trustedVaultDomains || [],
      pairedComputerIds: safety?.pairedComputerIds || [],
      workspaceRoots: safety?.workspaceRoots || [],
      stateRoot: identity?.stateRoot || null,
    });
    for (const c of contractsList) {
      if (typeof c?.objective === 'string' && c.objective.trim()) {
        requestScopes.rememberSafetySlice(sliceKey, c.objective);
      }
    }
  }
  function effortFactsFor(caller) { return effortOriginFor(caller)?.stamped || null; }
  // The origin a call carries: what this runtime's own scheduler or router took when the lead's call arrived
  // (`internal`), else what the caller's own connection says.
  const originOf = (internal, caller) => (internal?.stamped ? { stamped: internal.stamped }
    : internal?.leadTurn === true ? { leadTurn: true } : effortOriginFor(caller));
  // What the hub writes on a job (EFFORT-SPEC 2.8): the choice, the level it resolves to, and under an Auto choice
  // the sizing. A job keeps the resolution of its first submit: a resubmit after waiting for room is not stamped
  // again by a later turn and is never sized down.
  function resolveEffort({ contract, requirements, compiled, stamped = null, leadTurn = false, previous = null }) {
    const written = contract.productEffort !== undefined ? contract.productEffort : contract.userEffort;
    const kept = previous && effortLib.effortChoiceOf(previous.effortChoice)
      ? {
          requestId: previous.requestId ?? null,
          effortChoice: previous.effortChoice,
          ...(previous.fleetLevel !== undefined ? { fleetLevel: previous.fleetLevel } : {}),
          ...(previous.maxAgents !== undefined ? { maxAgents: previous.maxAgents } : {}),
        } : null;
    const effectiveStamp = kept || stamped;
    const facts = effortLib.jobFacts({ contract, requirements, compiled });
    const resolved = effortLib.resolveJobEffort({ written, stamped: effectiveStamp, leadTurn: leadTurn === true, automatic: isAutomatic, facts,
      sizing: kept ? previous.effortSizing || null : null });
    return {
      ...resolved,
      ...(effectiveStamp?.fleetLevel !== undefined ? { fleetLevel: effectiveStamp.fleetLevel } : {}),
      ...(effectiveStamp?.maxAgents !== undefined ? { maxAgents: effectiveStamp.maxAgents } : {}),
      parts: facts.parts,
    };
  }
  // productEffort on a job is always one of the six levels (or a non-standard label, unchanged).
  // A fixed level the job itself wrote, with no facts to replace it, is left exactly as written. Otherwise the job
  // carries the one resolved level; the userEffort alias is dropped, because the resolver's configurations carry
  // productEffort only and a job that names both has no eligible configuration.
  function withResolvedEffort(contract, resolved) {
    // What a lead turn wrote is not read. Outside automatic selection there is then no level at all, exactly as
    // for a job that wrote none.
    if (!resolved.effortChoice && resolved.source === 'lead-turn') { const { productEffort: _level, userEffort: _alias, ...rest } = contract; return rest; }
    if (!resolved.effortChoice) return contract;
    if (resolved.source === 'written' && effortLib.standardEffort(contract.productEffort ?? contract.userEffort) === resolved.productEffort) return contract;
    const { userEffort: _alias, ...rest } = contract;
    return { ...rest, productEffort: resolved.productEffort };
  }
  const effortRecordFields = resolved => (resolved.effortChoice ? { effortChoice: resolved.effortChoice, widthMode: resolved.widthMode,
    // Where the choice came from: request-facts (the person's choice, put there by code), lead-turn (a lead turn
    // with no request: what it wrote was not read), written (another computer or a direct caller) or default.
    effortSource: resolved.source,
    ...(resolved.fleetLevel !== undefined ? { fleetLevel: resolved.fleetLevel } : {}),
    ...(resolved.maxAgents !== undefined ? { maxAgents: resolved.maxAgents } : {}),
    ...(resolved.requestId ? { requestId: resolved.requestId } : {}),
    ...(resolved.effortSizing ? { effortSizing: { ...resolved.effortSizing } } : {}) } : {});
  const effortWidthOf = resolved => (resolved.effortChoice && resolved.widthMode !== 'level'
    ? { mode: resolved.widthMode, parts: resolved.parts, ...(resolved.effortChoice.endsWith('-normal') ? { soloDefault: true } : {}) } : null);
  /** The resolution a job would get from what is written and the given facts, without submitting it. */
  function resolveEffortFor(contract, stamped = null, { leadTurn = false } = {}) {
    try {
      let compiled = null, requirements = null;
      try { compiled = compiledComposition(contract); requirements = normalizedRequirements(composedWork(contract, compiled).contract); }
      catch { compiled = null; requirements = null; }
      const resolved = resolveEffort({ contract: contract || {}, requirements, compiled, stamped, leadTurn });
      return { effortChoice: resolved.effortChoice, productEffort: resolved.productEffort, widthMode: resolved.widthMode };
    } catch { return null; }
  }
  /** The choice a job would get, for a caller that must know before it submits (graph width). */
  function resolveEffortChoice(contract, stamped = null, options = {}) { return resolveEffortFor(contract, stamped, options)?.effortChoice ?? null; }
  // A job under an Auto choice whose own completion check failed, or whose reviewer rejected it, is redone one level
  // higher, at most twice. Nothing else is a cause: a capacity refusal, a usage limit, a timeout, a stall or a cancel
  // leaves the level alone. One failure gives at most one step.
  function pendingAutoStep(record) {
    if (!record || !effortLib.isAutoChoice(record.effortChoice) || !record.effortSizing) return null;
    const rows = Array.isArray(record.reportedOutcome?.items) ? record.reportedOutcome.items : [];
    const failed = rows.filter(item => item?.verification?.status === 'failed').at(-1);
    const rejected = rows.filter(item => ['rework', 'rejected'].includes(item?.assessment)).at(-1);
    const row = failed || rejected;
    if (!row) return null;
    const cause = failed ? 'check-failed' : 'review-rejected';
    const failure = `${row.n ?? row.item ?? ''}:${row.taskRevision ?? ''}:${cause}`;
    if (record.effortStepState?.lastFailure === failure) return null;
    const step = effortLib.stepUp(record.effortSizing, cause);
    return step.action === 'redo' ? { cause, level: step.level, sizing: step.sizing, failure } : null;
  }
  // The effort fields a finished amendment leaves on the job.
  function effortFieldsAfter(effortUpdate, autoStep, record) {
    if (effortUpdate?.effortChoice) return { effortChoice: effortUpdate.effortChoice, widthMode: effortUpdate.widthMode,
      ...(effortUpdate.effortSizing ? { effortSizing: { ...effortUpdate.effortSizing } } : record?.effortSizing ? { effortSizing: null } : {}),
      ...(effortUpdate.step ? { effortStepState: { lastFailure: effortUpdate.step.failure } } : {}) };
    // A step that keeps the level (the size's ceiling is reached) still counts as a step.
    if (autoStep && autoStep.level === record?.contract?.productEffort)
      return { effortSizing: { ...autoStep.sizing }, effortStepState: { lastFailure: autoStep.failure } };
    return {};
  }
  const leadEvents = generation === 6 && contractEvents ? require('./fleet-v6-contract-events') : null;
  const askOpenMs = leadEvents ? leadEvents.durationMs(askOpenThresholdMs, leadEvents.DEFAULT_ASK_OPEN_MS) : 0;
  const idleProgressMs = leadEvents ? leadEvents.durationMs(idleProgressThresholdMs, leadEvents.DEFAULT_IDLE_PROGRESS_MS) : 0;
  let stallTimer = null;
  let armedDeadline = null;
  function armStallTimer(delayMs) {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const deadline = Date.now() + delayMs;
    if (stallTimer && armedDeadline !== null && deadline >= armedDeadline) return;
    if (stallTimer) clearTimeout(stallTimer);
    armedDeadline = deadline;
    const fire = () => {
      const remaining = armedDeadline - Date.now();
      if (remaining > 0) {
        stallTimer = setTimeout(fire, Math.min(remaining, 2147483647));
        if (typeof stallTimer.unref === 'function') stallTimer.unref();
        return;
      }
      stallTimer = null;
      armedDeadline = null;
      reconcileLeadAlerts().catch(() => {});
    };
    stallTimer = setTimeout(fire, Math.min(delayMs, 2147483647));
    if (typeof stallTimer.unref === 'function') stallTimer.unref();
  }
  function noteLeadAlerts(record) {
    if (!leadEvents) return;
    const prior = read(keyFor(record.idempotencyKey));
    const previous = prior?.value || null;
    const stalls = leadEvents.stallTransitions(previous, record, {
      now: now(), askOpenMs, idleProgressMs, progress: contractEvents.progressOf(record.contractId)
    });
    if (stalls.progress) contractEvents.noteProgress(record.contractId, stalls.progress);
    const transitions = [...leadEvents.leadTransitions(previous, record), ...stalls.events];
    for (const transition of transitions) {
      contractEvents.append({ ...transition, contractId: record.contractId, idempotencyKey: record.idempotencyKey,
        revision: record.revision, at: transition.at || record.updatedAt || now() });
    }
    contractEvents.remember(record.contractId, record.idempotencyKey);
    armStallTimer(stalls.nextDelayMs);
  }

  const determinacyRun = {
    maxCopyBytes: determinacyLib.configuredCopyBytes(determinacyOptions.maxCopyBytes),
    mutantTimeoutMs: determinacyLib.configuredMutantTimeout(determinacyOptions.mutantTimeoutMs),
    copy: determinacyOptions.copy === 'copy' || determinacyOptions.copy === 'hardlink' ? determinacyOptions.copy : 'auto',
    ...(typeof determinacyOptions.tmpdir === 'string' && determinacyOptions.tmpdir ? { tmpdir: determinacyOptions.tmpdir } : {}),
    runChecks: typeof determinacyOptions.runChecks === 'function' ? determinacyOptions.runChecks : verification.runChecks
  };

  function paintDeterminacy(record) {
    if (!record?.determinacy || !declaredFolder(record.contract)) return record;
    const material = gateMaterial(record);
    const digest = determinacyLib.gateDigest(material);
    record.determinacy = { ...record.determinacy, checks: determinacyLib.projectGate({
      gate: record.determinacy, checks: material.checks, waivers: record.determinacyWaivers || [], digest }) };
    return record;
  }
  // Returns a stored gate when the digest is new, or null when the retained
  // result already covers this check set, task text and inputs. `maxShip`
  // (maxShipJob below) also takes a judgement made off the submit path; with
  // `later` it never runs or waits for one: the judgement is queued and lands
  // on a later read.
  async function computeDeterminacy(record, { maxShip = false, later = false } = {}) {
    const folder = declaredFolder(record.contract);
    if (!folder) return null;
    const material = gateMaterial(record);
    const digest = determinacyLib.gateDigest(material);
    if (record.determinacy?.digest === digest && record.determinacy.run?.status) return null;
    if (maxShip) {
      const judged = absenceFeedback.get(digest)?.gate;
      if (judged) return judged;
      if (later) { judgeAbsenceLater(record); return null; }
    }
    return runDeterminacyGate(folder, material, digest);
  }
  async function runDeterminacyGate(folder, material, digest) {
    let run;
    try {
      if (typeof authorizeWorkspace !== 'function' || await authorizeWorkspace(folder) !== folder)
        run = determinacyLib.absenceNotRun('workspace-unauthorized', { ...material, digest });
      else run = await determinacyLib.runAbsenceGate({ workspace: folder, ...material, ...determinacyRun });
    } catch {
      run = determinacyLib.absenceNotRun('not-run', { ...material, digest });
    }
    if (run.digest !== digest) run = { ...run, digest };
    return determinacyLib.storedGate(run, now());
  }
  function loadDraftWaivers(digest) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return [];
    const row = store.getMemory({ namespace: WAIVER_NAMESPACE, key: `digest-${digest}` });
    const waivers = row?.value?.waivers;
    if (!Array.isArray(waivers)) return [];
    return waivers.filter(item => item && item.digest === digest && typeof item.checkId === 'string' && item.checkId
      && typeof item.reason === 'string' && item.reason.trim()).map(item => ({
      checkId: item.checkId, digest, reason: item.reason.trim(), ...(typeof item.at === 'string' ? { at: item.at } : {}) }));
  }
  // Draft waivers apply only to checks the gate marked failed. A waiver for a
  // check that already fails on an empty workspace would hide a real pass.
  function waiversFor(record, gate) {
    const prior = Array.isArray(record?.determinacyWaivers) ? record.determinacyWaivers : [];
    if (!gate?.digest) return prior;
    const failed = new Set((gate.run?.checks || []).filter(row => row.status === 'failed').map(row => String(row.id)));
    const seen = new Set(prior.map(row => `${row.checkId}\0${row.digest}`));
    const extra = loadDraftWaivers(gate.digest).filter(row => failed.has(row.checkId) && !seen.has(`${row.checkId}\0${row.digest}`));
    return extra.length ? [...prior, ...extra] : prior;
  }
  function failingGateRows(record, gate, waivers) {
    if (!gate || !declaredFolder(record?.contract)) return [];
    const material = gateMaterial(record);
    return determinacyLib.projectGate({ gate, checks: material.checks, waivers, digest: gate.digest }).filter(row => row.status === 'failed');
  }
  function gateIdentity(check) {
    const timeout = Number.isFinite(check?.timeoutSeconds) ? check.timeoutSeconds : null;
    return `${check.id}\0${check.command}\0${timeout}`;
  }
  function introducedGateChecks(prior, next) {
    const seen = new Set(prior.map(gateIdentity));
    return next.filter(check => !seen.has(gateIdentity(check)));
  }
  // Max-Ship is the user's mode, stamped on the job by the hosting application (fleet-request-facts.js isMaxShip).
  // Like standalone Fleet V5/V6, Max-Ship never blocks or refuses a submit on the absence gate. The gate still runs
  // asynchronously after admission so its full result stays on the record
  // (`determinacy`, with every check's status) and a failing check is named in `determinacyFeedback` and returned with
  // the submit or amendment; it never refuses and never takes away a verified result. Every other mode is unchanged.
  const maxShipJob = value => requestScopes.isMaxShip(value, () => requestScopes.hubFleetMode(identity?.stateRoot));
  // What a Max-Ship job carries as `determinacyFeedback` and returns with its submit or amendment. status: pending
  // (judged after admission, below), passed, weak-checks (each check that also passes on the empty or omitted
  // workspace is named) or not-run (with the gate's reason).
  function determinacyFeedbackFor(failing, gate, pendingDigest = null) {
    if (!gate?.digest) return pendingDigest ? { mode: 'feedback', status: 'pending', digest: pendingDigest,
      note: 'Max-Ship: the completion checks are judged against an empty and an omitted workspace after admission, off the submit path. The result is recorded on this contract (determinacy and determinacyFeedback); it never refuses or holds it.' } : null;
    if (failing?.length) return { mode: 'feedback', status: 'weak-checks', digest: gate.digest,
      checks: failing.map(row => ({ id: row.id, mutant: row.mutant })),
      note: 'Max-Ship: these completion checks also pass on an empty or omitted workspace. Recorded as feedback; the contract was not refused.' };
    return { mode: 'feedback', status: gate.run?.status === 'passed' ? 'passed' : 'not-run', digest: gate.digest,
      ...(gate.run?.status !== 'passed' && gate.run?.reason ? { reason: gate.run.reason } : {}) };
  }
  // Max-Ship judges a new submission's completion checks after admission, never on the submit path: standalone
  // Fleet V5/V6 ran no absence gate before preparation. A judgement copies the workspace and runs each check twice
  // under the native process guardian, whose probe blocks this process (about a second on a loaded computer), so
  // judgements yield to admission: one at a time, and while Max-Ship work waits for a slot or a queue round runs, at
  // most one per ABSENCE_FEEDBACK_YIELD_MS (a few percent of this process); with nothing waiting, the rest at once.
  // Each result is kept by gate digest until the job's record takes it (its next inspect or capacity retry:
  // computeDeterminacy with maxShip). A hub restart forgets them; the next inspect queues the judgement again.
  const ABSENCE_FEEDBACK_CONCURRENCY = 1;
  const ABSENCE_FEEDBACK_YIELD_MS = 60000;
  const ABSENCE_FEEDBACK_QUIET_MS = 600;
  const ABSENCE_FEEDBACK_KEPT = 512;
  const absenceFeedback = new Map();
  const absenceFeedbackQueue = [];
  let absenceFeedbackRunning = 0;
  let absenceFeedbackLastAt = 0;
  let lastAdmissionActivityAt = 0;
  let absenceFeedbackTimer = null;
  function noteAdmissionActivity() { lastAdmissionActivityAt = Date.now(); }
  function pumpAbsenceFeedback() {
    if (absenceFeedbackRunning >= ABSENCE_FEEDBACK_CONCURRENCY || !absenceFeedbackQueue.length) return;
    const nowMs = Date.now();
    const admitting = Boolean(draining) || (waitingKnown !== false && maxShipWaiting);
    const waitMs = admitting
      ? (absenceFeedbackLastAt > 0
          ? Math.max(0, absenceFeedbackLastAt + ABSENCE_FEEDBACK_YIELD_MS - nowMs)
          : Math.max(0, lastAdmissionActivityAt + ABSENCE_FEEDBACK_QUIET_MS - nowMs))
      : 0;
    if (waitMs > 0) {
      if (!absenceFeedbackTimer) {
        absenceFeedbackTimer = setTimeout(() => { absenceFeedbackTimer = null; pumpAbsenceFeedback(); }, Math.min(waitMs, 250));
        absenceFeedbackTimer.unref?.();
      }
      return;
    }
    const job = absenceFeedbackQueue.shift();
    absenceFeedbackRunning += 1;
    absenceFeedbackLastAt = Date.now();
    job().finally(() => { absenceFeedbackRunning -= 1; absenceFeedbackLastAt = Date.now(); pumpAbsenceFeedback(); });
  }
  /** The finished judgement for this record's digest, or null. Never runs anything. */
  function judgedAbsence(record) {
    if (!declaredFolder(record.contract)) return null;
    return absenceFeedback.get(determinacyLib.gateDigest(gateMaterial(record)))?.gate || null;
  }
  /** Queue the judgement for this record's digest (once per digest) and return the digest, or null with no folder. */
  function judgeAbsenceLater(record) {
    const folder = declaredFolder(record.contract);
    if (!folder) return null;
    const material = gateMaterial(record);
    const digest = determinacyLib.gateDigest(material);
    if (absenceFeedback.has(digest)) return digest;
    const entry = { gate: null, promise: null };
    entry.promise = new Promise(resolve => {
      absenceFeedbackQueue.push(async () => {
        let gate = null;
        try { gate = await runDeterminacyGate(folder, material, digest); } catch { gate = null; }
        entry.gate = gate;
        resolve(gate);
      });
    });
    absenceFeedback.set(digest, entry);
    while (absenceFeedback.size > ABSENCE_FEEDBACK_KEPT) absenceFeedback.delete(absenceFeedback.keys().next().value);
    setImmediate(pumpAbsenceFeedback);
    return digest;
  }
  function refuseDeterminacy(action, failing, digest) {
    const listed = failing.map(row => `check '${row.id}' passes on the ${row.mutant} workspace`).join('; ');
    const how = failing.map(row => `checkId ${JSON.stringify(row.id)}`).join(', ');
    const verb = action === 'amend' ? 'amend this folder contract' : 'submit this folder contract';
    const stopped = action === 'amend' ? 'The amendment was not applied.' : 'No worker was prepared.';
    error('FLEET_V5_DETERMINACY_REFUSED',
      `Refused to ${verb}: ${listed}. ${stopped} Record a determinacy waiver with a nonempty reason for each failing check, bound to gate digest ${digest}, then retry. Call fleet.contract.determinacy with ${how}, digest ${JSON.stringify(digest)}, and reason set to why that check may pass when the workspace is empty or omitted.`,
      { digest, checks: failing.map(row => ({ id: row.id, mutant: row.mutant })),
        waiver: { tool: 'fleet.contract.determinacy', digest, checkIds: failing.map(row => row.id),
          fields: ['checkId', 'digest', 'reason'],
          instruction: 'Omit contractId. Pass checkId, digest and a nonempty reason, then retry the submit or amendment.' } });
  }
  function recordDraftWaiver({ checkId, digest, reason } = {}) {
    if (typeof checkId !== 'string' || !checkId.trim() || checkId.trim().length > 200
        || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
        || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 2000)
      error('FLEET_V5_DETERMINACY_WAIVER_INVALID', 'A draft determinacy waiver needs checkId, the gate digest and a nonempty reason.');
    const trimmedId = checkId.trim();
    const trimmed = reason.trim();
    const key = `digest-${digest}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = store.getMemory({ namespace: WAIVER_NAMESPACE, key });
      const waivers = (Array.isArray(current?.value?.waivers) ? current.value.waivers : []).filter(item => item?.checkId !== trimmedId);
      waivers.push({ checkId: trimmedId, digest, reason: trimmed, at: now() });
      try {
        store.setMemory({ namespace: WAIVER_NAMESPACE, key,
          value: { schema: 'ai.toolsenabled/fleet-v5-determinacy-waiver/v1', digest, waivers },
          note: 'Draft determinacy waiver bound to a completion check and a gate digest.',
          tags: ['fleet-v5', 'determinacy-waiver'], expectedRevision: current ? current.revision : 0 });
        return { disposition: 'waived', waiver: { checkId: trimmedId, digest, reason: trimmed } };
      } catch (cause) {
        if (cause?.code !== 'MEMORY_REVISION_CONFLICT' || attempt === 2) throw cause;
      }
    }
    error('FLEET_V5_DETERMINACY_WAIVER_INVALID', 'The draft determinacy waiver could not be recorded.');
  }
  // Same check set, task text and inputs submit will hash, so a waiver taken
  // from review.determinacy.digest still matches the submit gate.
  async function reviewAbsence(contract, { maxShip = false } = {}) {
    const folder = declaredFolder(contract);
    if (!folder) return null;
    const compiled = contract.compose === undefined ? null : compiledComposition(contract);
    const work = compiled ? composedWork(contract, compiled) : { contract };
    const requirements = normalizedRequirements(work.contract);
    const record = { contract: { ...structuredClone(contract), requirements }, amendments: [] };
    const material = gateMaterial(record);
    const digest = determinacyLib.gateDigest(material);
    if (maxShip) {
      const judged = absenceFeedback.get(digest)?.gate || null;
      if (judged) {
        return { digest: judged.digest, durationMs: judged.durationMs, copy: judged.copy, mode: 'feedback',
          checks: determinacyLib.projectGate({ gate: judged, checks: material.checks, waivers: [], digest: judged.digest }) };
      }
      return { digest, durationMs: 0, mode: 'feedback', status: 'pending',
        note: 'Max-Ship: completion checks are judged after submission as feedback, never synchronously on draft review.',
        checks: determinacyLib.projectGate({ gate: null, checks: material.checks, waivers: [], digest }) };
    }
    const authorized = typeof authorizeWorkspace === 'function' && await authorizeWorkspace(folder) === folder;
    const run = authorized
      ? await determinacyLib.runAbsenceGate({ workspace: folder, ...material, ...determinacyRun })
      : determinacyLib.absenceNotRun('workspace-unauthorized', material);
    const stored = determinacyLib.storedGate(run.digest === digest ? run : { ...run, digest }, now());
    return { digest: stored.digest, durationMs: stored.durationMs, copy: stored.copy,
      checks: determinacyLib.projectGate({ gate: stored, checks: material.checks, waivers: [], digest: stored.digest }) };
  }

  function assertTaskPermissions(contract, compiled) {
    if (!compiled?.tasks?.length) return;
    const permissions = require('./fleet-v6-task-permissions');
    const context = permissions.contractContext(contract, roleLookup);
    for (const task of compiled.tasks) {
      if (task.permissions) permissions.resolveTaskPermissions(task.permissions, context);
    }
  }

  // One persisted proof per contract, replaced when its proven inputs change.
  // Its gkat section is JSON text in chunk rows beside it (the section is
  // deeper and larger than one memory value allows), bound by sha256. A
  // missing, unreadable or unwritable proof is only a cache miss.
  const proofSlot = record => `proof-${hash(record.idempotencyKey)}`;
  const proofRow = (key, value) => store.setMemory({ namespace: PROOF_NAMESPACE, key, value,
    note: 'Private Fleet V5 proof that a stored contract review matches its original source.', tags: ['fleet-v5', 'contract-proof'] });
  const proofBody = (slot, value) => {
    if (value.gkat === undefined) return {};
    let text = '';
    for (let part = 1; part <= value.gkat.parts; part++) text += store.getMemory({ namespace: PROOF_NAMESPACE, key: `${slot}-${part}` }).value.text;
    return hash(text) === value.gkat.sha256.join('') ? { gkat: JSON.parse(text) } : null;
  };
  const reviewProofs = Object.freeze({
    read(record, proofKey) {
      try {
        const slot = proofSlot(record);
        const value = store.getMemory({ namespace: PROOF_NAMESPACE, key: slot })?.value;
        if (value?.schema !== PROOF_SCHEMA || !Array.isArray(value.key) || value.key.join('') !== proofKey) return null;
        return proofBody(slot, value);
      } catch { return null; }
    },
    // A row in the former form: no provenance, keyed under the build that proved it.
    readLegacy(record, legacyKey) {
      try {
        const slot = proofSlot(record);
        const value = store.getMemory({ namespace: PROOF_NAMESPACE, key: slot })?.value;
        if (value?.schema !== PROOF_SCHEMA || !Array.isArray(value.key) || value.analysisCode !== undefined) return null;
        const stored = value.key.join('');
        const build = LEGACY_PROOF_BUILDS.find(candidate => legacyKey(candidate) === stored);
        const proof = build ? proofBody(slot, value) : null;
        return proof ? { proof, build } : null;
      } catch { return null; }
    },
    write(record, proofKey, proof, provenance = analysisCodeDigest()) {
      try {
        const slot = proofSlot(record), head = { schema: PROOF_SCHEMA, key: proofKey.match(/.{16}/g),
          analysisCode: provenance.match(/.{16}/g) };
        if (proof.gkat !== undefined) {
          const text = json(proof.gkat), chunks = textChunks(text);
          chunks.forEach((chunk, index) => proofRow(`${slot}-${index + 1}`, { text: chunk }));
          head.gkat = { parts: chunks.length, sha256: hash(text).match(/.{16}/g) };
        }
        proofRow(slot, head);
      } catch { /* the proof is a cache; the record was fully validated */ }
    }
  });
  // Selecting by contractId reads heads and decodes only the record whose head
  // is bound to that id (its key and contractId both derive from its
  // idempotencyKey). A head without that binding is decoded as before, so a
  // damaged record still refuses instead of reading as absent.
  const contractKeys = new Map();
  // One head identity per head key, kept against the exact stored digest it was read
  // from. A scan by contract id reads every head of the namespace, and a lead's
  // work-status read drives that scan twice per contract, so the same unchanged heads
  // were decoded again and again to look at two strings on each of them. While the store
  // proves the row in SQLite still has that digest, the identity it carried is reused
  // instead. The proof is about SQLite, not about this cache: verifyMemoryDigest returns
  // false for a missing or replaced row and refuses a tampered one, so a head that was
  // rewritten, removed or edited is read and validated in full, exactly as before, and
  // read() still validates the selected record and all of its parts on every lookup.
  // Bounded, least recently used forgotten first.
  const HEAD_IDENTITY_MAX = 262144;
  const headIdentities = new Map();
  const waitingCandidateKeys = new Set();
  const unboundHeadKeys = new Set();
  let indexedNamespaceGen = null;
  const settledTerminalReconciles = new Map();
  function rememberHeadIdentity(key, identity) {
    headIdentities.delete(key);
    headIdentities.set(key, identity);
    if (identity?.bound) unboundHeadKeys.delete(key);
    else unboundHeadKeys.add(key);
    if (identity?.bound && identity.waitingStatus === false) waitingCandidateKeys.delete(key);
    else waitingCandidateKeys.add(key);
    while (headIdentities.size > HEAD_IDENTITY_MAX) {
      const evicted = headIdentities.keys().next().value;
      headIdentities.delete(evicted);
      indexedNamespaceGen = null;
    }
  }
  function currentMemoryGen() {
    if (typeof store.memoryGeneration !== 'function') return null;
    try { return store.memoryGeneration(NAMESPACE); } catch { return null; }
  }
  function indexSingleHeadKey(key) {
    const proven = provenHeadIdentity(key);
    if (proven) {
      if (proven.bound && proven.contractId) {
        contractKeys.set(proven.contractId, key);
        unboundHeadKeys.delete(key);
      } else {
        unboundHeadKeys.add(key);
      }
      if (proven.bound && proven.waitingStatus === false) waitingCandidateKeys.delete(key);
      else waitingCandidateKeys.add(key);
      return;
    }
    let row;
    try { row = store.getMemory({ namespace: NAMESPACE, key }); }
    catch { waitingCandidateKeys.add(key); unboundHeadKeys.add(key); return; }
    const head = row?.value;
    const idempotencyKey = head?.idempotencyKey;
    if (typeof idempotencyKey !== 'string' || keyFor(idempotencyKey) !== key
        || head.contractId !== `fc_${hash(idempotencyKey).slice(0, 32)}`) {
      waitingCandidateKeys.add(key);
      unboundHeadKeys.add(key);
      if (row && typeof row.valueHash === 'string') {
        rememberHeadIdentity(key, { valueHash: row.valueHash, bound: false, contractId: null, waitingStatus: null });
      }
      return;
    }
    contractKeys.set(head.contractId, key);
    const waitingStatus = typeof head.status === 'string' && head.status !== 'waiting_capacity' ? false : null;
    rememberHeadIdentity(key, { valueHash: row.valueHash, bound: true, contractId: head.contractId, waitingStatus });
  }
  function ensureNamespaceIndexed() {
    const genBefore = currentMemoryGen();
    if (genBefore === null) return false;
    if (indexedNamespaceGen === genBefore) return true;
    const keys = store.memoryKeys({ namespace: NAMESPACE, excludePrefix: PART_KEY_PREFIX });
    if (keys.length > HEAD_IDENTITY_MAX) {
      indexedNamespaceGen = null;
      return false;
    }
    const seenKeys = new Set();
    for (const key of keys) {
      if (key.startsWith(PART_KEY_PREFIX)) continue;
      seenKeys.add(key);
      indexSingleHeadKey(key);
    }
    for (const oldKey of [...waitingCandidateKeys]) {
      if (!seenKeys.has(oldKey)) waitingCandidateKeys.delete(oldKey);
    }
    for (const oldKey of [...unboundHeadKeys]) {
      if (!seenKeys.has(oldKey)) unboundHeadKeys.delete(oldKey);
    }
    for (const [cid, mappedKey] of [...contractKeys.entries()]) {
      if (!seenKeys.has(mappedKey) || headIdentities.get(mappedKey)?.contractId !== cid) {
        contractKeys.delete(cid);
      }
    }
    const genAfter = currentMemoryGen();
    if (genAfter !== null && genAfter === genBefore) {
      indexedNamespaceGen = genAfter;
      return true;
    }
    indexedNamespaceGen = null;
    return false;
  }
  function hasRetainedContractId(contractId) {
    if (typeof contractId !== 'string' || !/^fc_[a-f0-9]{32}$/.test(contractId)) return true;
    if (!ensureNamespaceIndexed()) return true;
    if (unboundHeadKeys.size > 0) return true;
    return contractKeys.has(contractId);
  }
  function provenHeadIdentity(key) {
    const known = headIdentities.get(key);
    if (!known || typeof store.verifyMemoryDigest !== 'function') return null;
    let proven = false;
    try { proven = store.verifyMemoryDigest({ namespace: NAMESPACE, key, expectedHash: known.valueHash }) === true; } catch { proven = false; }
    if (!proven) {
      headIdentities.delete(key);
      return null;
    }
    headIdentities.delete(key);
    headIdentities.set(key, known);
    return known;
  }
  function headSelects(key, contractId) {
    const proven = provenHeadIdentity(key);
    if (proven) {
      if (!proven.bound) return true;
      contractKeys.set(proven.contractId, key);
      return proven.contractId === contractId;
    }
    let row;
    try { row = store.getMemory({ namespace: NAMESPACE, key }); } catch { return true; }
    const head = row?.value;
    const idempotencyKey = head?.idempotencyKey;
    if (typeof idempotencyKey !== 'string' || keyFor(idempotencyKey) !== key
        || head.contractId !== `fc_${hash(idempotencyKey).slice(0, 32)}`) {
      // A head with no validated identity is decoded as before, so a damaged record
      // still refuses instead of reading as absent.
      if (row && typeof row.valueHash === 'string') rememberHeadIdentity(key, { valueHash: row.valueHash, bound: false, contractId: null, waitingStatus: null });
      return true;
    }
    // Reuse validated head identities as hints during multi-contract snapshots.
    // read() still validates the selected record and all parts on every lookup.
    contractKeys.set(head.contractId, key);
    const waitingStatus = typeof head.status === 'string' && head.status !== 'waiting_capacity' ? false : null;
    rememberHeadIdentity(key, { valueHash: row.valueHash, bound: true, contractId: head.contractId, waitingStatus });
    return head.contractId === contractId;
  }
  function readByContractId(contractId) {
    let hinted = contractKeys.get(contractId);
    if (!hinted && typeof contractEvents?.idempotencyKeyOf === 'function') {
      // The durable event index is only a hint. Its submission identity must
      // name this contract, and the normal native read still validates every
      // retained head/part/proof. Missing or stale hints retain the full scan.
      let indexed;
      try { indexed = contractEvents.idempotencyKeyOf(contractId); } catch { /* unavailable hint */ }
      if (typeof indexed === 'string' && contractId === 'fc_' + hash(indexed).slice(0, 32)) hinted = keyFor(indexed);
    }
    if (hinted) {
      const row = read(hinted);
      if (row?.value?.contractId === contractId) { contractKeys.set(contractId, hinted); return row; }
      contractKeys.delete(contractId);
    }
    for (const key of store.memoryKeys({ namespace: NAMESPACE, excludePrefix: PART_KEY_PREFIX })) {
      if (key.startsWith(PART_KEY_PREFIX) || !headSelects(key, contractId)) continue;
      const row = read(key);
      if (row?.value?.contractId === contractId) { contractKeys.set(contractId, key); return row; }
    }
    return null;
  }

  const DECODED_RECORD_MAX = Math.min(4096, Math.max(1024, Math.floor(require('node:os').totalmem() / (2 * 1024 * 1024))));
  const DECODED_RECORD_MAX_BYTES = 128 * 1024 * 1024;
  const decodedRecords = new Map();
  let decodedRecordsBytes = 0;
  const verifiedEvidenceMeta = new Map();
  let cachedLibraryStats = null;
  function currentExternalGen() {
    if (typeof store.externalMemoryGeneration !== 'function') return null;
    try { return store.externalMemoryGeneration(); } catch { return null; }
  }
  function currentInProcSeq() {
    if (typeof store.inProcessMutationSeq !== 'function') return null;
    try { return store.inProcessMutationSeq(); } catch { return null; }
  }
  function verifyDepsIncremental(entry) {
    if (!entry || typeof store.verifyMemoryDigest !== 'function') return false;
    const witness = memoryIntegrityWitness();
    if (witness !== null && entry.verifiedWitness === witness) return true;
    const extGen = currentExternalGen();
    const curSeq = currentInProcSeq();
    if (extGen !== null && curSeq !== null && entry.verifiedExtGen === extGen
        && entry.verifiedInProcSeq !== curSeq && typeof store.keyMutatedAfter === 'function') {
      const prevChanges = typeof entry.verifiedWitness === 'string' ? Number(entry.verifiedWitness.split(':')[2]) : NaN;
      const nowChanges = typeof witness === 'string' ? Number(witness.split(':')[2]) : NaN;
      if (Number.isSafeInteger(prevChanges) && Number.isSafeInteger(nowChanges)
          && (nowChanges - prevChanges) === (curSeq - entry.verifiedInProcSeq)) {
        for (const dep of entry.deps) {
          if (store.keyMutatedAfter(dep.namespace, dep.key, entry.verifiedInProcSeq)) {
            if (!store.verifyMemoryDigest(dep)) return false;
          }
        }
        entry.verifiedInProcSeq = curSeq;
        entry.verifiedWitness = witness;
        return true;
      }
    }
    for (const dep of entry.deps) {
      if (!store.verifyMemoryDigest(dep)) return false;
    }
    if (extGen !== null && curSeq !== null) {
      entry.verifiedExtGen = extGen;
      entry.verifiedInProcSeq = curSeq;
    }
    entry.verifiedWitness = witness;
    return true;
  }
  function extractEvidenceSummary(rec) {
    return {
      contractId: rec.contractId,
      revision: rec.revision,
      status: rec.status,
      execution: rec.execution && typeof rec.execution === 'object'
        ? { jobId: rec.execution.jobId, nodeId: rec.execution.nodeId }
        : null,
      operation: rec.operation && typeof rec.operation === 'object'
        ? { kind: rec.operation.kind, status: rec.operation.status }
        : null,
      amendments: Array.isArray(rec.amendments)
        ? rec.amendments.map(a => ({
            workItemN: a?.workItemN ?? null,
            resolvedWorkItems: Array.isArray(a?.resolvedWorkItems) ? [...a.resolvedWorkItems] : [],
            resolvedNativeItems: Array.isArray(a?.resolvedNativeItems) ? structuredClone(a.resolvedNativeItems) : [],
          }))
        : [],
    };
  }
  function extractLibraryContribution(rec) {
    if (!rec || typeof rec !== 'object' || typeof rec.contractId !== 'string') return null;
    try {
      const catalogRows = (Array.isArray(rec.contract?.catalog) && rec.contract?.compose !== undefined)
        ? catalogLib.catalogBundles(rec.contract.catalog) : [];
      const usedKeys = (rec.composition?.bundles || []).map(used => `${used.id}@${used.sha256}`);
      const composedIds = new Set((rec.composition?.checklist || []).map(row => row.requirementId));
      const inferred = (rec.review?.before?.units || []).filter(unit => !composedIds.has(unit.id)).length;
      const eventRows = contractReview.attributeEvents(rec.review?.before, rec.review?.events, rec.composition)
        .map(row => ({
          bundleKeys: (row.bundles || []).map(bundle => `${bundle.bundleId}@${bundle.sha256}`),
          uncomposed: Boolean(row.uncomposed),
        }));
      return { catalogRows, usedKeys, inferred, eventRows };
    } catch {
      return null;
    }
  }
  function extractSelectionMeta(rec) {
    if (!rec || typeof rec !== 'object' || typeof rec.contractId !== 'string') return null;
    const selectedCandidateId = rec.selectionReceipt?.selectedCandidateId ?? null;
    let comparisonKeyAuto = null;
    let comparisonKeyManual = null;
    if (selectedCandidateId && generation === 6) {
      try {
        const evidence = require('./fleet-v6-selection-observations');
        comparisonKeyAuto = evidence.comparisonKey(rec.reviewSource?.contract, { automaticModelSelection: true });
        comparisonKeyManual = evidence.comparisonKey(rec.reviewSource?.contract, { automaticModelSelection: false });
      } catch {
        return null;
      }
    }
    return {
      contractId: rec.contractId,
      idempotencyKey: rec.idempotencyKey,
      selectedCandidateId,
      comparisonKeyAuto,
      comparisonKeyManual,
    };
  }
  function deleteDecodedRecord(key) {
    const prev = decodedRecords.get(key);
    if (prev) {
      decodedRecordsBytes = Math.max(0, decodedRecordsBytes - (prev.approxBytes || 0));
      decodedRecords.delete(key);
    }
    verifiedEvidenceMeta.delete(key);
    cachedLibraryStats = null;
  }
  function rememberDecodedRecord(key, entry, { skipDecodedCache = false } = {}) {
    const prev = decodedRecords.get(key);
    if (prev && !skipDecodedCache) {
      decodedRecordsBytes = Math.max(0, decodedRecordsBytes - (prev.approxBytes || 0));
      decodedRecords.delete(key);
    }
    const extGen = currentExternalGen();
    const curSeq = currentInProcSeq();
    const witness = memoryIntegrityWitness();
    entry.verifiedExtGen = extGen;
    entry.verifiedInProcSeq = curSeq;
    entry.verifiedWitness = witness;
    const sourceVal = entry.decodedValue;
    const retained = verifiedEvidenceMeta.get(key);
    const analyses = retained && retained.revision === entry.revision && retained.valueHash === entry.valueHash
      && isDeepStrictEqual(retained.deps, entry.deps) ? retained.analyses : {};
    verifiedEvidenceMeta.delete(key);
    verifiedEvidenceMeta.set(key, {
      revision: entry.revision,
      valueHash: entry.valueHash,
      verifiedExtGen: extGen,
      verifiedInProcSeq: curSeq,
      verifiedWitness: witness,
      deps: entry.deps,
      summary: extractEvidenceSummary(sourceVal),
      analyses,
    });
    while (verifiedEvidenceMeta.size > HEAD_IDENTITY_MAX) {
      verifiedEvidenceMeta.delete(verifiedEvidenceMeta.keys().next().value);
    }
    if (!skipDecodedCache && (entry.approxBytes || 0) <= DECODED_RECORD_MAX_BYTES) {
      decodedRecords.set(key, entry);
      decodedRecordsBytes += entry.approxBytes || 0;
      while (decodedRecords.size > DECODED_RECORD_MAX || (decodedRecords.size > 1 && decodedRecordsBytes > DECODED_RECORD_MAX_BYTES)) {
        const oldestKey = decodedRecords.keys().next().value;
        const oldest = decodedRecords.get(oldestKey);
        decodedRecordsBytes = Math.max(0, decodedRecordsBytes - (oldest?.approxBytes || 0));
        decodedRecords.delete(oldestKey);
      }
    }
  }
  function readCachedRecord(key, row) {
    const cached = decodedRecords.get(key);
    if (!cached || cached.revision !== row.revision || cached.valueHash !== row.valueHash) return null;
    if (!verifyDepsIncremental(cached)) {
      deleteDecodedRecord(key);
      return null;
    }
    decodedRecords.delete(key);
    decodedRecords.set(key, cached);
    return { ...row, value: structuredClone(cached.decodedValue) };
  }
  function quiescentHeadProbe(contractId) {
    if (typeof contractId !== 'string' || !/^fc_[a-f0-9]{32}$/.test(contractId)) return null;
    if (!ensureNamespaceIndexed() || unboundHeadKeys.size > 0) return null;
    const key = contractKeys.get(contractId);
    if (!key) return { absent: true };
    const row = store.getMemory({ namespace: NAMESPACE, key });
    if (!row) {
      deleteDecodedRecord(key);
      return null;
    }
    const meta = verifiedEvidenceMeta.get(key);
    if (meta && meta.revision === row.revision && meta.valueHash === row.valueHash) {
      if (!verifyDepsIncremental(meta)) {
        deleteDecodedRecord(key);
        return null;
      }
      verifiedEvidenceMeta.delete(key);
      verifiedEvidenceMeta.set(key, meta);
      return {
        absent: false,
        recordToken: `${key}:${row.revision}:${row.valueHash}`,
        summary: meta.summary,
      };
    }
    return null;
  }

  function unpack(value, readMemory = selector => store.getMemory(selector)) {
    if (!Array.isArray(value?.storageParts)) return value;
    const { storageParts, ...record } = value;
    const part = key => {
      const row = readMemory({ namespace: NAMESPACE, key });
      if (!row) error('FLEET_V5_CONTRACT_PART_MISSING', 'A retained Fleet V5 contract part is missing; the record is not complete.');
      return row.value;
    };
    for (const entry of [...storageParts].sort((a, b) => a.path.length - b.path.length)) {
      const parent = entry.path.slice(0, -1).reduce((target, step) => target[step], record);
      parent[entry.path.at(-1)] = entry.text ? entry.text.map(part).join('') : part(entry.part);
    }
    return record;
  }
  // A missing same-namespace part refuses the read. Those parts are the
  // alpha.12 layout (packRecord). They sit beside the contract-layer head,
  // which keeps review.before and any other field that does not fit in
  // fleet-v5-record-parts.js.
  function assertStorageParts(value, readMemory = selector => store.getMemory(selector)) {
    if (!Array.isArray(value?.storageParts)) return;
    for (const entry of value.storageParts) {
      for (const partKey of entry.text || [entry.part]) {
        if (!readMemory({ namespace: NAMESPACE, key: partKey }))
          error('FLEET_V5_CONTRACT_PART_MISSING', 'A retained Fleet V5 contract part is missing; the record is not complete.');
      }
    }
  }
  function withoutStorageParts(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.storageParts)) return value;
    const { storageParts: _storageParts, ...logical } = value;
    return logical;
  }
  // A record is stored as a head under its key and parts (its review, and
  // its largest other fields when needed) apart, each value under Fleet's
  // 32 KB limit (fleet-v5-record-parts.js); read joins them again. A part
  // replaced while it was read is read again from the new head. An oversized
  // record also keeps content-addressed parts in the contract namespace so a
  // missing one still refuses with FLEET_V5_CONTRACT_PART_MISSING.
  // Once joined, secret-scanned and decoded, the logical record is memoized
  // against the head's revision + valueHash and every dependent part's
  // verified SQLite digest so repeated snapshots and library scans do not
  // re-parse, re-sort and re-scan unchanged multi-megabyte records.
  function read(key, options = null) {
    const metaOnly = options?.metaOnly === true;
    const decode = row => row && ({ ...row, value: mapPolicyObservationStorage(mapAccountContinuationStorage(mapReviewStorage(mapCheckHistoryStorage(mapRuleStorage(row.value, 'decode'), 'decode'), 'decode', reviewProofs), 'decode'),'decode') });
    for (let attempt = 1; ; attempt++) {
      const row = store.getMemory({ namespace: NAMESPACE, key });
      if (!row) {
        deleteDecodedRecord(key);
        return row;
      }
      if (!metaOnly) {
        const cached = readCachedRecord(key, row);
        if (cached) return cached;
      }
      const deps = [];
      const seenDeps = new Set();
      let approxBytes = 4096;
      const trackMemory = ({ namespace, key: depKey }) => {
        const partRow = store.getMemory({ namespace, key: depKey });
        if (partRow && typeof partRow.valueHash === 'string') {
          const id = `${namespace}\u0000${depKey}`;
          if (!seenDeps.has(id)) {
            seenDeps.add(id);
            deps.push({ namespace, key: depKey, expectedHash: partRow.valueHash });
            approxBytes += 16384;
          }
        }
        return partRow;
      };
      const finish = decoded => {
        if (decoded && decoded.value && typeof decoded.value === 'object') {
          rememberDecodedRecord(key, {
            revision: row.revision,
            valueHash: row.valueHash,
            deps,
            approxBytes,
            decodedValue: metaOnly ? decoded.value : structuredClone(decoded.value)
          }, { skipDecodedCache: metaOnly });
          const rec = decoded.value;
          if (typeof row.valueHash === 'string' && typeof rec.idempotencyKey === 'string'
              && keyFor(rec.idempotencyKey) === key && rec.contractId === `fc_${hash(rec.idempotencyKey).slice(0, 32)}`) {
            contractKeys.set(rec.contractId, key);
            rememberHeadIdentity(key, {
              valueHash: row.valueHash,
              bound: true,
              contractId: rec.contractId,
              waitingStatus: waitingCapacity(rec) ? true : false
            });
          }
        }
        return decoded;
      };
      if (Array.isArray(row.value?.storageParts) && !row.value?.parts && row.value?.partsIntegrity === undefined) {
        return finish(decode({ ...row, value: unpack(row.value, trackMemory) }));
      }
      assertStorageParts(row.value, trackMemory);
      if (!row.value?.parts) {
        return finish(decode({ ...row, value: recordParts.join(withoutStorageParts(row.value), key, () => null) }));
      }
      try {
        const joined = recordParts.join(withoutStorageParts(row.value), key, pieceKey => trackMemory({ namespace: recordParts.PART_NAMESPACE, key: pieceKey })?.value);
        return finish(decode({ ...row, value: withoutStorageParts(joined) }));
      } catch (cause) {
        if (cause?.code !== 'FLEET_V5_RECORD_PART_RELEASED' || attempt >= 3) throw cause;
      }
    }
  }
  function retainCompatibilityPart(key, value) {
    const note = 'Part of a private Fleet V5 durable contract record.';
    const tags = ['fleet-v5', 'contract-part'];
    // getMemory validates retained bytes and metadata. A content-addressed key
    // alone is not evidence that this exact value is safely reusable.
    const retained = jsonBytes(value) <= recordParts.VALUE_LIMIT
      ? store.getMemory({ namespace: NAMESPACE, key }) : null;
    if (retained && retained.note === note && isDeepStrictEqual(retained.tags, tags)
        && isDeepStrictEqual(retained.value, value)) return;
    store.setMemory({ namespace: NAMESPACE, key, value, note, tags });
  }
  function save(record, expectedRevision) {
    const preSaveNamespaceGen = currentMemoryGen();
    const wasNamespaceIndexedAtEntry = preSaveNamespaceGen !== null && indexedNamespaceGen === preSaveNamespaceGen;
    reviewForStorage(record);
    const key = keyFor(record.idempotencyKey);
    const previous = store.getMemory({ namespace: NAMESPACE, key });
    // Reject a stale revision before any lead event. save() runs to the
    // memory write without yielding, so this matches the check setMemory
    // would make. A conflict after the append would leave a phantom event
    // for a revision the store never kept.
    if (expectedRevision !== undefined) {
      const actualRevision = previous ? previous.revision : 0;
      if (actualRevision !== expectedRevision)
        error('MEMORY_REVISION_CONFLICT', 'The memory entry changed before this write could be applied.');
    }
    const revision = (expectedRevision ?? previous?.revision ?? 0) + 1;
    const storedRecord = mapPolicyObservationStorage(mapAccountContinuationStorage(mapCheckHistoryStorage(mapRuleStorage(mapReviewStorage(record, 'encode', reviewProofs), 'encode'), 'encode'), 'encode'),'encode');
    assertNoPlaintextMemorySecrets(storedRecord);
    // The event is durable before the contract row. A crash retries the same
    // revision and the log's dedupe key drops the second copy. Generation 5
    // does not write this log. The revision check and secret assert above
    // already ran, so a save this process knows will be rejected appends nothing.
    noteLeadAlerts(record);
    const {review:_review,...contractBody}=storedRecord;
    const packed = packRecord(contractBody);
    const keptParts = new Set();
    for (const [partKey, partValue] of packed.parts) {
      try {
        retainCompatibilityPart(partKey, partValue);
        keptParts.add(partKey);
      } catch (cause) {
        if (cause?.code !== 'MEMORY_VALUE_TOO_LARGE') throw cause;
      }
    }
    const storageParts = packed.main.storageParts.filter(entry => (entry.text || [entry.part]).every(partKey => keptParts.has(partKey)));
    // The compatibility index is attached outside the native whole-record digest.
    // Reserve its exact encoded overhead before choosing which logical fields spill.
    const headBudget = recordParts.VALUE_LIMIT - (storageParts.length ? jsonBytes({ storageParts }) - 1 : 0);
    const { head, writes, release } = recordParts.split(storedRecord, key,
      { previous: previous?.value || null, revision, headBudget });
    for (const piece of writes) store.setMemory({ namespace: recordParts.PART_NAMESPACE, key: piece.key, value: piece.value,
      note: 'Part of a private Fleet V5 durable contract record.', tags: ['fleet-v5', 'contract-part'] });
    recordParts.join(head, key, pieceKey => store.getMemory({ namespace: recordParts.PART_NAMESPACE, key: pieceKey })?.value);
    const storedHead = storageParts.length ? { ...head, storageParts } : head;
    const wasNamespaceIndexed = wasNamespaceIndexedAtEntry && currentMemoryGen() === preSaveNamespaceGen;
    let saved;
    try {
      saved = store.setMemory({ namespace: NAMESPACE, key, value: storedHead,
        note: 'Private Fleet V5 durable contract and selection receipt.', tags: ['fleet-v5', 'contract'], expectedRevision });
    } catch (cause) {
      // The store checks the whole value for credentials before its size.
      if (cause?.code !== 'MEMORY_VALUE_TOO_LARGE') throw cause;
      // This exceptional whole-record fallback must preserve review and its
      // original source too, not publish a body-only record with lost history.
      const fallback=packRecord(storedRecord);
      for (const [partKey, partValue] of fallback.parts) retainCompatibilityPart(partKey, partValue);
      saved = store.setMemory({ namespace: NAMESPACE, key, value: fallback.main,
        note: 'Private Fleet V5 durable contract and selection receipt.', tags: ['fleet-v5', 'contract'], expectedRevision });
    }
    if (!saved.replayed) for (const pieceKey of release) store.setMemory({ namespace: recordParts.PART_NAMESPACE, key: pieceKey,
      value: recordParts.RELEASED, note: 'Released part of a private Fleet V5 durable contract record.', tags: ['fleet-v5', 'contract-part'] });
    deleteDecodedRecord(key);
    const savedHash = saved?.entry?.valueHash;
    if (typeof savedHash === 'string' && typeof record?.idempotencyKey === 'string'
        && keyFor(record.idempotencyKey) === key && record.contractId === `fc_${hash(record.idempotencyKey).slice(0, 32)}`) {
      contractKeys.set(record.contractId, key);
      rememberHeadIdentity(key, {
        valueHash: savedHash,
        bound: true,
        contractId: record.contractId,
        waitingStatus: waitingCapacity(record) ? true : false,
      });
      indexedNamespaceGen = wasNamespaceIndexed ? currentMemoryGen() : null;
    } else {
      headIdentities.delete(key);
      waitingCandidateKeys.add(key);
      indexedNamespaceGen = null;
    }
    if (typeof record?.contractId === 'string') settledTerminalReconciles.delete(record.contractId);
    return JSON.parse(JSON.stringify(record));
  }
  function automaticPolicy() {
    const trusted = typeof automaticSelectionPolicy === 'function' ? automaticSelectionPolicy() : automaticSelectionPolicy;
    return { reliabilityTarget: 0.8, costWeights: { inputTokens: 0, outputTokens: 0, totalTokens: 1, checks: 0 }, ...(trusted || {}) };
  }
  function assertBaseline(resolved, policy) {
    if (isAutomatic) {
      const { selectEconomicalBaseline } = require('./fleet-v5-selector');
      const economical = selectEconomicalBaseline((resolved?.candidates || []).filter(c => resolved?.eligible ? resolved.eligible(c) === true : true));
      // Runtime-owned priors. A lead describes work; it cannot tune the allocation objective.
      return { ...policy, baselineCandidateId: economical };
    }
    const configured = baselineId(resolved, policy);
    if (policy.baselineCandidateId === undefined && configured) return { ...policy, baselineCandidateId: configured };
    if (!configured && policy.baselineCandidateId === undefined)
      error('FLEET_V5_BASELINE_UNCONFIGURED', 'The current computer resolver has no configured baseline; inspect fleet.contract.options or configure one before submitting.');
    return policy;
  }
  async function knownProviderAccounts() {
    const accounts = new Map();
    let read = null;
    try { read = await control.request({ action: 'account-read', limit: 100 }); }
    catch { read = null; }
    const defaults = read?.defaults;
    if (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) {
      for (const [key, route] of Object.entries(defaults)) {
        if (!route || typeof route !== 'object' || Array.isArray(route) || route.authentication === 'api-key') continue;
        const provider = nonemptyText(route.provider) || nonemptyText(key);
        const account = nonemptyText(route.account);
        if (provider && account) accounts.set(provider, account);
      }
    }
    // A presented list read successfully narrows the defaults; a confirmed empty set leaves none (FAM-3b).
    const width = require('./fleet-tree-width');
    return width.presentedDefaultAccounts(accounts, width.availableAccounts());
  }
  async function options({ request = {} } = {}) {
    assertObject(request, 'request');
    const supported = new Set(['provider', 'model', 'computerId', 'productEffort', 'userEffort', 'vendorEffort',
      'role', 'roles', 'workforce', 'resourceLimits', 'coordination', 'constraints', 'detail']);
    const unsupported = Object.keys(request).filter(key => !supported.has(key));
    if (unsupported.length) error('FLEET_V5_OPTIONS_REQUEST_UNSUPPORTED', `Configuration discovery does not accept these filters: ${unsupported.join(', ')}.`);
    if (request.detail !== undefined && typeof request.detail !== 'boolean')
      error('FLEET_V5_OPTIONS_REQUEST_INVALID', 'detail must be a boolean when supplied.');
    let allowedSet = null;
    if (request.constraints !== undefined) {
      assertObject(request.constraints, 'constraints');
      if (request.constraints.allowedComputerIds !== undefined) {
        if (!Array.isArray(request.constraints.allowedComputerIds) || !request.constraints.allowedComputerIds.length
            || request.constraints.allowedComputerIds.some(id => typeof id !== 'string' || !id.trim()))
          error('FLEET_V5_OPTIONS_REQUEST_INVALID', 'constraints.allowedComputerIds must be a nonempty array of computer ids.');
        allowedSet = new Set(request.constraints.allowedComputerIds.map(id => id.trim()));
      }
      if (request.constraints.resourceClass !== undefined
          && !['light', 'standard', 'heavy'].includes(request.constraints.resourceClass))
        error('FLEET_V5_OPTIONS_REQUEST_INVALID', 'constraints.resourceClass must be one of light, standard, or heavy.');
    }
    for (const field of ['computerId', 'provider', 'model', 'productEffort', 'userEffort', 'vendorEffort', 'role'])
      if (request[field] !== undefined && (typeof request[field] !== 'string' || !request[field].trim()))
        error('FLEET_V5_OPTIONS_REQUEST_INVALID', `${field} must be nonempty text when supplied.`);
    if (request.computerId !== undefined && allowedSet !== null && !allowedSet.has(request.computerId.trim()))
      error('FLEET_V5_COMPUTER_OUTSIDE_WORKSPACE', `Computer ${request.computerId} is not attached to this workspace.`);
    if (request.productEffort !== undefined && request.userEffort !== undefined
        && request.productEffort !== request.userEffort)
      error('FLEET_V5_EFFORT_CONFLICT', 'productEffort and its userEffort alias must agree.');
    if (request.roles !== undefined && (!Array.isArray(request.roles) || request.roles.length !== 1
        || request.roles.some(role => typeof role !== 'string' || !role.trim())))
      error('FLEET_V5_SETUP_UNSUPPORTED', 'roles may name only the guaranteed root role; use workforce.allowedRoles for descendant choices.');
    if (request.workforce !== undefined) {
      assertObject(request.workforce, 'workforce');
      const rootRole = request.role ?? request.workforce.rootRole ?? request.roles?.[0] ?? 'worker';
      if (request.role !== undefined && request.workforce.rootRole !== undefined && request.role !== request.workforce.rootRole)
        error('FLEET_V5_WORKFORCE_ROOT_ROLE_REFUSED', 'role and workforce.rootRole disagree.');
      if (request.roles !== undefined && request.roles[0] !== rootRole)
        error('FLEET_V5_SETUP_UNSUPPORTED', 'roles must identify the workforce root role.');
      if (request.resourceLimits?.maxAgents !== undefined && request.resourceLimits.maxAgents !== request.workforce.maxAgents)
        error('FLEET_V5_WORKFORCE_INVALID', 'resourceLimits.maxAgents and workforce.maxAgents must agree.');
      if (request.coordination !== undefined && request.workforce.coordination !== undefined
          && stable(request.coordination) !== stable(request.workforce.coordination))
        error('FLEET_V5_WORKFORCE_INVALID', 'coordination and workforce.coordination must agree.');
      require('./fleet-v5-workforce').normalize({ ...request.workforce, rootRole }, { contractId: 'v5-options-preview' });
    }
    if (request.resourceLimits !== undefined) normalizedResourceLimits(request.resourceLimits);
    if (request.coordination !== undefined) assertObject(request.coordination, 'coordination');
    const discovery = { ...request };
    delete discovery.detail;
    const resolved = await capabilities.candidates({ contract: structuredClone(discovery) });
    if (!resolved || !Array.isArray(resolved.candidates))
      error('FLEET_V5_CAPABILITY_RESOLUTION_UNKNOWN', 'The current capability resolver did not provide configuration options.');
    if (resolved.candidates.some(candidate => !candidate || typeof candidate.id !== 'string' || !candidate.configuration
        || typeof candidate.configuration !== 'object' || Array.isArray(candidate.configuration))
        || new Set(resolved.candidates.map(candidate => candidate.id)).size !== resolved.candidates.length)
      error('FLEET_V5_CAPABILITY_RESOLUTION_INVALID', 'The current capability resolver returned malformed or duplicate configuration choices.');
    const candidatesList = allowedSet
      ? resolved.candidates.filter(candidate => typeof candidate.configuration?.computerId !== 'string'
        || allowedSet.has(candidate.configuration.computerId))
      : resolved.candidates;
    const configuredBaselineId = baselineId({ ...resolved, candidates: candidatesList });
    const [accounts, configurations] = await Promise.all([
      knownProviderAccounts(),
      Promise.all(candidatesList.map(async candidate => {
        const eligibility = resolved.eligible ? await resolved.eligible(candidate, discovery) : candidate.supply?.currentlyEligible;
        const supply = operationalSupplyMetadata(candidate.supply);
        return { configuration: structuredClone(candidate.configuration), supply: supply.fields, excludedSupplyFields: supply.excludedFields,
          currentlyEligible: typeof eligibility === 'boolean' ? eligibility : null,
          configuredBaseline: candidate.id === configuredBaselineId };
      }))
    ]);
    const summarizable = candidatesList.filter((_, index) => configurations[index]?.currentlyEligible !== false);
    const answer = { schema: 'ai.toolsenabled/fleet-v5-options/v1',
      baselineConfiguration: structuredClone(candidatesList.find(candidate => candidate.id === configuredBaselineId)?.configuration ?? null),
      baselineConfigured: configuredBaselineId !== null,
      eligibleCandidateCount: configurations.filter(row => row.currentlyEligible === true).length,
      ...(Array.isArray(resolved.providerDefaults) && resolved.providerDefaults.length
        ? { providerDefaults: structuredClone(resolved.providerDefaults) } : {}),
      providers: summarizeProviders(summarizable, accounts) };
    const hasExplicitFilter = Object.keys(discovery).some(key => key !== 'constraints');
    if (request.detail === true || request.detail === undefined && hasExplicitFilter) answer.configurations = configurations;
    return answer;
  }
  // The before view of a contract exactly as the lead supplied it. A reviewer
  // failure is reported as an unavailable review, never as a refusal.
  async function beforeView(contract) {
    try {
      const view = await reviewer(structuredClone(contract));
      if (!view || typeof view !== 'object' || Array.isArray(view)) throw new Error('The reviewer returned no review.');
      return structuredClone(view);
    } catch (cause) {
      return { schema: contractReview.REVIEW_SCHEMA, status: 'unavailable', code: cause?.code || 'FLEET_V5_REVIEW_UNAVAILABLE' };
    }
  }
  function assignmentText(contract, view) {
    try { return contractReview.workText(contract, view); } catch { return contract.objective; }
  }
  // Every retained contract record, in store order. Only submission heads
  // are records: the same namespace also keeps packRecord content-addressed
  // compatibility parts (PART_KEY_PREFIX), whose values are record subtrees
  // with their own spilled children set to null. Decoding such a part as a
  // record misreads a spilled typed rule row as a malformed rule map.
  function records() {
    return store.memoryKeys({ namespace: NAMESPACE, prefix: KEY_PREFIX }).filter(key => key.startsWith(KEY_PREFIX)).map(key => read(key)?.value)
      .filter(value => value && typeof value === 'object' && typeof value.contractId === 'string');
  }
  // Selection and library analyses belong to their own consumers. A plain
  // record read can reuse its persisted review without running either search.
  // Derive metadata only from a record verified against its current parts.
  function readVerifiedMeta(key, field, derive) {
    const row = store.getMemory({ namespace: NAMESPACE, key });
    if (!row) {
      deleteDecodedRecord(key);
      return null;
    }
    const meta = verifiedEvidenceMeta.get(key);
    if (meta && meta.revision === row.revision && meta.valueHash === row.valueHash) {
      if (verifyDepsIncremental(meta)) {
        verifiedEvidenceMeta.delete(key);
        verifiedEvidenceMeta.set(key, meta);
        if (Object.hasOwn(meta.analyses, field)) return meta.analyses[field];
      } else {
        deleteDecodedRecord(key);
      }
    }
    const record = read(key, { metaOnly: true })?.value;
    const current = verifiedEvidenceMeta.get(key);
    if (!current || !record) return null;
    const analysis = derive(record);
    current.analyses[field] = analysis;
    return analysis;
  }
  async function readSelectionObservations({ contract, candidates, source = contract } = {}) {
    if (generation !== 6) return [];
    const evidence = require('./fleet-v6-selection-observations');
    const key = evidence.comparisonKey(source, { automaticModelSelection: isAutomatic });
    if (!key) return [];
    const candidateIds = new Set(candidates.map(candidate => candidate.id || candidate.candidateId));
    const observations = [];
    for (const memKey of store.memoryKeys({ namespace: NAMESPACE, prefix: KEY_PREFIX })) {
      if (!memKey.startsWith(KEY_PREFIX)) continue;
      // This evidence is advisory: it only ranks computers already judged eligible. A
      // retained record this build can no longer re-derive must contribute no observation
      // rather than refuse the caller -- otherwise one unreadable head stops every new
      // contract and graph submission, because submit reaches here through placement.
      // Identity and duplicate checks stay fail-closed in headSelects, where reading a
      // damaged record as "absent" would be wrong.
      let sel;
      try { sel = readVerifiedMeta(memKey, 'selectionMeta', extractSelectionMeta); }
      catch { continue; }
      let savedIdempotencyKey = null;
      if (sel) {
        if (!sel.contractId || !sel.selectedCandidateId || !candidateIds.has(sel.selectedCandidateId)) continue;
        const savedKey = isAutomatic ? sel.comparisonKeyAuto : sel.comparisonKeyManual;
        if (savedKey !== key) continue;
        savedIdempotencyKey = sel.idempotencyKey;
      } else {
        let saved;
        try { saved = read(memKey)?.value; }
        catch { continue; }
        if (!saved || typeof saved !== 'object' || typeof saved.contractId !== 'string') continue;
        if (evidence.comparisonKey(saved.reviewSource?.contract, { automaticModelSelection: isAutomatic }) !== key
            || !candidateIds.has(saved.selectionReceipt?.selectedCandidateId)) continue;
        savedIdempotencyKey = saved.idempotencyKey;
      }
      const stored = read(keyFor(savedIdempotencyKey)), record = structuredClone(stored.value);
      // Refresh this relevant trial directly from native read producers. Do
      // not inspect/review every old contract or dispatch worker lifecycle.
      let view;
      try {
        const job = await control.request({ action: 'job-read', id: record.execution.jobId, view: 'full' });
        const nativeRead = await control.request({ action: 'read', nodeId: record.execution.nodeId, view: 'full' });
        const nativeTask = nativeRead.tasks?.[record.execution.nodeId];
        const usageQuery = { action: 'usage-read', contractId: record.contractId, view: 'full' };
        const usage = await control.request(usageQuery), original = record.ownedExecution?.snapshot;
        const workers = typeof listWorkers === 'function' ? await listWorkers() : nativeRead.workers;
        const execution = { ...record.execution,
          launchId: record.execution.launchId ?? original?.binding?.launchId,
          threadId: record.execution.threadId ?? original?.conversation?.threadId };
        const policyVersion = `policy-sha256:${hash(stable({ policy: record.contract.policy || {},
          constraints: record.contract.constraints || {}, resourceLimits: record.contract.resourceLimits || {} }))}`;
        view = { ...record, execution, operationalObservation: projectOperationalObservation({
          configuration: record.selection, runtimeRevision: record.selection.runtimeRevision, policyVersion,
          job, workers, contractId: record.contractId, usage, usageQuery,
          verification: nativeTask?.verification, taskRevision: nativeTask?.taskRevision,
          verificationTaskRevision: nativeTask?.verification ? nativeTask.taskRevision : undefined }) };
        evidence.retain(view, { job, nativeRead, nativeTask, usage }, { automaticModelSelection: isAutomatic });
      } catch (cause) {
        view = { ...record, selectionEvidenceCurrent: { status: 'unknown', reason: 'native-evidence-read-unavailable', code: cause.code || 'FLEET_V6_OBSERVATION_UNKNOWN' } };
      }
      record.selectionEvidenceCurrent = view.selectionEvidenceCurrent;
      if (view.selectionEvidence) record.selectionEvidence = view.selectionEvidence;
      if (stable(record) !== stable(stored.value)) {
        record.revision += 1; record.updatedAt = now(); save(record, stored.revision);
      }
      const observation = evidence.row(record, source, candidates, { automaticModelSelection: isAutomatic });
      if (observation) observations.push(observation);
    }
    return observations;
  }
  // The snippet library: built-ins and lead bundles from every retained
  // contract, with the jobs that used each exact bundle and the ambiguity
  // events attributed to it; events on prose count as uncomposed.
  function libraryStats() {
    const memGen = currentMemoryGen();
    const extGen = currentExternalGen();
    const inProcSeq = currentInProcSeq();
    if (cachedLibraryStats && memGen !== null && extGen !== null && inProcSeq !== null
        && cachedLibraryStats.memGen === memGen && cachedLibraryStats.extGen === extGen
        && cachedLibraryStats.inProcSeq === inProcSeq) {
      return cachedLibraryStats.value;
    }
    const bundles = new Map();
    const add = (bundle, sha256, source) => {
      const key = `${bundle.id}@${sha256}`;
      if (!bundles.has(key)) bundles.set(key, { bundle, sha256, source, jobs: 0, events: 0 });
      return bundles.get(key);
    };
    for (const row of catalogLib.catalogBundles()) add(row.bundle, row.sha256, row.source);
    const uncomposed = { jobs: 0, units: 0, events: 0 };
    for (const key of store.memoryKeys({ namespace: NAMESPACE, prefix: KEY_PREFIX })) {
      if (!key.startsWith(KEY_PREFIX)) continue;
      const contrib = readVerifiedMeta(key, 'libraryContrib', extractLibraryContribution);
      if (contrib) {
        for (const row of contrib.catalogRows) add(row.bundle, row.sha256, row.source);
        for (const usedKey of contrib.usedKeys) {
          const entry = bundles.get(usedKey);
          if (entry) entry.jobs += 1;
        }
        if (contrib.inferred) { uncomposed.jobs += 1; uncomposed.units += contrib.inferred; }
        for (const row of contrib.eventRows) {
          for (const bk of row.bundleKeys) { const entry = bundles.get(bk); if (entry) entry.events += 1; }
          if (row.uncomposed) uncomposed.events += 1;
        }
        continue;
      }
      const record = read(key)?.value;
      if (!record || typeof record !== 'object' || typeof record.contractId !== 'string') continue;
      if (Array.isArray(record.contract?.catalog) && record.contract?.compose !== undefined)
        for (const row of catalogLib.catalogBundles(record.contract.catalog)) add(row.bundle, row.sha256, row.source);
      for (const used of record.composition?.bundles || []) {
        const entry = bundles.get(`${used.id}@${used.sha256}`);
        if (entry) entry.jobs += 1;
      }
      const composedIds = new Set((record.composition?.checklist || []).map(row => row.requirementId));
      const inferred = (record.review?.before?.units || []).filter(unit => !composedIds.has(unit.id)).length;
      if (inferred) { uncomposed.jobs += 1; uncomposed.units += inferred; }
      for (const row of contractReview.attributeEvents(record.review?.before, record.review?.events, record.composition)) {
        for (const bundle of row.bundles) { const entry = bundles.get(`${bundle.bundleId}@${bundle.sha256}`); if (entry) entry.events += 1; }
        if (row.uncomposed) uncomposed.events += 1;
      }
    }
    const value = { bundles, uncomposed };
    const memGenAfter = currentMemoryGen();
    const extGenAfter = currentExternalGen();
    const inProcSeqAfter = currentInProcSeq();
    if (memGenAfter !== null && extGenAfter !== null && inProcSeqAfter !== null
        && memGenAfter === memGen && extGenAfter === extGen && inProcSeqAfter === inProcSeq) {
      cachedLibraryStats = { memGen: memGenAfter, extGen: extGenAfter, inProcSeq: inProcSeqAfter, value };
    }
    return value;
  }
  async function library({ search, label } = {}) {
    for (const [field, value] of [['search', search], ['label', label]])
      if (value !== undefined && typeof value !== 'string') error('FLEET_V5_LIBRARY_INVALID', `${field} must be text when supplied.`);
    const query = String(search || '').trim().toLowerCase();
    const category = String(label || '').trim().toLowerCase();
    const stats = libraryStats();
    const rows = [...stats.bundles.values()].filter(({ bundle }) => {
      const labels = Array.isArray(bundle.labels) ? bundle.labels.filter(item => typeof item === 'string') : [];
      if (category && !labels.some(item => item.trim().toLowerCase() === category)) return false;
      return !query || [bundle.id, bundle.text, ...labels].some(value => typeof value === 'string' && value.toLowerCase().includes(query));
    }).sort((a, b) => a.bundle.id.localeCompare(b.bundle.id) || (a.source === b.source ? 0 : a.source === 'builtin' ? -1 : 1)
      || a.sha256.localeCompare(b.sha256));
    return { format: 'fleet-v5-contract-library', version: 1,
      bundles: rows.map(({ bundle, sha256, source, jobs, events }) => ({ id: bundle.id, version: bundle.version, sha256,
        kind: bundle.kind, role: bundle.role || 'node', labels: Array.isArray(bundle.labels) ? [...bundle.labels] : [], text: bundle.text,
        parameters: structuredClone(bundle.parameters || {}), parameterSchema: structuredClone(bundle.parameterSchema || {}),
        semantics: structuredClone(bundle.semantics || { kind: 'prompt' }), source, jobs, events })),
      uncomposed: { ...stats.uncomposed } };
  }
  async function review({ contract } = {}, caller = undefined, internal = null) {
    assertObject(contract, 'contract');
    const view = await beforeView(contract);
    try { const compiled = compiledComposition(contract); const checks = [...(normalizedRequirements(composedWork(contract, compiled).contract).checks || []), ...(compiled?.tasks || []).flatMap(task => task.checks)]; view.completion = contractReview.completionSummary([...new Map(checks.map(check => [check.id, check])).values()], 'unknown'); } catch { /* Draft review stays nonblocking. */ }
    // The absence gate runs here, before any worker is prepared, so a check
    // that passes on an empty or omitted workspace is visible on the draft.
    // In Max-Ship mode, draft review stays nonblocking (feedback-only after submit).
    // Review still stores nothing and still does not refuse the contract.
    // Submit is what refuses, unless a waiver for that check and digest exists.
    try {
      const reviewScope = internal?.stamped || effortOriginFor(caller)?.stamped || null;
      const maxShipReview = maxShipJob(reviewScope);
      const absence = await reviewAbsence(contract, { maxShip: maxShipReview });
      if (absence) view.determinacy = absence;
    } catch { /* Draft review stays nonblocking. */ }
    view.fixes = contractReview.authoringFixes(contract, view);
    if (contract.compose === undefined) return view;
    const compiled = catalogLib.compileContract({ catalog: contract.catalog, compose: contract.compose });
    const stats = compiled.status === 'compiled' ? libraryStats() : null;
    return { ...view, library: compiled.bundles.map(bundle => {
      const entry = stats.bundles.get(`${bundle.id}@${bundle.sha256}`);
      return { id: bundle.id, version: bundle.version, sha256: bundle.sha256, jobs: entry?.jobs || 0, events: entry?.events || 0 };
    }) };
  }
  // Side-effect-free validation used by graph submission to inspect every
  // node's complete V5 shape before the first preparation can occur.
  async function preflight({ contract, idempotencyKey } = {}, caller, internal = null) {
    assertObject(contract, 'contract');
    if (isAutomatic) {
      contract = structuredClone(contract);
      for (const key of ['provider','model','vendorEffort']) delete contract[key];
      if (contract.constraints) delete contract.constraints.candidateIds;
      contract.policy = automaticPolicy();
    }
    if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(idempotencyKey))
      error('FLEET_V5_IDEMPOTENCY_KEY_INVALID', 'A stable idempotencyKey is required.');
    if (typeof contract.objective !== 'string' || !contract.objective.trim()) error('FLEET_V5_CONTRACT_INVALID', 'objective and authorized scope are required.');
    const scope = normalizeScope(contract.scope);
    const authorizedWorkspace = scope.folder === null ? null : typeof authorizeWorkspace === 'function' ? await authorizeWorkspace(scope.folder) : null;
    if (scope.folder !== null && (!authorizedWorkspace || authorizedWorkspace !== scope.folder)) error('FLEET_V5_WORKSPACE_REFUSED', 'The requested workspace is not the exact current native workspace authorized by Fleet.');
    for (const field of ['computerId', 'provider', 'model', 'productEffort', 'userEffort', 'vendorEffort'])
      if (contract[field] !== undefined && (typeof contract[field] !== 'string' || !contract[field].trim())) error('FLEET_V5_CONTRACT_INVALID', `${field} must be nonempty text when supplied.`);
    if (contract.productEffort !== undefined && contract.userEffort !== undefined && contract.productEffort !== contract.userEffort)
      error('FLEET_V5_EFFORT_CONFLICT', 'productEffort and its userEffort alias must agree.');
    const supportedFields = new Set(['objective', 'scope', 'rules', 'inputs', 'outputs', 'checks', 'definitionOfDone', 'requirements', 'computerId', 'workforce', 'role', 'roles', 'coordination',
      'provider', 'model', 'modelPolicy', 'taint', 'productEffort', 'userEffort', 'vendorEffort', 'resourceLimits', 'constraints', 'policy', 'expectedControlRevision', 'expectations', 'variance', 'determinacy', 'compose', 'ownerDecisionClasses', ...(contract.compose !== undefined ? ['catalog', 'reviews'] : [])]);
    const unsupported = Object.keys(contract).filter(key => !supportedFields.has(key));
    if (unsupported.length) error('FLEET_V5_CONTRACT_FIELD_UNSUPPORTED', `Fleet V5 does not accept these contract fields: ${unsupported.join(', ')}.`);
    if (contract.expectedControlRevision !== undefined && (!Number.isSafeInteger(contract.expectedControlRevision) || contract.expectedControlRevision < 0)) error('FLEET_V5_CONTRACT_INVALID', 'expectedControlRevision must be a nonnegative whole Fleet revision when supplied.');
    validateReviewFields(contract);
    const rules = validateRules(contract.rules), compiled = compiledComposition(contract), work = composedWork(contract, compiled);
    assertTaskPermissions(contract, compiled);
    const requirements = normalizedRequirements(work.contract, authorizedWorkspace);
    if (!(requirements.outputs || []).length && !(requirements.checks || []).length && !contract.definitionOfDone && !compiled)
      error('FLEET_V5_CONTRACT_INVALID', 'Supply at least one definition-of-done output or check before any worker can be prepared. Next: add compose: [{"use":"tests-pass","params":{"runner":"npm test"}}] (or "file-exists" / "scope-only" / "no-secrets"), checks: [{"id":"verify","description":"...","command":"..."}], or outputs: [{"id":"out","description":"..."}].');
    const resourceLimits = normalizedResourceLimits(contract.resourceLimits || {});
    if (contract.workforce !== undefined) {
      const rootRole = contract.role ?? contract.workforce.rootRole ?? contract.roles?.[0] ?? 'worker';
      require('./fleet-v5-workforce').normalize({ ...contract.workforce, rootRole }, { contractId: `fc_${hash(idempotencyKey).slice(0, 32)}` });
      if (contract.resourceLimits?.maxAgents !== undefined && contract.resourceLimits.maxAgents !== contract.workforce.maxAgents) error('FLEET_V5_WORKFORCE_INVALID', 'resourceLimits.maxAgents and workforce.maxAgents must agree.');
    }
    if (contract.constraints !== undefined) assertObject(contract.constraints, 'constraints');
    if (contract.policy !== undefined) assertObject(contract.policy, 'policy');
    if (contract.modelPolicy !== undefined && !['frontier', 'local', 'mixed', 'turbo'].includes(String(contract.modelPolicy).trim().toLowerCase())) {
      error('FLEET_V5_CONTRACT_INVALID', 'modelPolicy must be frontier, local, mixed, or turbo when supplied.');
    }
    if (contract.taint !== undefined) assertObject(contract.taint, 'taint');
    const writtenContract = ownerDecisions.applyOwnerDecisionClasses({ ...structuredClone(contract), scope: structuredClone(contract.scope), rules, requirements, resourceLimits });
    const preflightOrigin = originOf(internal, caller);
    const effortResolved = resolveEffort({ contract, requirements, compiled, stamped: preflightOrigin?.stamped || null, leadTurn: preflightOrigin?.leadTurn === true });
    const normalizedContract = withResolvedEffort(writtenContract, effortResolved);
    const effortWidth = effortWidthOf(effortResolved);
    await beforeView(contract);
    const initialControl = await control.request({ action: 'read', view: 'compact' });
    currentControlRevision(initialControl, contract.expectedControlRevision, 'submission');
    const candidates = await capabilities.candidates({ contract: normalizedContract, observationSource: structuredClone(contract), automaticModelSelection: isAutomatic, effortWidth });
    if (!candidates || !Array.isArray(candidates.candidates) || !Array.isArray(candidates.observations)) error('FLEET_V5_CAPABILITY_RESOLUTION_UNKNOWN', 'The current capability resolver did not provide candidates and observations.');
    const policy = assertBaseline(candidates, contract.policy || {});
    const constraints = { ...(contract.constraints || {}), ...(resourceLimits.maxAgents === undefined ? {} : {
      maxAgents: Math.min(contract.constraints?.maxAgents ?? resourceLimits.maxAgents, resourceLimits.maxAgents) }) };
    const preflightProfile = preflightOrigin?.stamped?.fxSelectionProfile
      || (preflightOrigin?.stamped?.fleetLevel === 'max' ? 'speed-first' : undefined);
    const picked = selector({ task: { objective: contract.objective, scope: scope.prompt, productEffort: normalizedContract.productEffort,
      userEffort: normalizedContract.userEffort, provider: contract.provider, model: contract.model, computerId: contract.computerId,
      vendorEffort: contract.vendorEffort, resourceLimits, constraints,
      ...(preflightProfile ? { fxSelectionProfile: preflightProfile } : {}),
      automaticModelSelection: isAutomatic }, policy, candidates: candidates.candidates,
      observations: candidates.observations, eligible: candidates.eligible });
    const enforceableMaximum = Number.isSafeInteger(picked.selection.maxAgents) ? picked.selection.maxAgents
      : Number.isSafeInteger(picked.selection.workforce?.maxAgents) ? picked.selection.workforce.maxAgents
        : Number.isSafeInteger(picked.selection.agentCount) ? picked.selection.agentCount : null;
    if (resourceLimits.maxAgents !== undefined && (enforceableMaximum === null || enforceableMaximum > resourceLimits.maxAgents))
      error('FLEET_V5_RESOURCE_LIMIT_UNSATISFIED', 'The selected complete setup exceeds resourceLimits.maxAgents; no worker was prepared.');
    return { status: 'preflighted', idempotencyKey, contract: normalizedContract, candidateCount: candidates.candidates.length,
      selection: structuredClone(picked.selection), controlRevision: initialControl.revision };
  }
  async function submit({ contract, idempotencyKey } = {}, caller, internal = null) {
    assertObject(contract, 'contract');
    if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(idempotencyKey))
      error('FLEET_V5_IDEMPOTENCY_KEY_INVALID', 'A stable idempotencyKey is required.');
    if (typeof contract.objective !== 'string' || !contract.objective.trim())
      error('FLEET_V5_CONTRACT_INVALID', 'objective and authorized scope are required.');
    enforceWholeGoalGate([contract], caller, internal);
    const scope = normalizeScope(contract.scope);
    let authorizedWorkspace = scope.folder === null ? null
      : typeof authorizeWorkspace === 'function' ? await authorizeWorkspace(scope.folder) : null;
    if (!authorizedWorkspace && scope.folder !== null && internal?.capacityRetry === true
        && internal.authorizedWorkspace === scope.folder) {
      try {
        const nodeFs = require('node:fs');
        if (nodeFs.realpathSync(scope.folder) === scope.folder && nodeFs.statSync(scope.folder).isDirectory()
            && !require('./sealed-release-guard').insideSealedRelease(scope.folder, { stateRoot: identity?.stateRoot })) {
          authorizedWorkspace = scope.folder;
        }
      } catch { authorizedWorkspace = null; }
    }
    if (scope.folder !== null && (!authorizedWorkspace || authorizedWorkspace !== scope.folder))
      error('FLEET_V5_WORKSPACE_REFUSED', 'The requested workspace is not the exact current native workspace authorized by Fleet.');
    for (const field of ['computerId', 'provider', 'model', 'productEffort', 'userEffort', 'vendorEffort'])
      if (contract[field] !== undefined && (typeof contract[field] !== 'string' || !contract[field].trim())) error('FLEET_V5_CONTRACT_INVALID', `${field} must be nonempty text when supplied.`);
    if (contract.productEffort !== undefined && contract.userEffort !== undefined
        && contract.productEffort !== contract.userEffort)
      error('FLEET_V5_EFFORT_CONFLICT', 'productEffort and its userEffort alias must agree.');
    const supportedFields = new Set(['objective', 'scope', 'rules', 'inputs', 'outputs', 'checks', 'definitionOfDone', 'requirements',
      'computerId', 'workforce', 'role', 'roles', 'coordination',
      'provider', 'model', 'modelPolicy', 'taint', 'productEffort', 'userEffort', 'vendorEffort', 'resourceLimits', 'constraints', 'policy', 'expectedControlRevision',
      'expectations', 'variance', 'determinacy', 'compose', 'ownerDecisionClasses', ...(contract.compose !== undefined ? ['catalog', 'reviews'] : [])]);
    const unsupportedFields = Object.keys(contract).filter(key => !supportedFields.has(key));
    if (unsupportedFields.length) error('FLEET_V5_CONTRACT_FIELD_UNSUPPORTED', `Fleet V5 does not accept these contract fields: ${unsupportedFields.join(', ')}.`);
    if (contract.expectedControlRevision !== undefined && (!Number.isSafeInteger(contract.expectedControlRevision) || contract.expectedControlRevision < 0))
      error('FLEET_V5_CONTRACT_INVALID', 'expectedControlRevision must be a nonnegative whole Fleet revision when supplied.');
    validateReviewFields(contract);
    const rules = validateRules(contract.rules);
    const compiled = compiledComposition(contract);
    assertTaskPermissions(contract, compiled);
    const work = composedWork(contract, compiled);
    const requirements = normalizedRequirements(work.contract, authorizedWorkspace);
    if (!(requirements.outputs || []).length && !(requirements.checks || []).length && !contract.definitionOfDone && !compiled)
      error('FLEET_V5_CONTRACT_INVALID', 'Supply at least one definition-of-done output or check before any worker can be prepared. Next: add compose: [{"use":"tests-pass","params":{"runner":"npm test"}}] (or "file-exists" / "scope-only" / "no-secrets"), checks: [{"id":"verify","description":"...","command":"..."}], or outputs: [{"id":"out","description":"..."}].');
    const resourceLimits = normalizedResourceLimits(contract.resourceLimits || {});
    if (contract.workforce !== undefined) {
      const rootRole = contract.role ?? contract.workforce.rootRole ?? contract.roles?.[0] ?? 'worker';
      require('./fleet-v5-workforce').normalize({ ...contract.workforce, rootRole }, { contractId: `fc_${hash(idempotencyKey).slice(0, 32)}` });
      if (contract.resourceLimits?.maxAgents !== undefined && contract.resourceLimits.maxAgents !== contract.workforce.maxAgents)
        error('FLEET_V5_WORKFORCE_INVALID', 'resourceLimits.maxAgents and workforce.maxAgents must agree.');
    }
    if (contract.constraints !== undefined) assertObject(contract.constraints, 'constraints');
    if (contract.policy !== undefined) assertObject(contract.policy, 'policy');
    if (contract.modelPolicy !== undefined && !['frontier', 'local', 'mixed', 'turbo'].includes(String(contract.modelPolicy).trim().toLowerCase())) {
      error('FLEET_V5_CONTRACT_INVALID', 'modelPolicy must be frontier, local, mixed, or turbo when supplied.');
    }
    if (contract.taint !== undefined) assertObject(contract.taint, 'taint');
    let normalizedPins = null;
    let effectiveContract = contract;
    if (isAutomatic) {
      const pins = {};
      if (contract.policy !== undefined) pins.policy = structuredClone(contract.policy);
      effectiveContract = structuredClone(contract);
      effectiveContract.policy = automaticPolicy();
      for (const field of ['provider', 'model', 'vendorEffort']) {
        if (contract[field] !== undefined) pins[field] = contract[field];
      }
      if (contract.configuration?.provider !== undefined) pins['configuration.provider'] = contract.configuration.provider;
      if (contract.configuration?.model !== undefined) pins['configuration.model'] = contract.configuration.model;
      if (contract.configuration?.vendorEffort !== undefined) pins['configuration.vendorEffort'] = contract.configuration.vendorEffort;
      if (contract.policy?.baselineCandidateId !== undefined) pins['policy.baselineCandidateId'] = contract.policy.baselineCandidateId;
      if (contract.policy?.baselineConfiguration !== undefined) pins['policy.baselineConfiguration'] = contract.policy.baselineConfiguration;
      if (contract.constraints?.candidateIds !== undefined) pins['constraints.candidateIds'] = contract.constraints.candidateIds;
      const isLocalOnlyContract = ['local', 'turbo'].includes(String(contract.modelPolicy || '').trim().toLowerCase());
      if (Object.keys(pins).length > 0) {
        normalizedPins = Object.freeze(pins);
        if (!isLocalOnlyContract || effectiveContract.provider === 'local') {
          delete effectiveContract.provider;
        }
        if (!isLocalOnlyContract) {
          delete effectiveContract.model;
        }
        delete effectiveContract.vendorEffort;
        if (effectiveContract.configuration) {
          if (!isLocalOnlyContract || effectiveContract.configuration.provider === 'local') {
            delete effectiveContract.configuration.provider;
          }
          if (!isLocalOnlyContract) {
            delete effectiveContract.configuration.model;
          }
          delete effectiveContract.configuration.vendorEffort;
        }
        if (effectiveContract.policy) {
          delete effectiveContract.policy.baselineCandidateId;
          delete effectiveContract.policy.baselineConfiguration;
        }
        if (effectiveContract.constraints) {
          delete effectiveContract.constraints.candidateIds;
        }
      }
    }
    const writtenContract = ownerDecisions.applyOwnerDecisionClasses({ ...structuredClone(effectiveContract), scope: structuredClone(contract.scope), rules, requirements, resourceLimits });
    // The submission identity is what was written. The request's facts are not part of it, so a replay of the same
    // key is the same job whatever turn replays it.
    const { expectedControlRevision: _controlPrecondition, ...taskContract } = writtenContract;
    const inputDigest = contractDigest(taskContract);
    const key = keyFor(idempotencyKey);
    const previous = read(key);
    // Code puts the request's choice on the job; the lead does not. `internal` is passed only by this runtime's
    // own graph scheduler and router, which took the origin when the lead's call arrived.
    const submitOrigin = originOf(internal, caller);
    const effortResolved = resolveEffort({ contract: effectiveContract, requirements, compiled,
      stamped: submitOrigin?.stamped || null, leadTurn: submitOrigin?.leadTurn === true, previous: previous?.value });
    const normalizedContract = withResolvedEffort(writtenContract, effortResolved);
    const effortWidth = effortWidthOf(effortResolved);
    if (previous) {
      const saved = previous.value;
      if (saved.inputDigest !== inputDigest) error('FLEET_V5_IDEMPOTENCY_CONFLICT', 'The idempotency key is already bound to a different contract.');
      const savedReview = saved.review?.before ? { review: structuredClone(saved.review.before) } : {};
      if (saved.status === 'preparing') return { disposition: 'unknown', contract: recordView(saved), reason: 'previous-prepare-outcome-unknown', ...savedReview };
      if (!waitingCapacity(saved)) return { disposition: 'replay', contract: recordView(saved), ...savedReview };
    } else if (waitingKnown !== false) {
      // Older capacity-waiting submits take a freed slot before this one.
      await admitWaiting().catch(() => {});
    }
    const reusingPrepared = Boolean(previous && waitingPreFirstTurnResume(previous.value));
    const before = previous?.value?.review?.before
      ? structuredClone(previous.value.review.before)
      : await beforeView(isAutomatic ? effectiveContract : contract);
    let picked = null;
    let contractId;
    let record;
    let submitDeterminacyFeedback = null;
    if (reusingPrepared) {
      const saved = previous.value;
      contractId = saved.contractId;
      record = {
        ...structuredClone(saved),
        revision: saved.revision + 1,
        status: 'assigned',
        execution: { ...saved.execution, status: 'assigned' },
        operation: { kind: 'submit', status: 'pending' },
        capacityAttempts: [...(saved.capacityAttempts || []),
          { revision: saved.revision, at: saved.updatedAt, admission: saved.operation.admission }],
        updatedAt: now(),
      };
    } else {
    const initialControl = await control.request({ action: 'read', view: 'compact' });
    currentControlRevision(initialControl, contract.expectedControlRevision, 'submission');
    const allowOffloadFrontierFallback = String(effectiveContract.policy?.offloadFallback || contract.policy?.offloadFallback || '').trim().toLowerCase() === 'frontier';
    const cleanPolicyInput = effectiveContract.policy && Object.hasOwn(effectiveContract.policy, 'offloadFallback')
      ? (() => { const { offloadFallback: _of, ...rest } = effectiveContract.policy; return rest; })()
      : (effectiveContract.policy || {});
    let resolved = await capabilities.candidates({ contract: normalizedContract, observationSource: structuredClone(effectiveContract), automaticModelSelection: isAutomatic, effortWidth });
    if (!resolved || !Array.isArray(resolved.candidates) || !Array.isArray(resolved.observations))
      error('FLEET_V5_CAPABILITY_RESOLUTION_UNKNOWN', 'The current capability resolver did not provide candidates and observations.');
    const hasEligible = (r) => Array.isArray(r?.candidates) && r.candidates.some((c) => (r.eligible ? r.eligible(c) === true : true));
    let usedOffloadFrontierFallback = false;
    if (allowOffloadFrontierFallback && ['local', 'turbo'].includes(String(normalizedContract.modelPolicy || '').trim().toLowerCase()) && !hasEligible(resolved)) {
      const fallbackContract = { ...normalizedContract };
      delete fallbackContract.modelPolicy;
      delete fallbackContract.provider;
      delete fallbackContract.model;
      const fallbackObs = { ...structuredClone(effectiveContract) };
      delete fallbackObs.modelPolicy;
      delete fallbackObs.provider;
      delete fallbackObs.model;
      const fb = await capabilities.candidates({ contract: fallbackContract, observationSource: fallbackObs, automaticModelSelection: isAutomatic, effortWidth });
      if (fb && Array.isArray(fb.candidates) && Array.isArray(fb.observations) && hasEligible(fb)) {
        resolved = fb;
        usedOffloadFrontierFallback = true;
      }
    }
    const policy = assertBaseline(resolved, cleanPolicyInput);
    const constraints = { ...(effectiveContract.constraints || {}), ...(resourceLimits.maxAgents === undefined ? {} : {
      maxAgents: Math.min(effectiveContract.constraints?.maxAgents ?? resourceLimits.maxAgents, resourceLimits.maxAgents) }) };
    const submitProfile = submitOrigin?.stamped?.fxSelectionProfile
      || (submitOrigin?.stamped?.fleetLevel === 'max' ? 'speed-first' : undefined);
    const selectorProvider = usedOffloadFrontierFallback ? undefined : effectiveContract.provider;
    const selectorModel = usedOffloadFrontierFallback ? undefined : effectiveContract.model;
    const selectorPins = usedOffloadFrontierFallback ? undefined : normalizedPins;
    picked = selector({ task: { objective: effectiveContract.objective, scope: scope.prompt, productEffort: normalizedContract.productEffort,
      userEffort: normalizedContract.userEffort, provider: selectorProvider, model: selectorModel, computerId: effectiveContract.computerId,
      vendorEffort: effectiveContract.vendorEffort,
      resourceLimits, constraints,
      ...(submitProfile ? { fxSelectionProfile: submitProfile } : {}),
      ...(selectorPins ? { normalizedPins: selectorPins } : {}),
      automaticModelSelection: isAutomatic },
      policy, candidates: resolved.candidates, observations: resolved.observations,
      eligible: resolved.eligible });
    const enforceableMaximum = Number.isSafeInteger(picked.selection.maxAgents) ? picked.selection.maxAgents
      : Number.isSafeInteger(picked.selection.workforce?.maxAgents) ? picked.selection.workforce.maxAgents
        : Number.isSafeInteger(picked.selection.agentCount) ? picked.selection.agentCount : null;
    if (resourceLimits.maxAgents !== undefined && (enforceableMaximum === null
        || enforceableMaximum > resourceLimits.maxAgents))
      error('FLEET_V5_RESOURCE_LIMIT_UNSATISFIED', 'The selected complete setup exceeds resourceLimits.maxAgents; no worker was prepared.');
    contractId = `fc_${hash(idempotencyKey).slice(0, 32)}`;
    // Judge the completion commands against an empty and an omitted workspace
    // before a worker is prepared. A command that passes on either mutant
    // refuses the submit unless that check id and this digest were waived.
    // The same digest is reused on inspect, amend and resubmit when the
    // commands, task text and inputs are unchanged.
    // Max-Ship (the person's mode, stamped by the hosting application; maxShipJob) is judged after admission, off
    // the submit path, and never refused (judgeAbsenceLater, determinacyFeedbackFor). Its submit uses a judgement
    // already made for the same digest: its waiting record's own on a capacity retry, or a finished run.
    noteAdmissionActivity();
    const gateRecord = { contract: normalizedContract, amendments: [] };
    const maxShipSubmit = maxShipJob(effortResolved);
    let seededDeterminacy = null;
    let pendingDeterminacy = null;
    if (maxShipSubmit) {
      const priorGate = previous?.value?.determinacy?.run?.status ? previous.value.determinacy : null;
      const sameDigest = priorGate && declaredFolder(normalizedContract)
        && priorGate.digest === determinacyLib.gateDigest(gateMaterial(gateRecord));
      seededDeterminacy = (sameDigest ? priorGate : null) || judgedAbsence(gateRecord);
      if (!seededDeterminacy) pendingDeterminacy = judgeAbsenceLater(gateRecord);
    } else seededDeterminacy = await computeDeterminacy(gateRecord);
    const submitWaivers = waiversFor(gateRecord, seededDeterminacy);
    const submitFailures = failingGateRows(gateRecord, seededDeterminacy, submitWaivers);
    if (submitFailures.length && !maxShipSubmit) refuseDeterminacy('submit', submitFailures, seededDeterminacy.digest);
    submitDeterminacyFeedback = maxShipSubmit ? determinacyFeedbackFor(submitFailures, seededDeterminacy, pendingDeterminacy) : null;
    record = { schema: 'ai.toolsenabled/fleet-v5-contract/v1', contractId, idempotencyKey, inputDigest,
      ...submittedOwnership(caller, internal),
      revision: 1, intentRevision: 1, status: 'preparing', contract: normalizedContract, ...effortRecordFields(effortResolved), amendments: [], selection: picked.selection,
      checkIdentityHistory: checkIdentityHistory(new Map((requirements.checks || []).map(check => [check.id, check]))),
      selectionReceipt: picked.receipt, execution: { jobId: contractId, nodeId: null, status: 'preparing' }, reportedOutcome: { status: 'unknown' },
      checkedOutcome: { status: 'unknown' }, operation: { kind: 'submit', status: 'pending' },
      ...(seededDeterminacy ? { determinacy: seededDeterminacy } : {}),
      ...(submitWaivers.length ? { determinacyWaivers: submitWaivers } : {}),
      ...(submitDeterminacyFeedback ? { determinacyFeedback: submitDeterminacyFeedback } : {}),
      review: { before, events: [] }, ...(reviewer===contractReview.reviewContract && typeof before.contractDigest==='string' ? {reviewSource:{version:1,contract:structuredClone(isAutomatic ? effectiveContract : contract)}} : {}), ...(compiled ? { composition: { promptSha256: compiled.promptSha256,
        compositionSha256: compiled.compositionSha256, checklist: compiled.checklist, bundles: compiled.bundles,
        ...(compiled.tasks.length ? { tasks: compiled.tasks.map((task, index) => ({ requirementId: task.requirementId,
          bundleId: task.bundleId, item: index + 1, checks: task.checks.map(check => check.id) })) } : {}) } } : {}),
      createdAt: now(), updatedAt: now() };
    if (previous) {
      // Re-admit only a positively refused preparation. CAS claims this exact
      // waiting revision; a racing retry/cancel wins without a second effect.
      record = { ...record, revision: previous.value.revision + 1,
        intentRevision: previous.value.intentRevision, createdAt: previous.value.createdAt,
        ...(previous.value.ownedExecution ? { ownedExecution: previous.value.ownedExecution } : {}),
        capacityAttempts: [...(previous.value.capacityAttempts || []),
          { revision: previous.value.revision, at: previous.value.updatedAt, admission: previous.value.operation.admission }] };
    }
    if (seededDeterminacy) paintDeterminacy(record);
    }
    try { save(record, previous?.value.revision || 0); }
    catch (cause) {
      const raced = read(key)?.value;
      if (raced?.inputDigest === inputDigest)
        return { disposition: raced.status === 'preparing' || (raced.status === 'assigned' && raced.operation?.status === 'pending') ? 'unknown' : 'replay', contract: recordView(raced), reason: 'concurrent-idempotent-submission',
          ...(raced.review?.before ? { review: structuredClone(raced.review.before) } : {}) };
      if (cause.code === 'MEMORY_SECRET_REJECTED') {
        const refusal = Object.assign(new Error('Selection metadata persistence was refused before worker preparation.'), { code: cause.code,
          preEffectReceipt: { schema: 'ai.toolsenabled/fleet-v5-pre-effect-refusal/v1', phase: 'selection-persistence-before-preparation',
            idempotencyKey, contractId, inputDigest, effect: 'none' } });
        throw refusal;
      }
      throw cause;
    }
    let storeRevision = record.revision;
    let preparationPending = !reusingPrepared;
    let resumeBeforeFirstTurn = false;
    let mutationMayHaveOccurred = false;
    try {
      mutationMayHaveOccurred = true;
      requestScopes.rememberScope(contractId, effortResolved);
      let applied;
      let execution;
      if (reusingPrepared) {
        applied = { nodeId: record.execution.nodeId, prepared: true, eligible: true, configuration: record.selection };
        const currentControl = await control.request({ action: 'read', view: 'compact' });
        execution = { revision: currentControl.revision };
      } else {
        applied = await capabilities.apply({ configuration: picked.selection, contract: normalizedContract,
          candidateId: picked.receipt.selectedCandidateId, contractId, effortWidth });
        preparationPending = false;
        const afterPreparation = read(key)?.value;
        if (afterPreparation?.operation?.placementFenced === true) {
          if (applied?.prepared === true && typeof applied.nodeId === 'string') {
            const retained = { ...afterPreparation, revision: afterPreparation.revision + 1,
              operation: { ...afterPreparation.operation, latePreparation: { nodeId: applied.nodeId, prepared: true, jobCreated: false, resumeDispatched: false } } };
            save(retained, afterPreparation.revision);
            return { disposition: 'cancelled', contract: recordView(retained), execution: retained.operation.receipt };
          }
          return { disposition: 'cancelled', contract: recordView(afterPreparation), execution: afterPreparation.operation.receipt };
        }
        if (applied?.eligible === false) error('FLEET_V5_PREPARATION_REFUSED', 'The current capability resolver refused this configuration before preparation.');
        if (!applied || applied.eligible !== true || !applied.configuration || applied.prepared !== true || typeof applied.nodeId !== 'string' || !applied.nodeId)
          error('FLEET_V5_PREPARATION_UNKNOWN', 'The resolver did not return a positively confirmed prepared worker identity and complete configuration.');
        record = { ...record, revision: record.revision + 1, status: 'prepared', selection: applied.configuration,
          execution: { ...record.execution, nodeId: applied.nodeId, status: 'prepared' }, updatedAt: now() };
        save(record, storeRevision); storeRevision += 1;
        if (stable(applied.configuration) !== stable(picked.selection))
          error('FLEET_V5_CONFIGURATION_CHANGED', 'The capability resolver applied a configuration different from the selected candidate.');
        // SUBMISSIONS SIDE BY SIDE (2026-11-19, compute-c fleet-load). Another contract's submission or a
        // running worker's report can move the global control revision between this read and the job
        // write. Measured on the family executor: 3 of 6 simultaneous submissions stopped here as
        // FLEET_CONTROL_STALE_REVISION and stayed prepared/unknown, never started and not cancellable.
        // That refusal is certain -- the control wrote nothing -- so read again and retry, bounded.
        // Any other failure (including an uncertain one) is never repeated.
        const jobItems = compiled?.tasks.length ? taskWorkItems(contract, compiled, before, requirements, roleLookup)
          : [{ text: assignmentText(work.contract, before), requirements: { ...requirements,
            ...(requirements.inputs ? { inputs: requirements.inputs } : {}), ...(requirements.outputs ? { outputs: requirements.outputs } : {}),
            ...(requirements.checks ? { checks: requirements.checks } : {}) } }];
        for (let attempt = 1; ; attempt += 1) {
          const currentControl = await control.request({ action: 'read', view: 'compact' });
          try {
            execution = await control.request({ action: 'job', id: contractId, nodeId: applied.nodeId, workItems: jobItems,
              expectedRevision: currentControl.revision, ...(work.rules ? { rules: work.rules } : {}) });
            break;
          } catch (cause) {
            if (cause?.code !== 'FLEET_CONTROL_STALE_REVISION' || attempt >= JOB_STALE_RETRIES) throw cause;
            await new Promise(resolve => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 40)));
          }
        }
        record = { ...record, revision: record.revision + 1, status: 'assigned',
          execution: { ...record.execution, jobId: contractId, controlRevision: execution?.revision ?? null, status: 'assigned' }, updatedAt: now() };
        save(record, storeRevision); storeRevision += 1;
        if (!Number.isSafeInteger(execution?.revision) || execution.revision < 0)
          error('FLEET_V5_JOB_REVISION_UNKNOWN', 'Fleet created the durable job but did not return its revision; inspect before any resume retry.');
      }
      resumeBeforeFirstTurn = true;
      let resumed;
      let resumeExpectedRevision = execution.revision;
      for (let attempt = 1; ; attempt += 1) {
        try {
          resumed = await control.request({ action: 'resume', nodeId: applied.nodeId, expectedRevision: resumeExpectedRevision });
          break;
        } catch (cause) {
          if (cause?.code !== 'FLEET_CONTROL_STALE_REVISION' || attempt >= JOB_STALE_RETRIES) throw cause;
          await new Promise(resolve => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 40)));
          const refreshedControl = await control.request({ action: 'read', view: 'compact' });
          resumeExpectedRevision = refreshedControl.revision;
        }
      }
      resumeBeforeFirstTurn = false;
      // fleet-v2-control returns a control revision plus the native host
      // lifecycle receipt under `result`; accept only that positive shape.
      if (resumed?.result?.resumed !== true || !Number.isSafeInteger(resumed.revision) || resumed.revision < 0)
        error('FLEET_V5_RESUME_UNKNOWN', 'Fleet did not confirm worker resume with a current revision; inspect the retained job before retrying.');
      record = { ...record, revision: record.revision + 1, intentRevision: record.revision + 1, status: 'submitted',
        execution: { ...record.execution, controlRevision: resumed?.revision ?? execution?.revision ?? null, status: 'submitted' },
        operation: { kind: 'submit', status: 'confirmed' }, updatedAt: now() };
      if(record.ownedExecution){
        const bound=await control.request({action:'read',nodeId:applied.nodeId,view:'full'});
        const snapshot=bound.executionBindings?.[applied.nodeId];
        if(snapshot?.binding?.jobId===contractId && snapshot.conversation.threadId===resumed.result.threadId && snapshot.state==='running')record.ownedExecution.snapshot=snapshot;
      }
      save(record, storeRevision); storeRevision += 1;
      return { disposition: 'submitted', contract: recordView(record), execution: { job: execution, resume: resumed }, review: structuredClone(before),
        ...(record.determinacyFeedback ? { determinacy: structuredClone(record.determinacyFeedback) } : {}) };
    } catch (cause) {
      const cancelled = read(key)?.value;
      if (cancelled?.operation?.placementFenced === true)
        return { disposition: 'cancelled', contract: recordView(cancelled), execution: { placementFenced: true, executorQuiescence: 'unknown' } };
      const prepAdm = preparationPending && cause.code === 'TREE_SLOT_LIMIT'
        && record.execution.nodeId === null
        ? preparationAdmission(cause.details?.preparationAdmission, contractId) : null;
      const resumeAdm = !prepAdm && resumeBeforeFirstTurn && cause.code === 'TREE_SLOT_LIMIT'
        && typeof record.execution.nodeId === 'string' && record.execution.nodeId
        && record.execution.jobId === contractId
        ? resumeAdmission(cause.details?.resumeAdmission, contractId, record.execution.nodeId) : null;
      const admission = prepAdm || resumeAdm;
      if (admission) {
        const status = admission.retryable ? 'waiting_capacity' : 'refused';
        const capacitySummary = typeof admission.capacity?.summary === 'string' && admission.capacity.summary ? admission.capacity.summary : null;
        const waiting = { ...record, revision: record.revision + 1, status,
          execution: resumeAdm
            ? { ...record.execution, jobId: contractId, nodeId: record.execution.nodeId, status: 'assigned' }
            : { jobId: null, nodeId: null, status: 'unprepared' },
          // Automatic admission resubmits this exact request; reviewSource
          // already retains it when the native reviewer ran.
          ...(admission.retryable && !record.reviewSource ? { capacityRequest: { version: 1, contract: structuredClone(contract) } } : {}),
          ...(admission.retryable ? { capacityInternal: {
            ...(submitOrigin ? structuredClone(submitOrigin) : {}),
            ...(record.ownedExecution?.owner ? { owner: structuredClone(record.ownedExecution.owner) } : {}),
            ...(authorizedWorkspace ? { authorizedWorkspace } : {}),
          } } : {}),
          operation: { kind: 'submit', status, code: cause.code, admission,
            ...(admission.capacity ? { capacity: admission.capacity } : {}),
            retry: admission.retryable
              ? `${capacitySummary ? `Waiting on capacity (${capacitySummary}). ` : ''}Queued: Fleet admits this contract automatically, oldest first, when a tree slot frees. Resubmitting the identical contract is also safe; only cancel ends the wait.`
              : null }, updatedAt: now() };
        save(waiting, storeRevision);
        if (admission.retryable) noteWaiting(maxShipJob(waiting));
        return { disposition: status, contract: recordView(waiting), reason: cause.code, review: structuredClone(before),
          ...(waiting.determinacyFeedback ? { determinacy: structuredClone(waiting.determinacyFeedback) } : {}) };
      }
      const definiteNoEffect = ['FLEET_V5_CONFIGURATION_CHANGED', 'FLEET_V5_PREPARATION_REFUSED'].includes(cause.code);
      record = { ...record, revision: record.revision + 1, status: definiteNoEffect ? 'failed' : mutationMayHaveOccurred ? 'unknown' : 'failed',
        execution: definiteNoEffect ? { ...record.execution, status: cause.code === 'FLEET_V5_PREPARATION_REFUSED' ? 'unprepared' : 'prepared' } : record.execution,
        operation: { kind: 'submit', status: definiteNoEffect ? 'refused' : mutationMayHaveOccurred ? 'unknown' : 'refused', code: cause.code || 'FLEET_V5_EXTERNAL_OUTCOME_UNKNOWN' }, updatedAt: now() };
      const failure = cause.nativeStartupFailure;
      if (record.operation.status === 'unknown' && failure?.schema === 'ai.toolsenabled/fleet-startup-failure/v1' && failure.source === 'Fleet resume failure'
          && failure.binding?.jobId === record.contractId && failure.binding.nodeId === record.execution.nodeId) {
        record.startupFailure = { ...structuredClone(failure), submitOperation: structuredClone(record.operation) };
      }
      try { save(record, storeRevision); } catch { /* the latest committed stage remains available for inspection */ }
      return { disposition: record.status === 'unknown' ? 'unknown' : 'refused', contract: recordView(record), reason: cause.code || 'external-outcome-unknown',
        review: structuredClone(before) };
    }
  }

  // A compact job-add receipt acknowledges a mutation, not the appended
  // item's identity. Join one complete native job snapshot to its retained
  // immutable marker, text and revision-local requirements before using it.
  function amendmentWorkEvidence(record, amendment, job, nativeRead, minimumRevision = null) {
    if (!amendment?.changesWork || !Number.isSafeInteger(amendment.revision)
        || amendment.marker !== `[fleet-v5-amendment:${record.contractId}:${amendment.revision}]`
        || typeof amendment.workText !== 'string' || !amendment.workText.startsWith(amendment.marker + ' ')
        || !amendment.nextContract?.requirements || job?.id !== record.execution.jobId
        || job.nodeId !== record.execution.nodeId || !Array.isArray(job.items)
        || !Number.isSafeInteger(job.revision) || nativeRead?.revision !== job.revision
        || minimumRevision !== null && job.revision < minimumRevision
        || Number.isSafeInteger(record.execution.controlRevision) && job.revision < record.execution.controlRevision) return null;
    if(amendment.effortUpdate && !(job.effortUpdates||[]).some(row=>
      Object.keys(amendment.effortUpdate).every(key=>stable(row[key])===stable(amendment.effortUpdate[key])))) return null;
    const page = job.page;
    if (page && (page.offset !== 0 || page.total !== job.items.length || page.returned !== job.items.length || page.nextOffset !== null)
        || job.counts?.total !== undefined && job.counts.total !== job.items.length
        || new Set(job.items.map(item => item.n)).size !== job.items.length
        || job.items.some(item => !Number.isSafeInteger(item.n) || item.n < 1)) return null;
    const matches = job.items.filter(item => typeof item.text === 'string' && item.text.includes(amendment.marker));
    if (matches.length !== 1) return null;
    const item = matches[0];
    if (item.text !== amendment.workText || stable(item.requirements) !== stable(amendment.nextContract.requirements)
        || Object.entries(amendment.rules || {}).some(([id, text]) => job.rules?.[id]?.text !== text || job.rules[id].active === false)) return null;
    const task = nativeRead.tasks?.[record.execution.nodeId];
    if (nativeRead.nativeIdentity && (!task || task.lane !== job.id)
        || task?.lane !== undefined && task.lane !== job.id) return null;
    if (amendment.nativeIdentity && (nativeRead.nativeIdentity?.actor !== amendment.nativeIdentity.actor
        || nativeRead.nativeIdentity?.treeKey !== amendment.nativeIdentity.treeKey)) return null;
    if (nativeRead.nativeIdentity) {
      const current = job.items.find(row => row.n === task.laneItem && row.taskRevision === task.taskRevision);
      if (!current || stable(current.requirements) !== stable(task.requirements)
          || item.status === 'queued' && item.taskRevision !== undefined) return null;
    }
    if (job.items.some(row => row.taskRevision !== undefined && !Number.isSafeInteger(row.taskRevision))) return null;
    const revisions = job.items.map(row => row.taskRevision).filter(Number.isSafeInteger);
    if (revisions.some(revision => revision < 1) || new Set(revisions).size !== revisions.length) return null;
    // Queued work has no task revision yet. Activated native work must be
    // corroborated by the exact current or retained historical task if the
    // producer exposes native task ownership (older facade snapshots omit it).
    if (nativeRead.nativeIdentity && item.status !== 'queued') {
      const tasks = [task, ...(nativeRead.taskHistory || []).filter(row => row.nodeId === record.execution.nodeId)];
      const owned = tasks.filter(row => row?.taskRevision === item.taskRevision);
      if (owned.length !== 1 || owned[0].lane !== job.id || owned[0].laneItem !== item.n
          || stable(owned[0].requirements) !== stable(item.requirements)) return null;
    }
    for (const n of amendment.resolvedWorkItems || []) {
      const prior = job.items.find(row => row.n === n);
      const identities = amendment.resolvedNativeItems?.filter(row => row.n === n);
      if (!prior || n >= item.n || prior.status !== 'held' || identities?.length !== 1
          || identities[0].jobId !== job.id || identities[0].status !== 'held'
          || !Number.isSafeInteger(identities[0].taskRevision) || identities[0].taskRevision !== prior.taskRevision) return null;
    }
    return { ...(amendment.resolvedWorkItems ? {resolvedWorkItems:amendment.resolvedWorkItems} : {}), workItemN: item.n, workBinding: { workText: amendment.workText,
      requirements: structuredClone(amendment.nextContract.requirements),
      ...(amendment.nativeIdentity ? { nativeIdentity: structuredClone(amendment.nativeIdentity) } : {}) },
      reconciliationEvidence: { source: 'native-full-job-marker', jobId: job.id, nodeId: job.nodeId,
        controlRevision: job.revision, ...(Number.isSafeInteger(item.taskRevision) ? { taskRevision: item.taskRevision } : {}),
        workTextDigest: hash(item.text), requirementsDigest: hash(stable(item.requirements)) } };
  }

  function reconcileLegacyAmendmentLinks(record, job, nativeRead) {
    record.amendments = (record.amendments || []).map(entry => {
      if (!entry.appendedWork || Number.isSafeInteger(entry.workItemN)) return entry;
      const pending = record.operation.kind === 'amend' ? record.operation.amendment : null;
      const source = entry.workBinding ? { ...entry, changesWork: true, workText: entry.workBinding.workText,
        nextContract: { requirements: entry.workBinding.requirements }, nativeIdentity: entry.workBinding.nativeIdentity,
        rules: entry.patch?.rules || {} } : pending?.marker === entry.marker && pending.revision === entry.revision
          && stable(pending.patch) === stable(entry.patch) ? pending : null;
      const evidence = amendmentWorkEvidence(record, source, job, nativeRead);
      if (!evidence && entry.resolvedWorkItems?.length) {
        // A missing legacy link cannot suppress an observed historic hold,
        // even if a partial or foreign snapshot omits that predecessor.
        record.status = 'held'; record.checkedOutcome.status = 'unknown';
        error('FLEET_V5_AMENDMENT_WORK_UNKNOWN', 'The legacy held-item resolution lacks complete matching native amendment evidence.');
      }
      return evidence ? { ...entry, ...evidence } : entry;
    });
  }

  async function ruleAmendmentHistory(job, amendment) {
    const expected = Object.entries(amendment.rules || {});
    const current = job?.rules && typeof job.rules === 'object' ? job.rules : null;
    if (!current || !expected.length) return null;
    const currentMatches = new Set(expected.filter(([id, text]) => current[id]?.text === text && current[id]?.active !== false).map(([id]) => id));
    if (currentMatches.size === expected.length) return { currentMatches, historyMatches: new Set(), historyRevision: null, currentRules: current };

    // A later job-rule edit archives the rule value it replaced. Read every
    // page at one retained history revision; current values alone cannot
    // explain a superseded rule, and a newer control revision is not proof.
    const entries = [];
    let offset = 0, historyRevision = null, total = null;
    do {
      const page = await control.request({ action: 'history-read', kind: 'rules', id: job.id, offset, limit: 1000,
        ...(historyRevision === null ? {} : { expectedHistoryRevision: historyRevision }) });
      if (page?.kind !== 'rules' || page.id !== job.id || !Number.isSafeInteger(page.historyRevision)
          || !page.page || page.page.offset !== offset || !Number.isSafeInteger(page.page.total)
          || !Number.isSafeInteger(page.page.returned) || !Array.isArray(page.entries)
          || page.page.returned !== page.entries.length || page.entries.length > 1000
          || (historyRevision !== null && page.historyRevision !== historyRevision)
          || (total !== null && page.page.total !== total)) return null;
      if (historyRevision === null) { historyRevision = page.historyRevision; total = page.page.total; }
      entries.push(...page.entries);
      const next = page.page.nextOffset;
      if (next === null) {
        if (offset + page.entries.length !== total) return null;
        break;
      }
      if (!Number.isSafeInteger(next) || next !== offset + page.entries.length || next <= offset) return null;
      offset = next;
    } while (true);

    const intentAt = Date.parse(amendment.at);
    if (!Number.isFinite(intentAt)) return null;
    const historyMatches = new Set();
    for (const [id, text] of expected) {
      if (currentMatches.has(id)) continue;
      const live = current[id];
      if (!live || typeof live.text !== 'string') return null;
      const found = entries.some(entry => entry?.id === id && entry.text === text && entry.active !== false
        && Number.isFinite(Date.parse(entry.editedAt)) && Date.parse(entry.editedAt) > intentAt
        && Number.isFinite(Date.parse(entry.retiredAt)) && Date.parse(entry.retiredAt) >= Date.parse(entry.editedAt));
      if (!found) return null;
      historyMatches.add(id);
    }
    // Rule state may change while the history pages are read. Re-read the
    // native job and proceed only if its identity and rule projection stayed
    // identical to the snapshot used above.
    const confirmed = await control.request({ action: 'job-read', id: job.id, view: 'full' });
    if (confirmed?.id !== job.id || confirmed.nodeId !== job.nodeId
        || stable(confirmed.rules || {}) !== stable(current)) return null;
    return { currentMatches, historyMatches, historyRevision, currentRules: confirmed.rules || {} };
  }

  async function inspectOnce({ contractId, idempotencyKey } = {}, background = false) {
    if (typeof contractId !== 'string' && typeof idempotencyKey !== 'string') error('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'contractId or idempotencyKey is required.');
    const cooperative = background && typeof control.inspectionCurrent === 'function';
    let stored;
    if (idempotencyKey) stored = read(keyFor(idempotencyKey));
    else {
      // Bounded key-only recovery scan: records are individually retained by
      // Fleet memory. There is intentionally no count claim or implicit cap.
      stored = readByContractId(contractId);
    }
    if (!stored || (contractId && stored.value.contractId !== contractId)) error('FLEET_V5_CONTRACT_NOT_FOUND', 'The retained Fleet V5 contract was not found.');
    const record = structuredClone(stored.value);
    let retaining = false;
    let observedResumeReadiness;
    delete record.resumeReadiness;
    if (!record.execution?.jobId || record.operation?.placementFenced === true
        || waitingPreFirstTurnResume(record)
        || (record.execution?.nodeId === null && record.execution?.status === 'preparing'
            && record.operation?.kind === 'submit' && ['pending', 'unknown'].includes(record.operation?.status))) {
      return presentRecord(record);
    }
    try {
      const [job, nativeRead] = await Promise.all([
        control.request({ action: 'job-read', id: record.execution.jobId, view: 'full' }),
        record.execution.nodeId ? control.request({ action: 'read', nodeId: record.execution.nodeId, view: 'full', includeWorkReports: false }) : Promise.resolve(null)
      ]);
      if (job?.id !== record.execution.jobId) error('FLEET_V5_NATIVE_JOB_MISMATCH', 'Fleet returned a different job during contract inspection.');
      // Background materialization must let native request/response I/O run
      // between its expensive read and projection phases. The final fence
      // below refuses any state change admitted at these yields.
      if (cooperative) await new Promise(resolve => setImmediate(resolve));
      const ownedRecovery = generation === 6 ? require('./fleet-v6-owned-recovery') : null;
      const recoverySnapshot = nativeRead?.executionBindings?.[record.execution.nodeId];
      const resumeProof = record.operation?.kind === 'resume'
        ? nativeRead?.ownedRecovery?.[record.operation.id] : null;
      const confirmedOwnedResume = matchesConfirmedStartupResume(record, resumeProof, recoverySnapshot, ownedRecovery);
      const administrativeResume = generation===6 ? administrativeStartupResume(record,job,nativeRead) : null;
      if (record.startupFailure && ['pending', 'unknown'].includes(record.operation.status)
          && !matchesExecution(record, record.startupFailure.binding, job, nativeRead)
          && !confirmedOwnedResume && !administrativeResume) {
        // The historical startup failure stays retained; foreign/reused native
        // execution cannot become this contract's live state or blocking Asks.
        record.status = 'unknown'; record.execution.status = 'unknown'; record.blockingAsks = [];
        error('FLEET_V5_NATIVE_EXECUTION_MISMATCH', 'Current native execution no longer matches the retained failed startup identity.');
      }
      if(administrativeResume){
        record.startupRecovery={source:'native-root-control',receipt:structuredClone(administrativeResume)};
        record.operation={...record.operation,status:'reconciled'};
        record.intentRevision=record.revision+1;
        record.ownedExecution={...record.ownedExecution,snapshot:structuredClone(recoverySnapshot)};
      }
      if(generation===6){
        const recovery=ownedRecovery;
        const snap=recoverySnapshot;
        if(snap?.binding?.jobId===record.execution.jobId) record.execution={...record.execution,taskRevision:snap.binding.taskRevision,launchId:snap.binding.launchId,threadId:snap.conversation.threadId};
        const observedStops=(nativeRead?.stopHistory||[]).filter(event=>event.target?.nodeId===record.execution.nodeId && event.target.jobId===record.execution.jobId
          && event.target.actor===nativeRead?.nativeIdentity?.actor && event.target.treeKey===nativeRead?.nativeIdentity?.treeKey);
        // An incomplete observation cannot erase already retained native history.
        record.stopHistory=[...new Map([...(record.stopHistory||[]),...observedStops].map(event=>[stable(event),event])).values()];
        const currentStop=recovery.currentStop(nativeRead,snap),stop=currentStop||observedStops.at(-1);
        record.stopAttribution=stop ? {status:'recorded',...structuredClone(stop),appliesToCurrentLaunch:Boolean(currentStop)} : {status:'unknown',reason:'No matching retained native stop provenance.',lastKnown:record.stopHistory.at(-1)||null};
        const operation=record.operation;
        if(operation.kind==='reconcile-lineage' && ['pending','unknown'].includes(operation.status)){
          const proof=nativeRead?.nativeLineageReconciliations?.[operation.id];
          if(require('./fleet-v6-lineage-reconciliation').matches(operation,proof,record.ownedExecution?.owner)){
            record.operation={...operation,status:'reconciled'};
            record.lineageReconciliations=[...(record.lineageReconciliations||[]),structuredClone(proof)];
          }
        }
        if(operation.kind==='resume' && ['pending','unknown'].includes(operation.status)){
          const proof=nativeRead?.ownedRecovery?.[operation.id];
          if(recovery.failedContinuationProofMatches(operation,proof,record.ownedExecution?.owner?.principalId,snap)){
            record.operation={...operation,status:'reconciled',failureReconciliation:structuredClone(proof.failureReconciliation)};
            record.ownedExecution={...record.ownedExecution,snapshot:structuredClone(snap)};
            record.resumeAttempts=(record.resumeAttempts||[]).map(attempt=>attempt.id===operation.id
              ? {...attempt,status:'reconciled-failure',outcomes:[...(attempt.outcomes||[]),{status:'quiesced',priorOutcome:'unknown',at:now(),after:structuredClone(snap)}]} : attempt);
          } else if(recovery.resumeProofMatches(operation,proof,record.ownedExecution?.owner?.principalId,snap)){
            record.operation={...operation,status:'reconciled'};
            record.ownedExecution={...record.ownedExecution,snapshot:structuredClone(snap)};
            if(operation.startupFailure===true) record.startupRecovery={source:'owned-contract-resume',attemptId:operation.id,at:now()};
            record.resumeAttempts=(record.resumeAttempts||[]).map(attempt=>attempt.id===operation.id?{...attempt,status:'reconciled',outcomes:[...(attempt.outcomes||[]),{status:'reconciled',at:now(),after:structuredClone(snap)}]}:attempt);
          } else if(operation.status==='unknown' && nativeRead?.revision===job?.revision
              && nativeRead?.ownedRecovery && typeof nativeRead.ownedRecovery==='object'
              && typeof operation.id==='string' && !Object.prototype.hasOwnProperty.call(nativeRead.ownedRecovery,operation.id)){
            record.operation={...operation,status:'reconciled',abortedPreEffect:true};
            record.intentRevision=record.revision+1;
            record.resumeAttempts=(record.resumeAttempts||[]).map(attempt=>attempt.id===operation.id?{...attempt,status:'aborted-pre-effect'}:attempt);
          } else if(operation.status==='unknown' && proof?.id===operation.id && proof.status==='unknown'
              && snap?.binding?.jobId===record.execution.jobId && snap.binding.nodeId===record.execution.nodeId
              && ((Number.isSafeInteger(snap.binding.taskRevision) && snap.binding.taskRevision > (operation.before?.binding?.taskRevision || 0))
                || (typeof operation.before?.binding?.launchId==='string' && typeof snap.binding.launchId==='string' && snap.binding.launchId!==operation.before.binding.launchId)
                || Object.values(nativeRead?.asks||{}).some(a=>a?.nodeId===record.execution.nodeId && a.status==='open' && (a.taskRevision||1)===snap.binding.taskRevision))){
            record.operation={...operation,status:'reconciled',supersededByExecution:true};
            record.intentRevision=record.revision+1;
            record.ownedExecution={...record.ownedExecution,snapshot:structuredClone(snap)};
            record.resumeAttempts=(record.resumeAttempts||[]).map(attempt=>attempt.id===operation.id?{...attempt,status:'reconciled',outcomes:[...(attempt.outcomes||[]),{status:'superseded',at:now(),after:structuredClone(snap)}]}:attempt);
          }
        }
      }
      const items = Array.isArray(job.items) ? job.items : [];
      const currentTask = nativeRead?.tasks?.[record.execution.nodeId] || null;
      const taskHistory = (nativeRead?.taskHistory || []).filter(task => task.nodeId === record.execution.nodeId);
      const taskByRevision = new Map(taskHistory.map(task => [task.taskRevision, task]));
      if (currentTask) taskByRevision.set(currentTask.taskRevision, currentTask);
      const ownedRevisions = new Set(items.filter(item => Number.isSafeInteger(item.taskRevision)).map(item => item.taskRevision));
      const nativeAsks = nativeRead?.asks && typeof nativeRead.asks === 'object' ? Object.entries(nativeRead.asks) : null;
      record.asks = nativeAsks ? nativeAsks.filter(([id, ask]) => ask?.nodeId === record.execution.nodeId
        && ownedRevisions.has(ask.taskRevision || 1)).map(([id, ask]) => ({ id, taskRevision: ask.taskRevision || 1,
        question: safeContractText(ask.question), status: ask.status, filedAt: ask.filedAt || null, updatedAt: ask.updatedAt || null,
        ...(ask.answer !== undefined ? { answer: safeContractText(ask.answer), answerDigest: hash(ask.answer) } : {}),
        ...(ask.answeredAt ? { answeredAt: ask.answeredAt } : {}),
        ...(ask.resumeAttempt ? { resumeAttempt: structuredClone(ask.resumeAttempt) } : {}) }))
        : record.asks || [];
      if (!nativeAsks) record.askCoverage = 'unknown';
      else record.askCoverage = 'measured';
      // Account-exhausted continuation: the lane links the exhausted thread and
      // its continuation both ways; the contract record retains that link.
      if (Array.isArray(job.accountContinuations) && job.accountContinuations.length) record.accountContinuations = structuredClone(job.accountContinuations);
      if (job.accountWait) record.accountWait = structuredClone(job.accountWait); else delete record.accountWait;
      const amendment = record.operation.kind === 'amend' ? record.operation.amendment : null;
      const amendmentUserRuleKeys = Object.keys(amendment?.rules || {}).filter(k => !k.startsWith('__fleet'));
      if (['pending', 'unknown'].includes(record.operation.status)) {
        if (record.operation.kind === 'submit') {
          const started = job.worker?.state === 'running' || items.some(item => item.turns > 0 || item.submission);
          if (started && !record.startupFailure) {
            record.operation = { kind: 'submit', status: 'reconciled' };
            record.intentRevision = record.revision + 1;
          }
        } else if (record.operation.kind === 'cancel' && job.state === 'closed' && record.operation.quiescence?.status === 'confirmed') {
          record.operation = { ...record.operation, status: 'reconciled' };
        } else if (record.operation.kind === 'cancel' && record.operation.status === 'unknown'
            && record.operation.code === 'FLEET_CONTROL_STALE_REVISION'
            && nativeRead?.revision === job?.revision && job.state && job.state !== 'closed') {
          record.operation = { kind: 'cancel', status: 'reconciled', abortedPreEffect: true, code: 'FLEET_CONTROL_STALE_REVISION' };
          record.intentRevision = record.revision + 1;
        } else if (record.operation.kind === 'answer') {
          const answered = record.asks.find(ask => ask.id === record.operation.askId);
          if (answered?.status === 'answered' && answered.answerDigest === record.operation.answerDigest)
            record.operation = { ...record.operation, status: 'reconciled', resumeAttempt: answered.resumeAttempt || null };
        } else if (amendment && !amendment.changesWork && amendmentUserRuleKeys.length) {
          try {
            const evidence = await ruleAmendmentHistory(job, amendment);
            if (evidence) {
              amendment.reconciliationEvidence = { source: evidence.historyMatches.size ? 'native-rule-history' : 'native-current-rules',
                historyRevision: evidence.historyRevision,
                currentRuleKeys: [...evidence.currentMatches].sort(), historyRuleKeys: [...evidence.historyMatches].sort() };
              amendment.nextContract = { ...amendment.nextContract, rules: { ...(amendment.nextContract.rules || {}) } };
              // Reflect later supported native rule updates in the contract's
              // current projection; never restore superseded amendment text.
              for (const id of evidence.historyMatches) {
                const rule = evidence.currentRules[id];
                if (rule.active === false) delete amendment.nextContract.rules[id];
                else amendment.nextContract.rules[id] = rule.text;
              }
              record.operation = { kind: 'amend', status: 'reconciled', amendment };
              record.intentRevision = record.revision + 1;
            }
          } catch { /* absent, stale, or incomplete native history leaves the operation unknown */ }
        } else if (amendment?.changesWork && amendmentWorkEvidence(record, amendment, job, nativeRead)) {
          record.operation = { kind: 'amend', status: 'reconciled', amendment };
          record.intentRevision = record.revision + 1;
        } else if (amendment && record.operation.status === 'unknown' && record.operation.code === 'FLEET_CONTROL_STALE_REVISION'
            && amendment.changesWork && !amendmentWorkEvidence(record, amendment, job, nativeRead)
            && !(Array.isArray(job.items) && job.items.some(it => typeof it?.text === 'string' && it.text.startsWith(amendment.marker + ' ')))) {
          if (amendmentUserRuleKeys.length === 0) {
            record.operation = { kind: 'amend', status: 'reconciled', abortedPreEffect: true, code: 'FLEET_CONTROL_STALE_REVISION', marker: amendment.marker };
            record.intentRevision = record.revision + 1;
          } else {
            const userRulesOnly = Object.fromEntries(Object.entries(amendment.rules || {}).filter(([k]) => !k.startsWith('__fleet')));
            const ruleEv = await ruleAmendmentHistory(job, { ...amendment, rules: userRulesOnly }).catch(() => null);
            if (ruleEv) {
              const nextRules = { ...(record.contract?.rules || {}), ...userRulesOnly };
              for (const id of ruleEv.historyMatches) {
                const liveRule = ruleEv.currentRules[id];
                if (liveRule?.active === false) delete nextRules[id];
                else if (typeof liveRule?.text === 'string') nextRules[id] = liveRule.text;
              }
              record.contract = { ...record.contract, rules: nextRules };
              record.operation = { kind: 'amend', status: 'reconciled', abortedPreEffect: true, abortedWorkPreEffect: true, partialRulesOnly: true, code: 'FLEET_CONTROL_STALE_REVISION', marker: amendment.marker };
              record.intentRevision = record.revision + 1;
            } else {
              const anyLanded = amendmentUserRuleKeys.some(k => job?.rules?.[k]?.text === userRulesOnly[k] && job?.rules?.[k]?.active !== false);
              if (!anyLanded) {
                record.operation = { kind: 'amend', status: 'reconciled', abortedPreEffect: true, code: 'FLEET_CONTROL_STALE_REVISION', marker: amendment.marker };
                record.intentRevision = record.revision + 1;
              }
            }
          }
        }
      }
      if (record.operation.kind === 'amend' && record.operation.status === 'reconciled' && !record.operation.abortedPreEffect && amendment?.nextContract) {
        const previousObservation=record.operationalObservation;
        record.contract = structuredClone(amendment.nextContract);
        if(amendment.effortUpdate && !(record.effortHistory||[]).some(row=>row.receipt.marker===amendment.marker)){
          record.effortHistory=[...(record.effortHistory||[]),{selection:amendment.previousSelection,selectionReceipt:amendment.previousSelectionReceipt,contract:amendment.previousContract,operationalObservation:previousObservation,receipt:amendment.effortUpdate,at:amendment.at}];
          record.operationalObservation={schema:'ai.toolsenabled/fleet-v5-operational-observation/v1',status:'unknown',reason:'prospective-effort-update'};
          record.selection=structuredClone(amendment.nextSelection);
          record.selectionReceipt={source:'native-prospective-effort',productEffort:amendment.effortUpdate.productEffort,marker:amendment.marker};
          Object.assign(record, effortFieldsAfter(amendment.effortUpdate, null, record));
          if (record.effortChoice) requestScopes.rememberScope(record.contractId, record);
        }
        if (!(record.amendments || []).some(entry => entry.marker === amendment.marker)) {
          const workEvidence = amendment.changesWork ? amendmentWorkEvidence(record, amendment, job, nativeRead) : null;
          record.amendments = [...(record.amendments || []), { revision: amendment.revision, marker: amendment.marker,
            patch: amendment.patch, appendedWork: amendment.changesWork,
            ...(amendment.reconciliationEvidence ? { reconciliationEvidence: structuredClone(amendment.reconciliationEvidence) } : {}),
            ...(workEvidence || {}),
            ...(Array.isArray(amendment.resolvedWorkItems) ? { resolvedWorkItems: amendment.resolvedWorkItems,
              resolvedNativeItems: amendment.resolvedNativeItems } : {}), at: amendment.at }];
        }
      }
      reconcileLegacyAmendmentLinks(record, job, nativeRead);
      const rows = items.map(item => {
        const task = Number.isSafeInteger(item.taskRevision) ? taskByRevision.get(item.taskRevision) || null : null;
        const verification = task && task.taskRevision === item.taskRevision ? task.verification || null : null;
        const expectedChecks = (item.requirements?.checks || []).filter(check => typeof check.command === 'string').map(check => check.id);
        const nativeChecks = Array.isArray(verification?.checks) ? verification.checks : [];
        const exactChecks = Boolean(verification && task?.taskRevision === item.taskRevision
          && verification.source === 'Fleet' && expectedChecks.length > 0
          && nativeChecks.length === expectedChecks.length
          && nativeChecks.every((check, index) => check.id === expectedChecks[index]));
        return { n: item.n, taskRevision: item.taskRevision ?? null, status: item.status,
          workStatus: structuredClone(task?.workStatus || item.workStatus || null),
          reported: Boolean(item.submission || item.outcome?.reported), workerReport: item.report || item.submission?.text || null,
          artifacts: structuredClone(item.submission?.result?.artifacts || []),
          result: structuredClone(item.submission?.result ?? null), requirements: structuredClone(item.requirements ?? null),
          assessment: item.assessment?.decision || item.outcome?.assessment || 'unassessed',
          verification: verification ? { status: exactChecks ? verification.status : 'unknown', source: verification.source || null,
            taskRevision: task.taskRevision, verificationTaskRevision: task.taskRevision,
            expectedCheckIds: expectedChecks,
            checks: nativeChecks.map(check => ({ id: check.id, status: check.status,
              ...(Number.isSafeInteger(check.exitCode) ? { exitCode: check.exitCode } : {}),
              ...(check.signal !== undefined ? { signal: check.signal } : {}),
              ...(typeof check.timedOut === 'boolean' ? { timedOut: check.timedOut } : {}),
              ...(typeof check.durationMs === 'number' ? { durationMs: check.durationMs } : {}),
              ...(typeof check.outputTail === 'string' ? { outputTail: check.outputTail } : {}) })) }
            : { status: currentTask?.status === 'verifying' && currentTask.taskRevision === item.taskRevision ? 'verifying' : 'unknown',
              source: null, taskRevision: task?.taskRevision ?? null, verificationTaskRevision: null,
              expectedCheckIds: expectedChecks, checks: [] } };
      });
      const terminal = rows.length > 0 && rows.every(item => ['done', 'held'].includes(item.status));
      const held = decidingRows(rows, record).some(item => item.status === 'held');
      record.reportedOutcome = { status: terminal ? held ? 'held' : 'reported' : currentTask?.status === 'verifying' ? 'verifying'
        : job.state === 'paused' ? 'paused' : 'in_progress', items: rows };
      const deciding = decidingRows(rows, record);
      const assessments = deciding.map(item => item.assessment);
      const fleetVerified = deciding.length > 0 && deciding.every(item => item.verification.status === 'passed'
        && item.verification.source === 'Fleet' && item.verification.checks.length > 0
        && item.verification.taskRevision === item.taskRevision
        && item.verification.verificationTaskRevision === item.taskRevision
        && item.verification.expectedCheckIds.length === item.verification.checks.length
        && item.verification.checks.every(check => check.status === 'passed' && check.exitCode === 0
          && check.timedOut !== true && (check.signal === undefined || check.signal === null)));
      record.checkedOutcome = { status: assessments.length && terminal && assessments.every(value => value === 'accepted') ? 'accepted'
        : assessments.some(value => ['rework', 'rejected'].includes(value)) ? 'review-required'
          : terminal && !held && fleetVerified ? 'verified' : 'unknown', assessments,
      fleetVerification: fleetVerified ? { status: 'passed', source: 'Fleet', checks: deciding.flatMap(item => item.verification.checks) }
        : { status: deciding.some(item => item.verification.status === 'failed') ? 'failed'
          : deciding.some(item => item.verification.status === 'verifying') ? 'verifying' : 'unknown' } };
      if (record.operation.kind === 'cancel' && record.operation.status !== 'unknown' && job.state === 'closed') record.status = 'cancelled';
      else if (job.state === 'closed') record.status = 'closed';
      else if (currentTask?.status === 'verifying') record.status = 'verifying';
      else if (job.state === 'paused' && currentTask?.verification?.status === 'failed') record.status = 'paused';
      else if (currentTask?.verification?.status === 'failed' && ['held', 'assigned'].includes(currentTask.status)) record.status = 'rework';
      else if (job.state === 'paused') record.status = 'paused';
      else if (terminal) record.status = held ? 'held' : 'completed';
      else if (job.state === 'assigned' || job.state === 'running' || job.state === 'idle') record.status = 'in_progress';
      record.execution = { ...record.execution, status: job.state, controlRevision: job.revision ?? record.execution.controlRevision };
      let workers = null;
      try {
        workers = typeof listWorkers === 'function' ? await listWorkers() : null;
        record.workforceMembers = workforceMemberView(record, workers);
        delete record.workforceMembersError;
        const inspectedWorker = Array.isArray(workers)
          ? workers.find(worker => worker?.nodeId === record.execution.nodeId) : null;
        const providerOutcome = inspectedWorker?.lastTurn?.providerOutcome;
        if (providerOutcome?.provider === 'model-api' && providerOutcome?.source === 'completion'
            && providerOutcome?.reason === 'safety-refusal' && providerOutcome?.code === 'MODEL_API_SAFETY_REFUSAL') {
          record.providerOutcome = { status: 'refused', provider: 'model-api', source: 'completion',
            reason: 'safety-refusal', code: 'MODEL_API_SAFETY_REFUSAL' };
        } else delete record.providerOutcome;
      } catch (cause) {
        record.workforceMembers = record.selection?.workforce
          ? { status: 'unknown', members: [], memberCount: null }
          : { status: 'not-configured', members: [] };
        record.workforceMembersError = { code: cause.code || 'FLEET_V5_WORKFORCE_INSPECT_UNKNOWN' };
      }
      projectRecovery(record, { job, nativeRead, currentTask, rows, workers });
      if (['resume','reconcile-lineage'].includes(record.operation.kind) && ['pending','unknown'].includes(record.operation.status)) { record.status='unknown';record.execution.status='unknown';record.checkedOutcome.status='unknown'; }
      if (record.operation.kind === 'amend' && record.operation.amendment?.changesWork
          && ['pending', 'unknown'].includes(record.operation.status)) {
        record.status = 'unknown'; record.checkedOutcome.status = 'unknown';
      }
      // The native binding stays private: it scopes credit provenance below and is never copied into the record.
      // Already-terminal contracts with no pending operation preserve their retained accountBinding
      // instead of overwriting it when workers roll out of boundWorkers or shared-account usage ticks.
      const settledTerminalStatus = status => ['completed', 'cancelled', 'closed'].includes(status);
      const settledContractOp = op => !op || ['confirmed', 'reconciled'].includes(op.status);
      const preserveTerminalAccountBinding = Boolean(
        settledTerminalStatus(stored.value?.status)
        && settledTerminalStatus(record.status)
        && settledContractOp(stored.value?.operation)
        && settledContractOp(record.operation)
        && stored.value?.accountBinding
        && typeof stored.value.accountBinding === 'object'
        && !stored.value.accountBindingError
        && (stored.value.accountBinding.status !== 'unknown'
          || stored.value.accountBinding.reason === 'native-worker-binding-not-present')
      );
      let privateBinding = null;
      if (preserveTerminalAccountBinding) {
        record.accountBinding = structuredClone(stored.value.accountBinding);
        delete record.accountBindingError;
      } else {
        try {
          const accountRead = await control.request({ action: 'account-read', nodeId: record.execution.nodeId, limit: 100 });
          const bound = (accountRead?.boundWorkers || []).find(row => row.nodeId === record.execution.nodeId);
          privateBinding = bound || null;
          const provider = workers?.find?.(worker => worker.nodeId === record.execution.nodeId)?.provider;
          const usage = accountUsageView(bound?.usage);
          const withheldEnv = Array.isArray(bound?.withheldEnv)
            ? bound.withheldEnv.filter(name => ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY',
              'XAI_API_KEY', 'GROK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].includes(name))
            : undefined;
          record.accountBinding = bound ? { status: 'measured', source: 'Fleet account-read',
            provider: bound.provider,
            ...(withheldEnv ? { withheldEnv } : {}),
            ...(bound.model ? { model: bound.model } : {}),
            state: bound.state, threadId: bound.threadId || null,
            ...(usage ? { usage } : {}),
            ...(bound.admission ? { admission: withoutAccountIdentity(structuredClone(bound.admission)) } : {}),
            ...(bound.completion ? { completion: withoutAccountIdentity(structuredClone(bound.completion)) } : {}) }
            : ['claude', 'codex'].includes(provider) ? { status: 'unknown', source: 'Fleet account-read', reason: 'native-worker-binding-not-present' }
              : { status: 'not-applicable', source: 'Fleet account-read' };
          delete record.accountBindingError;
        } catch (cause) {
          record.accountBinding = { status: 'unknown', source: 'Fleet account-read' };
          record.accountBindingError = { code: cause.code || 'FLEET_V5_ACCOUNT_BINDING_UNKNOWN' };
        }
      }
      // Worker lifecycle is observable, but current Fleet reads do not prove
      // process/token cleanup. Keep those counts unknown even when idle.
      record.cleanup = cleanupLifecycleView(workers, record.execution.nodeId);
      if (generation === 6) observedResumeReadiness = resumeReadiness(record, nativeRead, job, workers);
      try {
        const usageQuery = { action: 'usage-read', contractId: record.contractId, view: 'full' };
        const usage = await control.request(usageQuery);
        const selected = record.selection || {};
        const nativeTask = items.length === 1 && Number.isSafeInteger(items[0].taskRevision)
          ? taskByRevision.get(items[0].taskRevision) || null : null;
        const verification = nativeTask?.taskRevision === items[0]?.taskRevision ? nativeTask?.verification || null : null;
        const policyVersion = `policy-sha256:${hash(stable({ policy: record.contract.policy || {},
          constraints: record.contract.constraints || {}, resourceLimits: record.contract.resourceLimits || {} }))}`;
        record.operationalObservation = projectOperationalObservation({
          configuration: selected,
          runtimeRevision: selected.runtimeRevision,
          policyVersion,
          usage,
          usageQuery,
          job,
          workers,
          contractId: record.contractId,
          verification,
          taskRevision: nativeTask?.taskRevision,
          verificationTaskRevision: verification ? nativeTask?.taskRevision : undefined
        });
        if (generation === 6) require('./fleet-v6-selection-observations').retain(record, { job, nativeRead, nativeTask, usage }, { automaticModelSelection: isAutomatic });
        delete record.operationalObservationError;
      } catch (cause) {
        record.operationalObservation = { schema: 'ai.toolsenabled/fleet-v5-operational-observation/v1', status: 'unknown',
          workforce: workforceProjection({ configuration: record.selection, contractId: record.contractId, job, workers }) };
        record.operationalObservationError = { code: cause.code || 'FLEET_V5_MEASUREMENT_UNKNOWN' };
        if (generation === 6) record.selectionEvidenceCurrent = { status: 'unknown', reason: 'operational-read-unavailable' };
      }
      // Explicit credit provenance is scoped to this contract's bound worker.
      // Account balance snapshots are not an inferred per-turn charge.
      const binding = privateBinding;
      const spend = binding?.completion?.creditSpend || binding?.admission?.creditSpend;
      if (record.accountBinding?.status === 'measured' && binding?.provider === 'codex' && typeof binding.account === 'string' && spend
          && spend.account === binding.account && typeof spend.workspaceId === 'string' && spend.workspaceId
          && spend.workspaceId === binding.admission?.workspaceId) {
        const balanceAtAdmission = Number.isFinite(spend.balanceAtAdmission) && spend.balanceAtAdmission >= 0 ? spend.balanceAtAdmission : null;
        const measured = Number.isFinite(spend.balanceAtCompletion) && spend.balanceAtCompletion >= 0;
        // Balances and status only: no account, workspace, email or grant text reaches the lead-readable record.
        const creditSpend = {
          ...(typeof binding.model === 'string' ? { model: binding.model } : {}),
          balanceAtAdmission,
          balanceAtCompletion: measured ? spend.balanceAtCompletion : null,
          completionStatus: measured ? 'observed' : 'unavailable',
          accounting: 'shared-account-balance-snapshots; no per-turn charge inferred' };
        for (const key of ['admissionObservedAt', 'completionObservedAt'])
          if (typeof spend[key] === 'string' && Number.isFinite(Date.parse(spend[key]))) creditSpend[key] = spend[key];
        record.operationalObservation = { ...record.operationalObservation, usage: { ...record.operationalObservation.usage, creditSpend } };
      } else if (preserveTerminalAccountBinding
          && stored.value?.operationalObservation?.usage?.creditSpend
          && typeof stored.value.operationalObservation.usage.creditSpend === 'object'
          && record.operationalObservation?.usage
          && typeof record.operationalObservation.usage === 'object') {
        record.operationalObservation = {
          ...record.operationalObservation,
          usage: {
            ...record.operationalObservation.usage,
            creditSpend: structuredClone(stored.value.operationalObservation.usage.creditSpend)
          }
        };
      }
      // Absence gate for a declared folder. A cache hit (same commands, task
      // text and inputs) does not re-run. verified and accepted require a
      // pass or a recorded waiver for every completion command.
      if (declaredFolder(record.contract)) {
        // Max-Ship: the judgement made after admission lands here, and stays on the record as feedback; it never
        // takes away a verified or accepted result (maxShipJob, determinacyFeedbackFor).
        const maxShipRecord = maxShipJob(record);
        const refreshed = await computeDeterminacy(record, { maxShip: maxShipRecord, later: maxShipRecord });
        if (refreshed) record.determinacy = refreshed;
        paintDeterminacy(record);
        if (maxShipRecord && record.determinacy?.run?.status && (refreshed || record.determinacyFeedback?.status === 'pending')) {
          const feedback = determinacyFeedbackFor(failingGateRows(record, record.determinacy, waiversFor(record, record.determinacy)), record.determinacy);
          if (feedback) record.determinacyFeedback = feedback;
        }
        if (determinacyBlocks(record) && ['verified', 'accepted'].includes(record.checkedOutcome?.status))
          record.checkedOutcome = maxShipRecord
            ? { ...record.checkedOutcome, determinacy: 'feedback' }
            : { ...record.checkedOutcome, status: 'unknown', determinacy: 'blocked' };
      }
      if (cooperative) await new Promise(resolve => setImmediate(resolve));
      if (record.review) record.review = recordReviewEvents(record, rows).review;
      if (cooperative) {
        await new Promise(resolve => setImmediate(resolve));
        // Both checks and retention below are synchronous. No queued native
        // edit can slip between this validation and save/lead-event append.
        if (job.revision !== nativeRead?.revision
            || control.inspectionCurrent(nativeRead, record.execution.nodeId) !== true
            || store.getMemory({ namespace: NAMESPACE, key: keyFor(record.idempotencyKey) })?.revision !== stored.revision)
          error('FLEET_V5_INSPECT_STALE_REVISION', 'Retained or native execution changed during background contract inspection.');
      }
      delete record.inspectError;
      // Equal validated records need no canonical serialization. Keep the original
      // canonical comparison as the fallback for JSON-equivalent representations.
      if (!isDeepStrictEqual(record, stored.value) && stable(record) !== stable(stored.value)) {
        record.revision = stored.value.revision + 1; record.updatedAt = now();
        retaining = true;
        save(record, stored.revision);
      } else noteLeadAlerts(record);
    } catch (cause) {
      const inspectError = { status: 'unknown', code: cause.code || 'FLEET_V5_INSPECT_UNAVAILABLE' };
      if (retaining) {
        // A reconciliation is authoritative only after retention. Read again:
        // a competing write or post-commit release failure may have advanced it.
        // If that read itself fails, refuse rather than inventing a usable revision.
        const durable = read(keyFor(record.idempotencyKey));
        return presentRecord({ ...durable.value, inspectError });
      }
      record.inspectError = inspectError;
    }
    return presentRecord({ ...record, ...(observedResumeReadiness ? { resumeReadiness: observedResumeReadiness } : {}) });
  }

  // Optional wait for change: `changed` reports only whether the retained
  // revision moved past the baseline; waitMs is a polling bound, never a verdict.
  async function inspectBatch(args) {
    const { contractIds, contractId, idempotencyKey, sinceRevision, waitMs } = args;
    if (!Array.isArray(contractIds) || contractIds.length < 1 || contractIds.length > 16
        || new Set(contractIds).size !== contractIds.length
        || contractIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200))
      error('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'contractIds must be 1 to 16 distinct non-empty contract IDs.');
    if (contractId !== undefined || idempotencyKey !== undefined)
      error('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'Supply either contractIds (batch) or a single contractId/idempotencyKey, not both.');
    if (sinceRevision !== undefined || waitMs !== undefined)
      error('FLEET_V5_INSPECT_WAIT_INVALID', 'sinceRevision and waitMs apply to single-contract inspect only; use fleet.contract.events for multi-contract waits.');
    const contracts = await Promise.all(contractIds.map(async id => {
      try { return await inspectOnce({ contractId: id }); }
      catch (cause) {
        return { contractId: id, ok: false, error: { code: cause?.code || 'FLEET_V5_CONTRACT_INSPECT_FAILED', message: String(cause?.message || 'Contract inspection failed.') } };
      }
    }));
    const errorCount = contracts.filter(row => row?.ok === false || row?.error).length;
    return { batch: true, count: contracts.length, foundCount: contracts.length - errorCount, errorCount, contracts };
  }

  async function inspect(args = {}) {
    if (args?.contractIds !== undefined) return inspectBatch(args);
    const { sinceRevision, waitMs } = args;
    if (sinceRevision === undefined && waitMs === undefined) return inspectOnce(args);
    if (sinceRevision !== undefined && !(Number.isSafeInteger(sinceRevision) && sinceRevision >= 0))
      error('FLEET_V5_INSPECT_WAIT_INVALID', 'sinceRevision must be a non-negative integer.');
    if (waitMs !== undefined && !(Number.isSafeInteger(waitMs) && waitMs >= 0 && waitMs <= MAX_INSPECT_WAIT_MS))
      error('FLEET_V5_INSPECT_WAIT_INVALID', `waitMs must be an integer from 0 through ${MAX_INSPECT_WAIT_MS}.`);
    const selector = { contractId: args.contractId, idempotencyKey: args.idempotencyKey };
    const deadline = Date.now() + (waitMs || 0);
    let record = await inspectOnce(selector);
    const baseline = sinceRevision ?? record.revision;
    while (!(record.revision > baseline) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(INSPECT_POLL_MS, Math.max(1, deadline - Date.now()))));
      record = await inspectOnce(selector);
    }
    return { ...record, changed: record.revision > baseline };
  }

  // Native control and unexpected worker exit call this. It is not a lead poll:
  // one pass materializes every indexed contract and appends lead events.
  let reconcileChain = Promise.resolve();
  let queuedReconcile = null;
  function memoryIntegrityWitness() {
    if (typeof store.memoryIntegrityWitness !== 'function') return null;
    try { return store.memoryIntegrityWitness() ?? null; } catch { return null; }
  }
  function verifyDecodedEntryIntact(settled) {
    if (typeof store.verifyMemoryDigest !== 'function') return false;
    const { key, headHash } = settled;
    const cached = verifiedEvidenceMeta.get(key);
    const deps = cached && cached.valueHash === headHash ? cached.deps : settled.deps;
    if (!Array.isArray(deps)) return false;
    const witness = memoryIntegrityWitness();
    if (witness !== null && witness === settled.integrityWitness) return true;
    if (!store.verifyMemoryDigest({ namespace: NAMESPACE, key, expectedHash: headHash })) {
      deleteDecodedRecord(key);
      return false;
    }
    for (const dep of deps) {
      if (!store.verifyMemoryDigest(dep)) {
        deleteDecodedRecord(key);
        return false;
      }
    }
    if (witness !== null && witness !== memoryIntegrityWitness()) {
      deleteDecodedRecord(key);
      return false;
    }
    settled.integrityWitness = witness;
    return true;
  }
  function hydratePersistedSettledTerminal(contractId, { controlRevision, usageRevision, compactLanes, compactTasks, compactAsks, terminalLaneSig }) {
    if (controlRevision === null || usageRevision === null || !compactLanes || !compactTasks) return null;
    let key = contractKeys.get(contractId) || null;
    if (!key && typeof contractEvents.idempotencyKeyOf === 'function') {
      const idemp = contractEvents.idempotencyKeyOf(contractId);
      if (typeof idemp === 'string' && idemp.length > 0 && `fc_${hash(idemp).slice(0, 32)}` === contractId) {
        key = keyFor(idemp);
      }
    }
    if (!key) return null;
    const headRow = store.getMemory({ namespace: NAMESPACE, key });
    const head = headRow?.value;
    if (!head || typeof head !== 'object' || typeof headRow?.valueHash !== 'string' || head.contractId !== contractId) return null;
    if (!['completed', 'cancelled', 'closed'].includes(head.status)) return null;
    if (head.inspectError || head.accountBindingError || head.operationalObservationError) return null;
    if (head.operation && !['confirmed', 'reconciled'].includes(head.operation.status)) return null;
    if (Number.isSafeInteger(head.execution?.controlRevision) && head.execution.controlRevision > controlRevision) return null;
    const nodeId = typeof head.execution?.nodeId === 'string' ? head.execution.nodeId : null;
    if (nodeId && compactAsks && Object.values(compactAsks).some(ask => ask?.nodeId === nodeId && ask?.status === 'open')) return null;
    const nativeTask = nodeId ? compactTasks[nodeId] : null;
    if (nativeTask && nativeTask.lane === contractId) {
      if (head.status === 'completed') {
        if (nativeTask.status !== 'completed' || nativeTask.taskRevision !== head.execution?.taskRevision) return null;
      } else if (['assigned', 'verifying'].includes(nativeTask.status)) {
        return null;
      }
    }
    const laneCounts = Object.hasOwn(compactLanes, contractId) ? compactLanes[contractId] : null;
    if (laneCounts) {
      if (head.status === 'completed') {
        if (laneCounts.queued !== 0 || laneCounts.active !== 0 || laneCounts.held !== 0 || !(laneCounts.done > 0)) return null;
      } else if (head.execution?.status !== 'closed') {
        return null;
      }
    } else if (head.status !== 'cancelled' && head.status !== 'closed' && !Number.isSafeInteger(head.execution?.controlRevision)) {
      return null;
    }
    const deps = [];
    const seenDeps = new Set();
    const trackDep = (namespace, depKey) => {
      const partRow = store.getMemory({ namespace, key: depKey });
      if (!partRow || typeof partRow.valueHash !== 'string') return null;
      if (namespace === recordParts.PART_NAMESPACE && partRow.value?.released === true) return null;
      const depId = `${namespace}:${depKey}`;
      if (!seenDeps.has(depId)) {
        seenDeps.add(depId);
        deps.push({ namespace, key: depKey, expectedHash: partRow.valueHash });
      }
      return partRow;
    };
    if (Array.isArray(head.storageParts)) {
      for (const entry of head.storageParts) {
        for (const partKey of entry.text || [entry.part]) {
          if (!trackDep(NAMESPACE, partKey)) return null;
        }
      }
    }
    if (head.parts !== undefined) {
      if (!head.parts || typeof head.parts !== 'object' || Array.isArray(head.parts)) return null;
      const partDigestHex = val => (typeof val === 'string' && /^[a-f0-9]{64}$/.test(val)) ? val
        : (val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 1
          && Array.isArray(val.__fleetPartDigestV1) && val.__fleetPartDigestV1.length === 4
          && val.__fleetPartDigestV1.every(w => typeof w === 'string' && /^[a-f0-9]{16}$/.test(w)))
          ? val.__fleetPartDigestV1.join('') : null;
      for (const [pPath, pDesc] of Object.entries(head.parts)) {
        if (!pPath || !pDesc || typeof pDesc !== 'object' || Array.isArray(pDesc)) return null;
        const dHex = partDigestHex(pDesc.sha256);
        if (!dHex || !Number.isSafeInteger(pDesc.pieces) || pDesc.pieces < 1 || !Number.isSafeInteger(pDesc.at) || pDesc.at < 1) return null;
        for (let n = 1; n <= pDesc.pieces; n++) {
          if (!trackDep(recordParts.PART_NAMESPACE, `${key}/${pPath}/${pDesc.at}/${dHex}/${n}`)) return null;
        }
      }
    }
    let folderSettled = head.status === 'cancelled' || head.status === 'closed';
    if (!folderSettled) {
      let checkedStatus = head.checkedOutcome?.status;
      let contractObj = head.contract;
      if (checkedStatus === undefined && head.parts?.checkedOutcome) {
        try {
          const full = read(key, { metaOnly: true })?.value;
          checkedStatus = full?.checkedOutcome?.status;
          contractObj = full?.contract;
        } catch { return null; }
      }
      if (checkedStatus === 'verified') {
        folderSettled = true;
      } else {
        if (contractObj === undefined && (head.parts?.contract || Array.isArray(head.storageParts))) {
          try { contractObj = read(key, { metaOnly: true })?.value?.contract; } catch { return null; }
        }
        if (contractObj && typeof contractObj === 'object' && !declaredFolder(contractObj)) {
          folderSettled = true;
        }
      }
    }
    if (!folderSettled) return null;
    contractKeys.set(contractId, key);
    const entry = {
      key,
      headHash: headRow.valueHash,
      deps,
      controlRevision,
      usageRevision,
      nodeId,
      laneSig: terminalLaneSig(contractId, nodeId),
    };
    settledTerminalReconciles.set(contractId, entry);
    return entry;
  }
  async function reconcileOnce() {
    if (generation !== 6 || !contractEvents) return { reconciled: 0 };
    let controlRevision = null;
    let usageRevision = null;
    let compactLanes = null;
    let compactTasks = null;
    let compactAsks = null;
    try {
      const compactControl = await control.request({ action: 'read', view: 'compact' });
      if (Number.isSafeInteger(compactControl?.revision)) {
        controlRevision = compactControl.revision;
        compactLanes = compactControl.laneItems && typeof compactControl.laneItems === 'object' ? compactControl.laneItems : {};
        compactTasks = compactControl.tasks && typeof compactControl.tasks === 'object' ? compactControl.tasks : {};
        compactAsks = compactControl.asks && typeof compactControl.asks === 'object' ? compactControl.asks : {};
      }
      const compactUsage = await control.request({ action: 'usage-read', limit: 1 });
      if (Number.isSafeInteger(compactUsage?.revision)) usageRevision = compactUsage.revision;
      else if (compactUsage?.enabled === false) usageRevision = 0;
    } catch { /* fallback to full per-contract inspect */ }
    const terminalLaneSig = (cid, nid) => (compactLanes && compactTasks)
      ? JSON.stringify([compactLanes[cid] ?? null, nid ? (compactTasks[nid] ?? null) : null])
      : null;
    let reconciled = 0;
    for (const contractId of contractEvents.contracts()) {
      let settled = settledTerminalReconciles.get(contractId);
      if (!settled) {
        settled = hydratePersistedSettledTerminal(contractId, {
          controlRevision,
          usageRevision,
          compactLanes,
          compactTasks,
          compactAsks,
          terminalLaneSig,
        });
        if (settled) {
          reconciled += 1;
          await new Promise(resolve => setImmediate(resolve));
          continue;
        }
      }
      const sameTreeRevs = settled && controlRevision !== null && usageRevision !== null
        && settled.controlRevision === controlRevision && settled.usageRevision === usageRevision;
      const sameLaneState = !sameTreeRevs && settled && settled.laneSig !== null
        && terminalLaneSig(contractId, settled.nodeId) === settled.laneSig;
      if (sameTreeRevs || sameLaneState) {
        let intact = false;
        try { intact = verifyDecodedEntryIntact(settled); }
        catch { deleteDecodedRecord(settled.key); }
        if (intact) {
          reconciled += 1;
          await new Promise(resolve => setImmediate(resolve));
          continue;
        }
        settledTerminalReconciles.delete(contractId);
      }
      try {
        const inspected = await inspectOnce({ contractId }, true);
        reconciled += 1;
        const key = contractKeys.get(contractId);
        const cached = key ? verifiedEvidenceMeta.get(key) : null;
        const folderSettled = !declaredFolder(inspected?.contract)
          || inspected?.status === 'cancelled' || inspected?.status === 'closed'
          || inspected?.checkedOutcome?.status === 'verified';
        if (cached && controlRevision !== null && usageRevision !== null
            && ['completed', 'cancelled', 'closed'].includes(inspected?.status)
            && folderSettled
            && !inspected.inspectError && !inspected.accountBindingError && !inspected.operationalObservationError
            && (!inspected.operation || ['confirmed', 'reconciled'].includes(inspected.operation.status))) {
          const nodeId = typeof inspected?.execution?.nodeId === 'string' ? inspected.execution.nodeId : null;
          settledTerminalReconciles.set(contractId, {
            key,
            headHash: cached.valueHash,
            controlRevision,
            usageRevision,
            nodeId,
            laneSig: terminalLaneSig(contractId, nodeId),
          });
        } else {
          settledTerminalReconciles.delete(contractId);
        }
      } catch {
        settledTerminalReconciles.delete(contractId);
        /* a later native commit retries; one contract must not block the rest */
      }
      // Retain every indexed contract while allowing pending hub I/O to run.
      // Resolved native promises alone do not yield the event-loop turn.
      await new Promise(resolve => setImmediate(resolve));
    }
    if (reconciled > 0 && waitingKnown !== false) admitWaiting().catch(() => {});
    return { reconciled };
  }
  function reconcileLeadAlerts() {
    // Callers sharing a not-yet-started pass need the same fresh observation.
    // Clear the slot when it starts: a native change during that pass must
    // queue a subsequent complete pass, including contracts already visited.
    if (queuedReconcile) return queuedReconcile;
    const begin = () => { queuedReconcile = null; return reconcileOnce(); };
    const run = reconcileChain.then(begin, begin);
    queuedReconcile = run;
    reconcileChain = run.catch(() => {});
    return run;
  }
  async function events({ sinceSeq = 0, waitMs = 0 } = {}) {
    if (generation !== 6 || !contractEvents) error('FLEET_V6_CONTRACT_EVENTS_UNAVAILABLE', 'Contract lead alerts require Fleet V6.');
    if (!(Number.isSafeInteger(sinceSeq) && sinceSeq >= 0))
      error('FLEET_V6_CONTRACT_EVENTS_INVALID', 'sinceSeq must be a non-negative integer.');
    if (!(Number.isSafeInteger(waitMs) && waitMs >= 0 && waitMs <= MAX_INSPECT_WAIT_MS))
      error('FLEET_V6_CONTRACT_EVENTS_INVALID', `waitMs must be an integer from 0 through ${MAX_INSPECT_WAIT_MS}.`);
    await reconcileLeadAlerts();
    return contractEvents.wait({ since: sinceSeq, waitMs });
  }

  // Asks (once per ask id), reconciled answers and amendments, failed Fleet
  // checks (once per task revision and check id) and rework assessments (once
  // per task revision) are the ambiguity a contract actually cost. A finished
  // contract also gets the after view.
  function recordReviewEvents(record, rows) {
    let next = record;
    for (const ask of record.asks || [])
      next = withEvent(next, { type: 'ask', askId: ask.id, taskRevision: ask.taskRevision, resolves: [], at: ask.filedAt || now() },
        event => event.type === 'ask' && event.askId === ask.id);
    const operation = next.operation;
    if (operation?.kind === 'answer' && operation.status === 'reconciled')
      next = recordAnswer(next, operation, operation.answeredAt || now());
    if (operation?.kind === 'amend' && operation.status === 'reconciled' && operation.amendment)
      next = withEvent(next, amendmentEvent(operation.amendment), event => event.type === 'amendment' && event.marker === operation.amendment.marker);
    for (const item of rows) {
      if (!Number.isSafeInteger(item.taskRevision)) continue;
      for (const check of item.verification?.checks || []) if (check.status === 'failed')
        next = withEvent(next, { type: 'check-failure', checkId: check.id, taskRevision: item.taskRevision, resolves: [], at: now() },
          event => event.type === 'check-failure' && event.checkId === check.id && event.taskRevision === item.taskRevision);
      if (item.assessment === 'rework')
        next = withEvent(next, { type: 'rework', taskRevision: item.taskRevision, resolves: [], at: now() },
          event => event.type === 'rework' && event.taskRevision === item.taskRevision);
    }
    if (['completed', 'held', 'closed', 'cancelled'].includes(record.status)) {
      const report = rows.map(item => item.workerReport).filter(value => typeof value === 'string' && value).join('\n\n');
      next = { ...next, review: { ...next.review, after: contractReview.afterView(next.review.before, next.review.events, report, record.composition,
        next.review.determinacy, rows) } };
    }
    return next;
  }

  // Legacy records can lose their original contract checks when V5 merges an
  // amendment. Only a complete, revision-fenced native job AND task history
  // can fill that gap. Neither a compact recent window nor a caller flag is
  // evidence of completeness. All reads precede the amendment intent/effects.
  async function recoverLegacyCheckHistory(record, retained) {
    const unknown = () => error('FLEET_V5_CHECK_HISTORY_UNKNOWN',
      'Complete matching native job and task history is required to recover legacy check identities.');
    const MAX_ROWS = 100000, PAGE_SIZE = 1000;
    const nativeRead = await control.request({ action: 'read', nodeId: record.execution.nodeId, view: 'full' });
    const revision = nativeRead?.revision;
    if (!Number.isSafeInteger(revision) || revision < 0 || !nativeRead.nativeIdentity
        || typeof nativeRead.nativeIdentity.actor !== 'string' || typeof nativeRead.nativeIdentity.treeKey !== 'string'
        || !Number.isSafeInteger(record.execution.controlRevision) || revision < record.execution.controlRevision
        || record.execution.jobId !== record.contractId) unknown();
    const identity = nativeRead.nativeIdentity;
    let historyRevision = null;
    const pageRows = async (kind) => {
      const rows = []; let offset = 0, total = null;
      for (let pageN = 0; pageN <= MAX_ROWS / PAGE_SIZE; pageN++) {
        let result;
        try {
          result = await control.request(kind === 'items'
            ? { action: 'job-read', id: record.execution.jobId, view: 'full', offset, limit: PAGE_SIZE, expectedRevision: revision,
                ...(historyRevision === null ? {} : { expectedHistoryRevision: historyRevision }) }
            : { action: 'history-read', kind: 'tasks', offset, limit: PAGE_SIZE,
                ...(historyRevision === null ? {} : { expectedHistoryRevision: historyRevision }) });
        } catch (cause) {
          if (['FLEET_HISTORY_UNAVAILABLE', 'FLEET_HISTORY_STALE_REVISION', 'FLEET_CONTROL_STALE_REVISION', 'FLEET_LANE_UNKNOWN'].includes(cause.code)) unknown();
          throw cause;
        }
        const page = result?.page, entries = kind === 'items' ? result?.items : result?.entries;
        if (result?.revision !== revision || !Number.isSafeInteger(result.historyRevision) || result.historyRevision < 0
            || historyRevision !== null && result.historyRevision !== historyRevision
            || kind === 'items' && (result.id !== record.execution.jobId || result.nodeId !== record.execution.nodeId)
            || kind === 'tasks' && (result.kind !== 'tasks' || result.id !== '')
            || !page || page.offset !== offset || !Number.isSafeInteger(page.total) || page.total < 0 || page.total > MAX_ROWS
            || total !== null && page.total !== total || !Array.isArray(entries) || entries.length > PAGE_SIZE
            || page.returned !== entries.length || offset + entries.length > page.total
            || kind === 'items' && result.counts?.total !== page.total
            || kind === 'tasks' && nativeRead.historyCounts?.tasks !== page.total) unknown();
        historyRevision = result.historyRevision; total = page.total;
        rows.push(...entries);
        if (page.nextOffset === null) {
          if (rows.length !== total) unknown();
          return rows;
        }
        if (!entries.length || page.nextOffset !== offset + entries.length) unknown();
        offset = page.nextOffset;
      }
      unknown();
    };
    const items = await pageRows('items'), retiredTasks = await pageRows('tasks');
    const task = nativeRead.tasks?.[record.execution.nodeId];
    if (!task || task.lane !== record.execution.jobId) unknown();
    const tasks = [...retiredTasks.filter(row => row.nodeId === record.execution.nodeId), task];
    const amendments = record.amendments || [];
    const appended = amendments.filter(row => row.appendedWork === true);
    const originalTasks = record.composition?.tasks || [];
    if (!Array.isArray(originalTasks)) unknown();
    const originalCount = originalTasks.length || 1;
    if (items.length !== originalCount + appended.length || !items.length
        || amendments.some((row, index) => !Number.isSafeInteger(row.revision) || row.revision < 1
          || index > 0 && row.revision <= amendments[index - 1].revision
          || row.marker !== `[fleet-v5-amendment:${record.contractId}:${row.revision}]`
          || typeof row.appendedWork !== 'boolean')) unknown();
    const definitions = new Map(retained.definitions), seenRevisions = new Set();
    const add = checks => {
      let normalized;
      try { normalized = taskResults.requirements({ checks: withoutCovers(checks) }).checks || []; }
      catch { unknown(); }
      for (const check of normalized) {
        const prior = definitions.get(check.id);
        if (prior && stable(prior) !== stable(check))
          error('FLEET_V5_CHECK_HISTORY_AMBIGUOUS', 'Native and retained legacy check definitions disagree.');
        definitions.set(check.id, check);
      }
    };
    for (const [index, item] of items.entries()) {
      if (item.n !== index + 1 || typeof item.text !== 'string' || !item.requirements
          || !['queued', 'active', 'done', 'held'].includes(item.status)) unknown();
      if (item.status === 'queued') {
        if (item.taskRevision !== undefined) unknown();
      } else {
        if (!Number.isSafeInteger(item.taskRevision) || item.taskRevision < 1 || seenRevisions.has(item.taskRevision)) unknown();
        seenRevisions.add(item.taskRevision);
        const bound = tasks.filter(row => row.taskRevision === item.taskRevision);
        if (bound.length !== 1 || bound[0].lane !== record.execution.jobId || bound[0].laneItem !== item.n
            || stable(bound[0].requirements) !== stable(item.requirements)) unknown();
        const prefix = `Lane ${record.execution.jobId}, task ${item.n} of `;
        const header = typeof bound[0].text === 'string' && bound[0].text.startsWith(prefix) ? bound[0].text.slice(prefix.length) : '';
        const match = /^([1-9][0-9]*): /.exec(header);
        if (!match || Number(match[1]) < item.n || Number(match[1]) > items.length || header.slice(match[0].length) !== item.text) unknown();
      }
      if (index < originalCount) {
        const origin = originalTasks[index];
        if (item.text.includes('[fleet-v5-amendment:') || origin && (origin.item !== item.n || !Array.isArray(origin.checks)
            || origin.checks.some(id => !item.requirements.checks?.some(check => check.id === id)))) unknown();
      } else {
        const amendment = appended[index - originalCount];
        const pending = record.operation?.amendment;
        const source = amendment.workBinding || (pending?.revision === amendment.revision && pending.marker === amendment.marker
          && stable(pending.patch) === stable(amendment.patch)
          ? { workText: pending.workText, requirements: pending.nextContract?.requirements, nativeIdentity: pending.nativeIdentity } : null);
        if (!source || amendment.workItemN !== undefined && amendment.workItemN !== item.n
            || item.text !== source.workText || !item.text.startsWith(amendment.marker + ' ')
            || stable(item.requirements) !== stable(source.requirements)
            || source.nativeIdentity && stable(source.nativeIdentity) !== stable(identity)) unknown();
        // Declared amendment checks must be present under their exact IDs. V5
        // prefixed composition IDs and later unprefixed IDs are never aliases.
        const declared = [...(amendment.patch?.checks || []), ...(amendment.patch?.requirements?.checks || [])];
        for (const check of declared) {
          const normalized = taskResults.requirements({ checks: withoutCovers([check]) }).checks[0];
          if (!item.requirements.checks?.some(row => stable(row) === stable(normalized))) unknown();
        }
      }
      add(item.requirements.checks || []);
    }
    if (!items.some(item => item.n === task.laneItem && item.taskRevision === task.taskRevision)) unknown();
    // Re-read after all pages so even a one-page history cannot mix snapshots.
    const finalRead = await control.request({ action: 'read', nodeId: record.execution.nodeId, view: 'full' });
    if (finalRead?.revision !== revision || stable(finalRead.nativeIdentity) !== stable(identity)
        || stable(finalRead.tasks?.[record.execution.nodeId]) !== stable(task)) unknown();
    let fence;
    try { fence = await control.request({ action: 'history-read', kind: 'tasks', offset: 0, limit: 1, expectedHistoryRevision: historyRevision }); }
    catch (cause) { if (cause.code === 'FLEET_HISTORY_STALE_REVISION') unknown(); throw cause; }
    if (fence?.revision !== revision || fence.historyRevision !== historyRevision) unknown();
    return { definitions, complete: true, nativeRevision: revision };
  }

  async function amend({ contractId, expectedRevision, expectedControlRevision, patch, resolves, resolvesWorkItems } = {}, caller) {
    assertObject(patch, 'patch');
    const current = await findById(contractId);
    enforceWholeGoalGate([current.value?.contract, patch].filter(Boolean), caller);
    const resolved = validateResolves(resolves, current.value);
    const intentRevision = Number.isSafeInteger(current.value.intentRevision) ? current.value.intentRevision : current.value.revision;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < intentRevision || expectedRevision > current.value.revision)
      error('FLEET_V5_STALE_REVISION', 'The contract changed before amendment.');
    if (!current.value.execution?.jobId || ['cancelled', 'closed', 'unknown', 'failed', 'preparing'].includes(current.value.status)
        || ['pending', 'unknown'].includes(current.value.operation?.status))
      error('FLEET_V5_AMEND_UNAVAILABLE', 'This contract has no amendable native job state; inspect or create a new contract.');
    if (expectedControlRevision !== undefined && (!Number.isSafeInteger(expectedControlRevision) || expectedControlRevision < 0))
      error('FLEET_V5_CONTROL_REVISION_INVALID', 'expectedControlRevision must be a nonnegative whole Fleet revision when supplied.');
    // A lead turn cannot change a job's effort by hand (EFFORT-SPEC 2.8): an effort value in an amendment that comes
    // from one of the engine's lead turns is not read. The rest of the amendment goes ahead, and the step-up rule
    // below still applies by itself. An amendment that held nothing else is refused with the reason.
    if ((patch.productEffort !== undefined || patch.userEffort !== undefined) && effortOriginFor(caller)) {
      const { productEffort: _level, userEffort: _alias, ...rest } = patch;
      if (!Object.values(rest).some(value => value !== undefined))
        error('FLEET_V6_EFFORT_UPDATE_REFUSED', 'TEHarness sets the effort of a job from its request by itself; an amendment from a lead turn cannot change it. Amend the objective, scope, rules, inputs, outputs, checks or requirements instead.');
      patch = rest;
    }
    const patchKeys = ['productEffort', 'userEffort', 'objective', 'scope', 'rules', 'requirements', 'inputs', 'outputs', 'checks', 'persistChecks', 'definitionOfDone', 'ownerDecisionClasses'];
    if (!patchKeys.some(key => patch[key] !== undefined)) error('FLEET_V5_PATCH_INVALID', 'Amendment must change objective, scope, rules, inputs, outputs, checks, requirements or ownerDecisionClasses.');
    for (const key of ['objective', 'definitionOfDone']) if (patch[key] !== undefined && (typeof patch[key] !== 'string' || !patch[key].trim()))
      error('FLEET_V5_PATCH_INVALID', `${key} must be nonempty text.`);
    let effortUpdate=null, nextSelection=null;
    // A written value is one of the nine choices (or the old spelling). With none written, a job under an Auto choice
    // whose own completion check failed or whose reviewer rejected it is redone one level higher: code decides the
    // step (fleet-product-effort.js stepUp), the lead does not. A step the retained job cannot take right now is
    // skipped and the amendment goes ahead unchanged.
    let level=patch.productEffort ?? patch.userEffort, effortChange=null, autoStep=null;
    if(level!==undefined){
      const choice=effortLib.effortChoiceOf(level);
      if(!choice) error('FLEET_V6_EFFORT_UPDATE_REFUSED','A prospective update requires one of the nine task effort choices: auto, auto-fast, auto-ultrafast, low, medium, high, xhigh, max or ultra.');
      const facts=effortLib.jobFacts({contract:current.value.contract});
      const resolved=effortLib.resolveJobEffort({written:choice,facts});
      effortChange={effortChoice:choice,widthMode:resolved.widthMode,effortSizing:resolved.effortSizing,parts:facts.parts};
      level=resolved.productEffort;
    } else {
      autoStep=pendingAutoStep(current.value);
      if(autoStep && autoStep.level!==current.value.contract.productEffort){
        level=autoStep.level;
        effortChange={effortChoice:current.value.effortChoice,widthMode:current.value.widthMode,effortSizing:autoStep.sizing,
          parts:effortLib.jobFacts({contract:current.value.contract}).parts,step:{cause:autoStep.cause,failure:autoStep.failure}};
      }
    }
    if(level!==undefined){ try {
      const actor=require('./fleet-v6-owned-recovery').principal(caller,{strict:true});
      if(generation!==6 || !actor || actor.principalId!==current.value.ownedExecution?.owner?.principalId)
        error('FLEET_V6_RECOVERY_FOREIGN_OWNER','Only the authenticated retained owner can change prospective task effort.');
      if(patch.productEffort!==undefined && patch.userEffort!==undefined && patch.productEffort!==patch.userEffort)
        error('FLEET_V5_EFFORT_CONFLICT','Task effort aliases must agree.');
      if(current.value.contract.constraints?.maxAgents!==undefined)
        error('FLEET_V6_EFFORT_UPDATE_REFUSED','This contract has a separate agent constraint; retain it and submit a new explicitly constrained contract.');
      const lib=require('./fleet-prospective-effort');
      const policy=lib.policy(current.value.selection,level,contractId,effortChange.widthMode!=='level'?{parts:effortChange.parts,mode:effortChange.widthMode,...(effortChange.effortChoice.endsWith('-normal')?{soloDefault:true}:{})}:null);
      nextSelection=lib.selection(current.value.selection,level,policy);
      const native=await control.request({action:'read',nodeId:current.value.execution.nodeId,view:'full'});
      const before=native.executionBindings?.[current.value.execution.nodeId];
      if(!before || !['paused','stopped'].includes(before.state) || before.turn!=='none'
          || !['completed','held'].includes(before.taskStatus) || before.pendingConfiguration
          || require('./fleet-v6-owned-recovery').currentStop(native,before)?.quiescence!=='confirmed')
        error('FLEET_V6_EFFORT_UPDATE_REFUSED','Pause the terminal task with native quiescence before changing prospective effort.');
      const owned=current.value.ownedExecution.snapshot, recovery=require('./fleet-v6-owned-recovery');
      const job=await control.request({action:'job-read',id:current.value.execution.jobId,view:'full'});
      const task=native.tasks?.[current.value.execution.nodeId];
      const priorAmendment=(current.value.amendments||[]).findLast(a=>a.workItemN===before.laneItem && a.appendedWork);
      const amended=priorAmendment && amendmentWorkEvidence(current.value,{...priorAmendment,changesWork:true,
        workText:priorAmendment.workBinding?.workText,nextContract:{requirements:priorAmendment.workBinding?.requirements},
        nativeIdentity:priorAmendment.workBinding?.nativeIdentity,rules:priorAmendment.patch?.rules||{}},job,native);
      if(job.revision!==native.revision || before.binding.jobId!==contractId || task?.lane!==contractId
          || !(owned?.binding.taskRevision===before.binding.taskRevision &&
              (recovery.sameAnchor(owned,before) || recovery.administrativeAnchor(owned,before,native))
            || amended && recovery.amendedAnchor(owned,before,job))
          || !job.items?.some(i=>i.n===before.laneItem && i.taskRevision===before.binding.taskRevision
            && stable(i.requirements)===stable(task.requirements)))
        error('FLEET_V6_RECOVERY_IDENTITY_MISMATCH','The prospective effort target is not the retained owned task.');
      effortUpdate={schema:'ai.toolsenabled/fleet-prospective-effort/v1',ownerPrincipalId:actor.principalId,productEffort:level,before,previousPolicy:current.value.selection.workforce
        ? require('./fleet-v5-workforce').normalize(current.value.selection.workforce,{contractId}) : null,policy,
        effortChoice:effortChange.effortChoice,widthMode:effortChange.widthMode,
        ...(effortChange.effortSizing?{effortSizing:{...effortChange.effortSizing}}:{}),...(effortChange.step?{step:effortChange.step}:{}),
        ...(effortChange.widthMode!=='level'?{auto:{parts:effortChange.parts,mode:effortChange.widthMode,...(effortChange.effortChoice.endsWith('-normal')?{soloDefault:true}:{})}}:{})};
    } catch(stepRefusal) {
      // Only a step the code proposed may be skipped; a value the caller wrote keeps its refusal.
      if(!effortChange?.step) throw stepRefusal;
      level=undefined; effortUpdate=null; nextSelection=null; effortChange=null;
    } }
    const amendedScope = patch.scope === undefined ? null : normalizeScope(patch.scope);
    const newRules = validateRules(patch.rules);
    const previousRequirements = current.value.contract.requirements || normalizedRequirements(current.value.contract);
    // normalizedRequirements does not retain workspaceRoot (native admission
    // data), so the prepared worker's workspace is the retained canonical
    // scope.folder. A legacy retained workspaceRoot is accepted only when it
    // agrees with that folder; a conflict proves no workspace identity.
    const currentScope = normalizeScope(current.value.contract.scope);
    const legacyWorkspace = previousRequirements.workspaceRoot ?? null;
    const preservedWorkspace = currentScope.folder !== null && legacyWorkspace !== null && legacyWorkspace !== currentScope.folder
      ? undefined : currentScope.folder ?? legacyWorkspace;
    // A restated folder must be exactly the preserved one; text-only scope
    // must not drop a retained folder from the contract.
    if (amendedScope && (amendedScope.folder !== null
      ? preservedWorkspace === undefined || amendedScope.folder !== preservedWorkspace
      : currentScope.folder !== null))
      error('FLEET_V5_AMEND_WORKSPACE_UNSUPPORTED', 'A prepared native worker cannot change workspaces during amendment; submit a new contract for a different authorized workspace.');
    if (amendedScope?.folder
        && (typeof authorizeWorkspace !== 'function' || await authorizeWorkspace(amendedScope.folder) !== amendedScope.folder))
      error('FLEET_V5_WORKSPACE_REFUSED', 'The amended workspace is not the exact current native workspace authorized by Fleet.');
    const patchRequirements = normalizedRequirementPatch(patch, currentScope.prompt);
    const previousScope = previousRequirements.scope || currentScope.prompt;
    const requestedScope = amendedScope?.prompt
      || (patchRequirements.scope !== currentScope.prompt ? patchRequirements.scope : null);
    const scopeChanged = Boolean(requestedScope && requestedScope !== currentScope.prompt);
    const nextScope = scopeChanged ? `${previousScope}\nAmended authorized scope: ${requestedScope}` : previousScope;
    const nextCriterion = patch.definitionOfDone ? `\nDefinition of done: ${patch.definitionOfDone}` : '';
    const priorChecks = activeCompletionChecks(current.value);
    let checkHistory = historicalChecks(current.value);
    if (!checkHistory.complete && patchRequirements.checks.length)
      checkHistory = await recoverLegacyCheckHistory(current.value, checkHistory);
    if (patch.persistChecks !== undefined && (!Array.isArray(patch.persistChecks) || patch.persistChecks.length > 32
        || patch.persistChecks.some(id => typeof id !== 'string' || !id.trim())
        || new Set(patch.persistChecks).size !== patch.persistChecks.length))
      error('FLEET_V5_PERSISTED_CHECK_INVALID', 'persistChecks must contain up to 32 unique existing check IDs.');
    const priorChecksById = new Map(priorChecks.map(check => [check.id, check]));
    const unknownPersistedChecks = (patch.persistChecks || []).filter(id => !priorChecksById.has(id));
    if (unknownPersistedChecks.length) {
      const activeHint = priorChecks.length ? ` Currently active check IDs: ${priorChecks.map(c => c.id).join(', ')}.` : ' No checks are currently active on this contract.';
      error('FLEET_V5_PERSISTED_CHECK_INVALID', `persistChecks names checks that are not currently active: ${unknownPersistedChecks.join(', ')}.${activeHint}`);
    }
    for (const check of patchRequirements.checks) {
      const prior = checkHistory.definitions.get(check.id);
      if (prior) mergeById([prior], [check]);
    }
    if (patchRequirements.checks.length && !checkHistory.complete)
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'This legacy contract has incomplete retired-check history; cannot safely introduce or reactivate check IDs.');
    const workChangeRequested = Boolean(effortUpdate) || (patch.objective !== undefined && patch.objective !== current.value.contract.objective)
      || scopeChanged || patchRequirements.inputs.length > 0 || patchRequirements.outputs.length > 0
      || patchRequirements.checks.length > 0 || Boolean(patch.definitionOfDone && patch.definitionOfDone !== current.value.contract.definitionOfDone)
      || (patch.persistChecks || []).length > 0;
    const activeChecks = workChangeRequested
      ? mergeById((patch.persistChecks || []).map(id => priorChecksById.get(id)), patchRequirements.checks)
      : priorChecks;
    const allCheckDefinitions = new Map(checkHistory.definitions);
    for (const check of patchRequirements.checks) allCheckDefinitions.set(check.id, check);
    const nextCheckIdentityHistory = checkIdentityHistory(allCheckDefinitions, checkHistory.complete);
    const mergedRequirements = taskResults.requirements({ scope: nextScope,
      ...(legacyWorkspace ? { workspaceRoot: legacyWorkspace } : {}),
      inputs: mergeById(previousRequirements.inputs, patchRequirements.inputs),
      outputs: mergeById(previousRequirements.outputs, patchRequirements.outputs),
      checks: activeChecks });
    if (nextCriterion) mergedRequirements.scope += nextCriterion;
    const rules = { ...(current.value.contract.rules || {}), ...newRules };
    const requirementsChanged = stable(mergedRequirements) !== stable(previousRequirements);
    const changesWork = Boolean(effortUpdate) || (patch.objective !== undefined && patch.objective !== current.value.contract.objective)
      || scopeChanged || requirementsChanged;
    const rulesChanged = Object.entries(newRules).some(([id, text]) => current.value.contract.rules?.[id] !== text);
    const nextClasses = patch.ownerDecisionClasses === undefined ? undefined : ownerDecisions.normalizeDeclaredClasses(patch.ownerDecisionClasses);
    const previousClasses = current.value.contract.ownerDecisionClasses;
    const classesChanged = nextClasses !== undefined && (!Array.isArray(previousClasses) || stable(previousClasses) !== stable(nextClasses));
    if (!changesWork && !rulesChanged && !classesChanged) error('FLEET_V5_PATCH_INVALID', 'The amendment contains no effective contract change; empty or identical edits are not recorded.');
    if (resolvesWorkItems !== undefined && (!Array.isArray(resolvesWorkItems) || resolvesWorkItems.length > 32
        || resolvesWorkItems.some(n => !Number.isSafeInteger(n) || n < 1) || new Set(resolvesWorkItems).size !== resolvesWorkItems.length))
      error('FLEET_V5_WORK_ITEM_RESOLUTION_INVALID', 'resolvesWorkItems must contain up to 32 unique positive native work item numbers.');
    if (resolvesWorkItems?.length && !changesWork)
      error('FLEET_V5_WORK_ITEM_RESOLUTION_INVALID', 'A held work item can be resolved only by an amendment that appends follow-up work.');
    const resolvedNativeItems = [];
    const resolutionRead = resolvesWorkItems?.length
      ? await control.request({ action: 'read', view: 'compact' }) : null;
    const resolutionRevision = resolutionRead
      ? currentControlRevision(resolutionRead, expectedControlRevision, 'held work resolution') : null;
    for (const n of resolvesWorkItems || []) {
      const observed = await control.request({ action: 'job-read', id: current.value.execution.jobId, view: 'full', offset: n - 1, limit: 1 });
      const item = observed?.id === current.value.execution.jobId && observed?.nodeId === current.value.execution.nodeId
        ? observed.items?.find(entry => entry.n === n) : null;
      if (observed?.revision !== resolutionRevision || item?.status !== 'held')
        error('FLEET_V5_WORK_ITEM_RESOLUTION_INVALID', `Native work item ${n} is not a retained held item of this contract's job.`);
      resolvedNativeItems.push({ jobId: current.value.execution.jobId, n, status: 'held',
        ...(Number.isSafeInteger(item.taskRevision) ? { taskRevision: item.taskRevision } : {}) });
    }
    const updatedContract = { ...current.value.contract, ...(patch.objective ? { objective: patch.objective } : {}), checks: activeChecks,
      scope: amendedScope ? structuredClone(patch.scope) : current.value.contract.scope,
      ...(patch.definitionOfDone ? { definitionOfDone: patch.definitionOfDone } : {}), rules, requirements: mergedRequirements,
      ...(nextClasses !== undefined ? { ownerDecisionClasses: nextClasses } : {}) };
    if(effortUpdate){
      updatedContract.productEffort=level; updatedContract.userEffort=level;
      updatedContract.workforce=structuredClone(effortUpdate.policy);
      updatedContract.coordination=structuredClone(effortUpdate.policy.coordination);
      updatedContract.resourceLimits={...updatedContract.resourceLimits}; delete updatedContract.resourceLimits.maxAgents;
    }
    const initialRead = await control.request({ action: 'read', view: 'compact' });
    const initialRevision = currentControlRevision(initialRead, expectedControlRevision, 'amendment');
    if (checkHistory.nativeRevision !== undefined && initialRevision !== checkHistory.nativeRevision)
      error('FLEET_V5_CHECK_HISTORY_UNKNOWN', 'Native history changed before the recovered amendment could be fenced.');
    if (resolutionRevision !== null && resolutionRevision !== initialRevision)
      error('FLEET_V5_STALE_REVISION', 'Native work changed while held-item resolution was being verified.');
    // Native reads are asynchronous. Progress-only inspect calls may advance
    // the public contract revision while this amendment is being prepared;
    // reload and rebase the intent only when its semantic fence is unchanged.
    let latest = await findById(contractId);
    const amendable = row => {
      const revision = Number.isSafeInteger(row.value.intentRevision) ? row.value.intentRevision : row.value.revision;
      if (revision !== intentRevision || row.value.revision < expectedRevision
          || ['cancelled', 'closed', 'unknown', 'failed', 'preparing'].includes(row.value.status)
          || ['pending', 'unknown'].includes(row.value.operation?.status)
          || stable(row.value.contract) !== stable(current.value.contract))
        error('FLEET_V5_STALE_REVISION', 'The contract changed before amendment intent could be saved.');
    };
    amendable(latest);
    // Re-run only when the check, task or input digest changed. A rules-only
    // amendment keeps the retained result. A new or changed completion command
    // that passes on an empty or omitted workspace refuses the amendment
    // before any native rule or work mutation, unless that check and digest
    // were waived.
    // Max-Ship: judged asynchronously as feedback only (maxShipJob); the amendment is never blocked or refused.
    const maxShipAmend = maxShipJob(latest.value);
    const amendGateCandidate = { ...latest.value, contract: updatedContract };
    const refreshedDeterminacy = await computeDeterminacy(amendGateCandidate, { maxShip: maxShipAmend, later: maxShipAmend });
    // Determinacy can yield while inspect retains progress. Rebase the pending
    // intent on that exact row, without retrying any native mutation.
    latest = await findById(contractId);
    amendable(latest);
    const amendedRecord = { ...latest.value, contract: updatedContract, ...(refreshedDeterminacy ? { determinacy: refreshedDeterminacy } : {}) };
    const amendmentWaivers = waiversFor(amendedRecord, amendedRecord.determinacy);
    let amendmentDeterminacyFeedback = null;
    if (refreshedDeterminacy) {
      const introduced = new Set(introducedGateChecks(activeCompletionChecks(latest.value), activeCompletionChecks(amendedRecord)).map(check => check.id));
      const amendmentFailures = failingGateRows(amendedRecord, refreshedDeterminacy, amendmentWaivers).filter(row => introduced.has(row.id));
      if (amendmentFailures.length && !maxShipAmend) refuseDeterminacy('amend', amendmentFailures, refreshedDeterminacy.digest);
      // The feedback describes every completion check of the amended contract, not only the ones it introduced.
      amendmentDeterminacyFeedback = maxShipAmend
        ? determinacyFeedbackFor(failingGateRows(amendedRecord, refreshedDeterminacy, amendmentWaivers), refreshedDeterminacy) : null;
    } else if (maxShipAmend && declaredFolder(updatedContract)) {
      const amendDigest = determinacyLib.gateDigest(gateMaterial(amendedRecord));
      if (latest.value.determinacy?.digest !== amendDigest || !latest.value.determinacy?.run?.status) {
        amendmentDeterminacyFeedback = determinacyFeedbackFor([], null, amendDigest);
      }
    }
    const amendmentRevision = latest.value.revision + 1;
    const marker = `[fleet-v5-amendment:${contractId}:${amendmentRevision}]`;
    const compositionSource = { ...latest.value.contract, checks: [],
      requirements: { ...(latest.value.contract.requirements || {}), checks: [] } };
    const composedObjective = composedWork(compositionSource, compiledComposition(compositionSource)).contract.objective;
    const workText = changesWork ? `${marker} Follow-up to existing objective (${composedObjective}): ${patch.objective || 'Review existing work under the amended scope and retained requirements.'}` : null;
    const amendment = { revision: amendmentRevision, marker, workText, rules: newRules, changesWork,
      ...(effortUpdate?{effortUpdate:{...effortUpdate,marker},nextSelection,previousSelection:structuredClone(current.value.selection),previousSelectionReceipt:structuredClone(current.value.selectionReceipt),previousContract:structuredClone(current.value.contract)}:{}),
      ...(initialRead.nativeIdentity ? { nativeIdentity: structuredClone(initialRead.nativeIdentity) } : {}),
      ...(resolvesWorkItems !== undefined ? { resolvedWorkItems: [...resolvesWorkItems], resolvedNativeItems } : {}),
      patch: structuredClone(patch), nextContract: updatedContract, at: now(), ...(resolves !== undefined ? { resolves: resolved } : {}) };
    const pending = { ...latest.value, checkIdentityHistory: nextCheckIdentityHistory,
      revision: amendmentRevision, intentRevision: amendmentRevision, status: 'amending',
      operation: { kind: 'amend', status: 'pending', amendment }, updatedAt: now() };
    save(pending, latest.revision);
    // The store revision is not the contract revision. A legacy admission write
    // can advance the memory row without changing the contract's own revision.
    const storeRevision = latest.revision + 1;
    let ruleResult = null;
    try {
      let workResult = null, controlRevision = initialRevision;
      const callWithFreshControl = async (buildReq) => {
        for (let attempt = 0; ; attempt++) {
          if (attempt > 0 || (expectedControlRevision === undefined && refreshedDeterminacy !== null && controlRevision === initialRevision && !ruleResult)) {
            const freshRead = await control.request({ action: 'read', view: 'compact' });
            controlRevision = currentControlRevision(freshRead, expectedControlRevision, 'amendment');
          }
          try {
            return await control.request(buildReq(controlRevision), caller);
          } catch (err) {
            if (err?.code === 'FLEET_CONTROL_STALE_REVISION' && expectedControlRevision === undefined && attempt < JOB_STALE_RETRIES) continue;
            throw err;
          }
        }
      };
      if (rulesChanged) {
        ruleResult = await callWithFreshControl((rev) => ({ action: 'job-rule', id: current.value.execution.jobId, rules: newRules, expectedRevision: rev }));
      }
      if (changesWork) {
        if (rulesChanged) {
          const read = await control.request({ action: 'read', view: 'compact' });
          controlRevision = currentControlRevision(read, undefined, 'amendment work item');
        }
        workResult = await callWithFreshControl((rev) => ({ action: 'job-add', id: current.value.execution.jobId,
          workItems: [{ text: workText, requirements: mergedRequirements }], ...(effortUpdate?{effortUpdate:amendment.effortUpdate}:{}), expectedRevision: rev }));
      }
      let workEvidence = null;
      if (changesWork) {
        if (!Array.isArray(workResult?.lane?.items) && (workResult?.lane?.id !== pending.execution.jobId
            || workResult.lane.nodeId !== pending.execution.nodeId || !Number.isSafeInteger(workResult.revision)
            || workResult.revision <= controlRevision))
          error('FLEET_V5_AMENDMENT_WORK_UNKNOWN', 'The native compact append receipt did not identify the expected job and node.');
        const [job, nativeRead] = await Promise.all([
          // Older full mutation receipts already carry the native snapshot.
          // Compact receipts and held resolutions require a full job read.
          !amendment.resolvedWorkItems?.length && Array.isArray(workResult?.lane?.items) && workResult.lane.id === pending.execution.jobId
            && workResult.lane.nodeId === pending.execution.nodeId
            ? { ...workResult.lane, revision: workResult.revision }
            : control.request({ action: 'job-read', id: pending.execution.jobId, view: 'full' }),
          control.request({ action: 'read', nodeId: pending.execution.nodeId, view: 'full' })
        ]);
        workEvidence = amendmentWorkEvidence(pending, amendment, job, nativeRead, workResult?.revision ?? null);
        if (!workEvidence) error('FLEET_V5_AMENDMENT_WORK_UNKNOWN', 'The appended amendment does not have complete matching native marker, identity and requirement evidence; inspect without reappending.');
      }
      const done = { ...pending, revision: pending.revision + 1, status: 'amended', contract: updatedContract, ...effortFieldsAfter(effortUpdate, autoStep, pending),
        ...(effortUpdate?{operationalObservation:{schema:'ai.toolsenabled/fleet-v5-operational-observation/v1',status:'unknown',reason:'prospective-effort-update'},selection:nextSelection,selectionReceipt:{source:'native-prospective-effort',productEffort:level,marker},effortHistory:[...(pending.effortHistory||[]),{selection:amendment.previousSelection,selectionReceipt:amendment.previousSelectionReceipt,contract:amendment.previousContract,operationalObservation:pending.operationalObservation,receipt:amendment.effortUpdate,at:amendment.at}]}:{}),
        amendments: [...(latest.value.amendments || []), { revision: amendmentRevision, marker, patch: structuredClone(patch),
          appendedWork: changesWork,
          ...(workEvidence || {}),
          ...(Array.isArray(amendment.resolvedWorkItems) ? { resolvedWorkItems: amendment.resolvedWorkItems,
            resolvedNativeItems: amendment.resolvedNativeItems } : {}), at: amendment.at }],
        operation: { kind: 'amend', status: 'confirmed', amendment },
        execution: { ...pending.execution, controlRevision: workResult?.revision ?? ruleResult?.revision ?? controlRevision ?? pending.execution.controlRevision },
        ...(refreshedDeterminacy ? { determinacy: refreshedDeterminacy } : {}),
        ...(amendmentWaivers.length ? { determinacyWaivers: amendmentWaivers } : {}),
        ...(amendmentDeterminacyFeedback ? { determinacyFeedback: amendmentDeterminacyFeedback } : {}), updatedAt: now() };
      const recorded = withEvent(done, amendmentEvent(amendment), event => event.type === 'amendment' && event.marker === marker);
      if (declaredFolder(recorded.contract)) paintDeterminacy(recorded);
      save(recorded, storeRevision); return { disposition: 'amended', contract: recordView(recorded), execution: { rules: ruleResult, work: workResult },
        ...(amendmentDeterminacyFeedback ? { determinacy: structuredClone(amendmentDeterminacyFeedback) } : {}) };
    } catch (cause) {
      if (cause?.code === 'FLEET_CONTROL_STALE_REVISION' && !ruleResult) {
        const reverted = { ...latest.value, revision: pending.revision + 1, intentRevision: pending.revision + 1, updatedAt: now() };
        try { save(reverted, storeRevision); } catch { /* retain pending amendment if rollback save conflicts */ }
        throw cause;
      }
      const unknown = { ...pending, revision: pending.revision + 1, status: 'unknown', operation: { kind: 'amend', status: 'unknown', amendment, code: cause.code || 'FLEET_V5_EXTERNAL_OUTCOME_UNKNOWN' }, updatedAt: now() };
      try { save(unknown, storeRevision); } catch { /* retain pending amendment as unknown */ }
      return { disposition: 'unknown', contract: recordView(unknown) };
    }
  }

  async function answer({ contractId, expectedRevision, askId, answer: answerText, resolves } = {}) {
    if (typeof askId !== 'string' || !askId.trim() || typeof answerText !== 'string' || !answerText.trim())
      error('FLEET_V5_ANSWER_INVALID', 'askId and a nonempty answer are required.');
    const current = await findById(contractId);
    const resolved = validateResolves(resolves, current.value);
    if (current.value.revision !== expectedRevision) error('FLEET_V5_STALE_REVISION', 'The contract changed before answering the Ask.');
    const prior = current.value.operation;
    if (prior?.kind === 'answer' && prior.askId === askId && prior.answerDigest === hash(answerText)) {
      if (prior.status === 'confirmed' || prior.status === 'reconciled')
        return { disposition: 'replay', contract: recordView(current.value), answer: { id: askId, resume: prior.resume || null } };
    }
    if (['pending', 'unknown'].includes(prior?.status))
      error('FLEET_V5_OPERATION_UNKNOWN', 'Inspect this contract to reconcile its uncertain native operation before starting another mutation.');
    if (!current.value.execution?.jobId || !current.value.execution?.nodeId)
      error('FLEET_V5_ANSWER_UNAVAILABLE', 'This contract has no retained native worker Ask scope.');
    const [job, nativeRead] = await Promise.all([
      control.request({ action: 'job-read', id: current.value.execution.jobId, view: 'full' }),
      control.request({ action: 'read', nodeId: current.value.execution.nodeId, view: 'full' })
    ]);
    if (job?.id !== current.value.execution.jobId || job.nodeId !== current.value.execution.nodeId)
      error('FLEET_V5_NATIVE_JOB_MISMATCH', 'Fleet returned a different job while validating the Ask.');
    const revisions = new Set((job.items || []).filter(item => Number.isSafeInteger(item.taskRevision)).map(item => item.taskRevision));
    const ask = nativeRead?.asks?.[askId];
    if (!ask || ask.nodeId !== current.value.execution.nodeId
        || !revisions.has(ask.taskRevision || 1))
      error('FLEET_V5_ASK_NOT_OWNED', 'This Ask does not belong to this contract’s retained job tasks.');
    if (ask.status === 'superseded' || ask.status === 'archived')
      error('FLEET_V5_ASK_UNAVAILABLE', 'This Ask is no longer answerable in Fleet.');
    if (ask.answer !== undefined && hash(ask.answer) !== hash(answerText))
      error('FLEET_V5_ASK_ANSWER_CONFLICT', 'Fleet already retains a different answer for this Ask.');
    const deferral = ownerDecisions.ownerDeferral(answerText);
    if (deferral) {
      const classes = ownerDecisions.effectiveClasses(
        Object.hasOwn(current.value.contract, 'ownerDecisionClasses') ? current.value.contract.ownerDecisionClasses : undefined);
      const canonical = ownerDecisions.matchClass(deferral.decisionClass, classes);
      const recorded = Array.isArray(current.value.ownerDecisions) ? current.value.ownerDecisions : [];
      const existing = recorded.find(row => row.askId === askId);
      if (!canonical) error('FLEET_V6_OWNER_DECISION_REFUSED', ownerDecisions.refusalMessage(deferral.decisionClass));
      if (existing && existing.answerDigest === hash(answerText))
        return { disposition: 'replay', contract: recordView(current.value), ownerDecision: {
          askId, taskRevision: existing.taskRevision, decisionClass: existing.decisionClass, status: 'recorded' } };
      if (existing) error('FLEET_V6_OWNER_DECISION_REFUSED', 'This Ask already has a recorded owner deferral. Resolve it within the lead\'s authority: allow it, or amend the contract.');
      // A declared class stays on the contract. The native Ask stays open and
      // the worker is not resumed. Fleet does not turn this into an owner question.
      const decision = { askId, taskRevision: ask.taskRevision || 1, decisionClass: canonical, answer: answerText,
        answerDigest: hash(answerText), status: 'recorded', at: now() };
      const recordedDecision = { ...current.value, revision: expectedRevision + 1, intentRevision: expectedRevision + 1,
        ownerDecisions: [...recorded, decision],
        operation: { kind: 'owner-decision', status: 'recorded', askId, answerDigest: decision.answerDigest,
          decisionClass: canonical, taskRevision: decision.taskRevision }, updatedAt: now() };
      save(recordedDecision, current.revision);
      return { disposition: 'owner-decision', contract: recordView(recordedDecision), ownerDecision: {
        askId, taskRevision: decision.taskRevision, decisionClass: canonical, status: 'recorded' } };
    }
    const read = await control.request({ action: 'read', nodeId: current.value.execution.nodeId, view: 'compact' });
    const controlRevision = currentControlRevision(read, undefined, 'Ask answer');
    const intent = { ...current.value, revision: expectedRevision + 1, intentRevision: expectedRevision + 1, status: 'answering',
      operation: { kind: 'answer', status: 'pending', askId, answerDigest: hash(answerText), taskRevision: ask.taskRevision || 1,
        ...(resolves !== undefined ? { resolves: resolved } : {}) }, updatedAt: now() };
    save(intent, current.revision);
    try {
      const result = await control.request({ action: 'answer', id: askId, answer: answerText, resume: true,
        expectedRevision: controlRevision, revisionScope: 'target' });
      if (result?.id !== askId || result.status !== 'answered' || result.answer !== answerText
          || !result.resume || typeof result.resume.resumed !== 'boolean')
        error('FLEET_V5_ANSWER_RECEIPT_UNKNOWN', 'Fleet did not return a retained answer and resume receipt; inspect before retrying.');
      const resumeReceipt = safeResumeReceipt(result.resume);
      const answered = { ...intent, revision: intent.revision + 1, status: 'answered',
        operation: { ...intent.operation, status: 'confirmed', resume: resumeReceipt, answeredAt: result.answeredAt || now() }, updatedAt: now() };
      const done = recordAnswer(answered, answered.operation, answered.operation.answeredAt);
      save(done, intent.revision);
      return { disposition: 'answered', contract: recordView(done), answer: { id: askId, taskRevision: ask.taskRevision || 1,
        status: 'answered', resume: resumeReceipt } };
    } catch (cause) {
      const unknown = { ...intent, revision: intent.revision + 1, status: 'unknown',
        operation: { ...intent.operation, status: 'unknown', code: cause.code || 'FLEET_V5_EXTERNAL_OUTCOME_UNKNOWN' }, updatedAt: now() };
      try { save(unknown, intent.revision); } catch { /* retain the durable answer intent for inspection */ }
      return { disposition: 'unknown', contract: recordView(unknown), reason: cause.code || 'external-outcome-unknown' };
    }
  }

  // ---------------------------------------------------------------- owned execution identity
  const hubBinding = identity && typeof identity === 'object' && identity.generation === 6
    && ['stateRoot', 'actor', 'treeKey'].every(key => typeof identity[key] === 'string' && identity[key])
    ? Object.freeze({ generation: 6, stateRoot: identity.stateRoot, actor: identity.actor, treeKey: identity.treeKey })
    : null;
  const ownOwnerBinding = binding => Boolean(hubBinding && binding && binding.generation === hubBinding.generation
    && binding.stateRoot === hubBinding.stateRoot && binding.actor === hubBinding.actor
    && binding.treeKey === hubBinding.treeKey);
  // The owner a submit retains: the caller's own authenticated principal, or, only for this
  // runtime's own scheduler (`internal`, which no tool argument can reach), a durable owner
  // context of this very hub. Nothing is taken from a tool argument or a lead label.
  function submittedOwnership(caller, internal) {
    if (generation !== 6) return {};
    const recovery = require('./fleet-v6-owned-recovery');
    const live = recovery.principal(caller, { strict: true });
    if (live) return { ownedExecution: { owner: live, snapshot: null } };
    const carried = internal ? recovery.durableOwner(internal.owner) : null;
    if (!carried || !ownOwnerBinding(carried.ownerBinding)) return {};
    return { ownedExecution: { owner: { ...carried, carriedBy: 'native-internal-scheduler' }, snapshot: null } };
  }
  // A record this hub stored with no owner at all (every locally placed contract between the
  // router change and 2026-11-20) is adopted once, by this hub's own authenticated durable owner
  // context, with the evidence written on it. Never from a per-connection principal, never from
  // another hub's context, and never when an owner is already recorded.
  const adoptableOwner = principal => {
    const durable = require('./fleet-v6-owned-recovery').durableOwner(principal);
    return durable && ownOwnerBinding(durable.ownerBinding) ? durable : null;
  };
  // An adopted record proves the same four facts a retained launch anchor proves, from its own
  // retained execution and the adoption this hub wrote against its live native identity.
  const adoptedOrigin = (stored, read) => {
    const adoption = stored.ownedExecution?.adoption;
    return Boolean(adoption && !stored.ownedExecution.snapshot
      && adoption.execution?.nodeId === stored.execution?.nodeId
      && adoption.execution?.jobId === stored.execution?.jobId
      && stored.execution?.jobId === stored.contractId
      && adoption.nativeIdentity?.actor === read?.nativeIdentity?.actor
      && adoption.nativeIdentity?.treeKey === read?.nativeIdentity?.treeKey);
  };
  function adoptOwnership(current, principal, read) {
    const stored = current.value;
    const adoption = { schema: 'ai.toolsenabled/fleet-v6-owner-adoption/v1', at: now(),
      ownerPrincipalId: principal.principalId, ownerBinding: { ...principal.ownerBinding },
      nativeIdentity: { actor: read.nativeIdentity.actor, treeKey: read.nativeIdentity.treeKey },
      execution: { nodeId: stored.execution.nodeId, jobId: stored.execution.jobId },
      reason: 'ownerless record adopted by this hub durable owner' };
    const adopted = { ...stored, revision: stored.revision + 1, intentRevision: stored.revision + 1,
      ownedExecution: { owner: { ...principal }, snapshot: null, adoption },
      ownerAdoptions: [...(stored.ownerAdoptions || []), adoption], updatedAt: now() };
    save(adopted, current.revision);
    return adopted;
  }

  // A lead may judge its own exact retained native item without receiving
  // lifecycle/account controls. Native assessment remains the authority; this
  // adapter never treats a worker report or a passed check as lead acceptance.
  async function assess({ contractId, expectedRevision, workItem, expectedTaskRevision,
    expectedControlRevision, assessment } = {}, caller) {
    if (generation !== 6) error('FLEET_V6_ASSESSMENT_UNAVAILABLE', 'Contract assessment requires V6.');
    const principal = require('./fleet-v6-owned-recovery').principal(caller, { strict: true });
    const current = await findById(contractId);
    let record = current.value;
    const recorded = record.ownedExecution?.owner || null;
    const adopting = !recorded && principal ? adoptableOwner(principal) : null;
    if (recorded ? !principal || principal.principalId !== recorded.principalId : !adopting)
      error(recorded ? 'FLEET_V6_ASSESSMENT_FOREIGN_OWNER' : 'FLEET_V6_ASSESSMENT_OWNER_UNRECORDED',
        recorded ? 'Only the creating native connection or its authenticated durable owner context may assess this contract.'
          : 'This hub retained no owner for this contract; only its own authenticated durable owner context can adopt an ownerless record.');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1
        || !Number.isSafeInteger(workItem) || workItem < 1
        || !Number.isSafeInteger(expectedTaskRevision) || expectedTaskRevision < 1)
      error('FLEET_V6_ASSESSMENT_TARGET_INVALID', 'Name the contract revision, reportedOutcome item number and exact native task revision.');
    const decision = taskResults.assessment(assessment);
    if (!record.execution?.nodeId || !record.execution.jobId
        || record.execution.jobId !== record.contractId
        || ['pending', 'unknown'].includes(record.operation?.status))
      error('FLEET_V6_ASSESSMENT_BINDING_UNKNOWN', 'Inspect and reconcile the retained native execution before assessing it.');
    const target = async revision => {
      const job = await control.request({ action: 'job-read', id: record.execution.jobId,
        view: 'full', offset: workItem - 1, limit: 1,
        ...(revision === undefined ? {} : { expectedRevision: revision }) });
      const item = job?.items?.[0];
      if (job?.id !== record.execution.jobId || job.nodeId !== record.execution.nodeId
          || job.items?.length !== 1 || item.n !== workItem || item.taskRevision !== expectedTaskRevision
          || job.page?.offset !== workItem - 1 || job.page.returned !== 1)
        error('FLEET_V6_ASSESSMENT_BINDING_UNKNOWN', 'The native item does not prove this exact contract/task target.');
      return item;
    };
    const matches = item => item.assessment?.source === 'lead'
      && item.assessment.taskRevision === expectedTaskRevision
      && stable({ decision: item.assessment.decision, note: item.assessment.note,
        evidence: item.assessment.evidence }) === stable(decision);
    const read = await control.request({ action: 'read', nodeId: record.execution.nodeId, view: 'full' });
    const revision = currentControlRevision(read, expectedControlRevision, 'contract assessment');
    const anchor = record.ownedExecution?.snapshot?.binding;
    const retainedOrigin = Boolean(anchor && anchor.nodeId === record.execution.nodeId
      && anchor.jobId === record.execution.jobId && anchor.actor === read.nativeIdentity?.actor
      && anchor.treeKey === read.nativeIdentity?.treeKey);
    if (adopting) {
      // Nothing is invented. The four facts a retained anchor proves are proven here from the
      // record's own retained execution and this hub's live native identity, which must also be
      // the actor and tree this owner context is bound to.
      if (!read.nativeIdentity || read.nativeIdentity.actor !== adopting.ownerBinding.actor
          || read.nativeIdentity.treeKey !== adopting.ownerBinding.treeKey
          || record.execution.jobId !== record.contractId || !record.execution.nodeId)
        error('FLEET_V6_ASSESSMENT_OWNER_UNRECORDED', 'This hub does not prove the ownerless record and this owner context share one native actor and tree; no owner was adopted.');
      if (record.revision !== expectedRevision)
        error('FLEET_V5_STALE_REVISION', 'The contract changed before assessment; inspect it again.');
      record = adoptOwnership(current, adopting, read);
      expectedRevision = record.revision;
    } else if (!retainedOrigin && !adoptedOrigin(record, read))
      error('FLEET_V6_ASSESSMENT_BINDING_UNKNOWN', 'The retained native origin does not match this contract and tree.');
    const before = await target(revision);
    // A repeated identical judgment is an observational replay, not another
    // assessment timestamp/trial. This also reconciles a lost native reply.
    if (matches(before)) return { disposition: 'replay', contract: await inspect({ contractId }),
      assessment: structuredClone(before.assessment) };
    if (record.revision !== expectedRevision)
      error('FLEET_V5_STALE_REVISION', 'The contract changed before assessment; inspect it again.');
    let failure;
    try {
      await control.request({ action: 'assess', nodeId: record.execution.nodeId,
        expectedRevision: revision, expectedTaskRevision, assessment: decision }, caller);
    } catch (cause) { failure = cause; }
    // Never repeat an uncertain native write. Read its exact retained item.
    try {
      const after = await target();
      if (matches(after)) {
        const inspected = await inspect({ contractId });
        if (waitingKnown !== false) admitWaiting().catch(() => {});
        return { disposition: failure ? 'replay' : 'assessed',
          contract: inspected, assessment: structuredClone(after.assessment) };
      }
    } catch { /* preserve uncertainty; no retry or invented acceptance */ }
    if (failure && ['FLEET_CONTROL_STALE_REVISION', 'FLEET_TASK_STALE_REVISION',
      'FLEET_RESULT_UNKNOWN', 'FLEET_RESULT_INPUT_INVALID'].includes(failure.code)) throw failure;
    return { disposition: 'unknown', contract: await inspect({ contractId }),
      reason: 'native-assessment-not-confirmed', ...(failure?.code ? { code: failure.code } : {}) };
  }

  function hasZeroTurnStartupOrigin(record) {
    return Boolean(!record?.ownedExecution?.snapshot
      && record?.ownedExecution?.owner
      && record.startupFailure?.schema === 'ai.toolsenabled/fleet-startup-failure/v1'
      && record.startupFailure.source === 'Fleet resume failure'
      && record.startupFailure.submitOperation?.kind === 'submit'
      && record.startupFailure.binding?.jobId === record.contractId
      && record.startupFailure.binding?.nodeId === record.execution?.nodeId);
  }

  function isUnresolvedZeroTurnStartup(record) {
    return hasZeroTurnStartupOrigin(record)
      && (record.operation?.kind === 'submit' || (record.operation?.kind === 'resume' && record.operation.startupFailure === true))
      && record.operation?.status === 'unknown';
  }

  function zeroTurnStartupEvidence(record, read, job, workers, expectedTaskRevision) {
    if (['cancelled', 'closed', 'completed', 'held', 'preparing'].includes(record.status))
      error('FLEET_V6_RECOVERY_UNAVAILABLE', 'This contract has no unfinished resumable execution.');
    if (read?.closing)
      error('FLEET_V6_RECOVERY_HOST_CLOSING', 'This native host is closing; no recovery was dispatched.');
    try {
      failedStartupBinding(record, { job, read, workers: workers ?? read?.workers });
    } catch (cause) {
      error(cause?.code === 'FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN' ? 'FLEET_V6_RECOVERY_IDENTITY_MISMATCH' : (cause?.code || 'FLEET_V6_RECOVERY_IDENTITY_MISMATCH'),
        'The current native job, task, launch or zero-turn startup binding does not match this contract.');
    }
    const snap = read?.executionBindings?.[record.execution.nodeId];
    if (!snap || stable(snap.binding) !== stable(record.startupFailure.binding))
      error('FLEET_V6_RECOVERY_IDENTITY_MISMATCH', 'The current native execution binding does not match the retained failed startup.');
    if (expectedTaskRevision !== undefined && expectedTaskRevision !== snap.binding.taskRevision)
      error('FLEET_V6_RECOVERY_STALE_REVISION', 'The native task revision changed; inspect before recovery.');
    if (Object.values(read?.asks || {}).some(ask => ask.nodeId === snap.binding.nodeId && ask.status === 'open'
        && (ask.taskRevision || 1) === snap.binding.taskRevision))
      error('FLEET_V6_RECOVERY_ASK_OPEN', 'Answer the exact current native Ask before recovery.');
    if (snap.state !== 'failed' || snap.turn !== 'none' || snap.conversation?.threadId !== null || snap.pendingConfiguration)
      error('FLEET_V6_RECOVERY_UNAVAILABLE', 'Only a quiescent zero-turn failed native startup can be launched through startup recovery.');
    return { before: snap, amendedWork: null, continuation: null, startupFailure: true };
  }

  function resumableOwnedEvidence(record, read, job, expectedTaskRevision) {
    // A historical judgment remains true after the owner appends a new task.
    // Only an exact, fully reconciled native amendment may distinguish that
    // unfinished work from the result awaiting review. Rules-only changes,
    // queued items and a matching task number alone confer no such authority.
    const task=read.tasks?.[record.execution.nodeId];
    const amendedWork=(record.amendments||[]).filter(entry=>entry.appendedWork && entry.workItemN===task?.laneItem)
      .map(entry=>amendmentWorkEvidence(record,{...entry,changesWork:true,
        workText:entry.workBinding?.workText,nextContract:{requirements:entry.workBinding?.requirements},
        nativeIdentity:entry.workBinding?.nativeIdentity,rules:entry.patch?.rules||{}},job,read))
      .find(evidence=>evidence?.reconciliationEvidence.taskRevision===task?.taskRevision
        && job.items.some(item=>item.n===evidence.workItemN && item.status==='active'));
    if(['accepted','review-required'].includes(record.checkedOutcome?.status) && !amendedWork)
      error('FLEET_V6_RECOVERY_UNAVAILABLE','The reviewed result has no matching unfinished native amendment.');
    if(amendedWork && decidingRows(job.items,record).some(item=>item.status==='held'))
      error('FLEET_V6_RECOVERY_UNAVAILABLE','An owner-held native item still requires its explicit amendment resolution.');
    const recovery=require('./fleet-v6-owned-recovery');
    const before=recovery.evidence(record,read,job,{expectedTaskRevision,amendedWork,allowIdle:true});
    const continuation=recovery.idleContinuation(before,task,job)
      ? {report:structuredClone(task.workStatus)} : null;
    return { before, amendedWork, continuation, startupFailure: false };
  }

  function resumeReadiness(record, nativeRead, job, workers = null) {
    if (generation !== 6) return undefined;
    try {
      if (isUnresolvedZeroTurnStartup(record)) {
        if (nativeRead?.revision !== job?.revision) return { status: 'unknown', source: 'native-owned-resume-evidence' };
        const { before } = zeroTurnStartupEvidence(record, nativeRead, job, workers ?? nativeRead?.workers, record.execution?.taskRevision);
        return { status: 'ready', source: 'native-owned-resume-evidence', startupFailure: true,
          amendedWork: false, hostClosed: false, continuation: false,
          controlRevision: nativeRead.revision, binding: { ...before.binding }, threadId: null, workItemN: before.laneItem };
      }
      if (['pending', 'unknown'].includes(record.operation?.status)) {
        const recovery=require('./fleet-v6-owned-recovery'),snap=nativeRead?.executionBindings?.[record.execution?.nodeId];
        const openAsk=Object.values(nativeRead?.asks||{}).some(ask=>ask.nodeId===record.execution?.nodeId && ask.status==='open'
          && (ask.taskRevision||1)===record.execution?.taskRevision);
        const reconcileOnly=Boolean(!nativeRead?.closing && !openAsk && nativeRead?.revision===job?.revision
          && recovery.failedContinuationEligible(record.operation,nativeRead?.ownedRecovery?.[record.operation.id],
            record.ownedExecution?.owner?.principalId,snap,nativeRead?.tasks?.[record.execution?.nodeId],job,recovery.currentStop(nativeRead,snap)));
        return {status:'unavailable',source:'native-owned-resume-evidence',...(reconcileOnly?{failedContinuationReconciliation:true,controlRevision:nativeRead.revision}:{})};
      }
      if (['cancelled', 'closed', 'completed', 'held', 'failed', 'preparing'].includes(record.status))
        return { status: 'unavailable', source: 'native-owned-resume-evidence' };
      if (nativeRead?.revision !== job?.revision) return { status: 'unknown', source: 'native-owned-resume-evidence' };
      const { before, amendedWork, continuation } = resumableOwnedEvidence(record, nativeRead, job, record.execution.taskRevision);
      const reconciledFailure=Boolean(record.operation?.failureReconciliation);
      const recovery=require('./fleet-v6-owned-recovery');
      const stop=recovery.currentStop(nativeRead,before) || (amendedWork ? recovery.amendedStop(nativeRead,before,job,amendedWork) : null);
      const hostClosed=Boolean(stop?.quiescence==='confirmed' && stop.action==='host-close'
        && stop.principal?.origin==='native-host-close' && stop.principal.authority==='bound-tree-root'
        && stop.principal.principalId?.startsWith('native_root_')
        && stop.preClose?.state==='running' && stop.preClose.turn==='idle'
        && stop.preClose.pauseRequested===false && stop.preClose.idleBoundary===true);
      if (!amendedWork && !continuation && !reconciledFailure && !hostClosed) return { status: 'unavailable', source: 'native-owned-resume-evidence' };
      return { status: 'ready', source: 'native-owned-resume-evidence', amendedWork: Boolean(amendedWork), hostClosed, continuation: Boolean(continuation), ...(reconciledFailure?{reconciledFailure:true}:{}),
        controlRevision: nativeRead.revision, binding: { ...before.binding }, threadId: before.conversation.threadId,
        workItemN: amendedWork?.workItemN || before.laneItem };
    } catch (cause) {
      const current=nativeRead?.executionBindings?.[record.execution?.nodeId];
      const observed=cause.code==='FLEET_V6_RECOVERY_IDENTITY_MISMATCH' && current && nativeRead.revision===job?.revision;
      return { status: 'unavailable', source: 'native-owned-resume-evidence',
        ...(observed?{reconciliationRequired:true,controlRevision:nativeRead.revision,
          reconciliation:{current:structuredClone(current),history:'incomplete',action:'fleet.contract.resume',
            instruction:'Explicit reconcileLineage requires fresh original-owner authority and a reason; inspection does not authorize continuation.'}}:{}),
        code: cause.code || 'FLEET_V6_RECOVERY_UNKNOWN' };
    }
  }

  // Positive absence only: a read that cannot be taken, or that does not carry
  // the native reconciliation map at all, is never read as "nothing happened".
  async function nativeLineageRecordAbsent(nodeId,id){
    try {
      const readback=await control.request({action:'read',nodeId,view:'full'});
      const rows=readback?.nativeLineageReconciliations;
      return Boolean(rows && typeof rows==='object' && !Object.prototype.hasOwnProperty.call(rows,id));
    } catch { return false; }
  }
  async function reconcileOwnedLineage(current,args,actor,caller){
    const {contractId,expectedRevision,expectedTaskRevision,expectedControlRevision,reconcileLineage}=args,record=current.value;
    const lib=require('./fleet-v6-lineage-reconciliation');
    if(expectedRevision!==record.revision || !Number.isSafeInteger(expectedControlRevision)
        || !reconcileLineage?.current || typeof reconcileLineage.reason!=='string' || !reconcileLineage.reason.trim())
      error('FLEET_V6_RECOVERY_STALE_REVISION','Name exact revisions, the observed current binding and a reconciliation reason.');
    if(['pending','unknown'].includes(record.operation.status))error('FLEET_V6_RECOVERY_OUTCOME_UNKNOWN','The previous native effect is unknown; reconciliation cannot authorize replay.');
    if(['cancelled','closed','completed','held','failed','preparing'].includes(record.status))error('FLEET_V6_RECOVERY_UNAVAILABLE','There is no unfinished retained task to reconcile.');
    const [read,job]=await Promise.all([control.request({action:'read',nodeId:record.execution.nodeId,view:'full'}),control.request({action:'job-read',id:record.execution.jobId,view:'full'})]);
    const before=read.executionBindings?.[record.execution.nodeId],task=read.tasks?.[record.execution.nodeId];
    if(read.revision!==expectedControlRevision || job.revision!==read.revision || before?.binding.taskRevision!==expectedTaskRevision
        || stable(before)!==stable(reconcileLineage.current))error('FLEET_V6_RECOVERY_STALE_REVISION','The observed native task or binding changed.');
    lib.target(record.ownedExecution.snapshot,before);
    const amendment=(record.amendments||[]).findLast(a=>a.appendedWork&&a.workItemN===before.laneItem);
    const amended=amendment && amendmentWorkEvidence(record,{...amendment,changesWork:true,workText:amendment.workBinding?.workText,
      nextContract:{requirements:amendment.workBinding?.requirements},nativeIdentity:amendment.workBinding?.nativeIdentity,rules:amendment.patch?.rules||{}},job,read);
    const originalRequirements=record.composition?.tasks?.length ? record.composition.tasks[before.laneItem-1]?.requirements : before.laneItem===1 ? record.contract.requirements : null;
    if(job.id!==record.contractId || job.nodeId!==record.execution.nodeId || task?.lane!==job.id || task.submission
      || !job.items.some(i=>i.n===before.laneItem&&i.taskRevision===expectedTaskRevision&&i.status==='active'&&stable(i.requirements)===stable(task.requirements))
      || !(amended || originalRequirements && stable(originalRequirements)===stable(task.requirements))
      || decidingRows(job.items,record).some(i=>i.status==='held')
      || Object.values(read.asks||{}).some(a=>before.binding.memberNodeIds.includes(a.nodeId)&&a.status==='open'))
      error('FLEET_V6_LINEAGE_RECONCILIATION_REFUSED','Current task requirements, held decisions or Ask do not permit native reconciliation.');
    const id=require('node:crypto').randomUUID();
    const operation={kind:'reconcile-lineage',id,status:'pending',requestRevision:expectedRevision,original:structuredClone(record.ownedExecution.snapshot),before:structuredClone(before),at:now()};
    const pending={...record,revision:record.revision+1,intentRevision:record.revision+1,operation,status:'resuming',updatedAt:now()};
    save(pending,current.revision);
    try {
      await control.request({action:'reconcile-lineage',nodeId:record.execution.nodeId,expectedRevision:read.revision,
        expectedLineage:{schema:lib.schema,id,original:operation.original,before,ownerPrincipalId:actor.principalId,reason:reconcileLineage.reason}},caller);
    } catch(cause){
      // A native refusal raised before the reconciliation record exists changed
      // nothing. Only a fresh native read that positively shows this exact id
      // absent may restore the retained operation and report the refusal; an
      // unreadable or present record stays unknown and is resolved by inspect.
      if(await nativeLineageRecordAbsent(record.execution.nodeId,id)){
        save({...pending,revision:pending.revision+1,status:record.status,operation:structuredClone(record.operation),
          lineageReconciliationRefusals:[...(record.lineageReconciliationRefusals||[]),
            {id,at:now(),code:cause.code||'FLEET_V6_LINEAGE_RECONCILIATION_REFUSED',nativeRecordAbsent:true}],
          updatedAt:now()},pending.revision);
        throw cause;
      }
      save({...pending,revision:pending.revision+1,operation:{...operation,status:'unknown',code:cause.code||'FLEET_V6_RECOVERY_UNKNOWN'},updatedAt:now()},pending.revision);
    }
    const observed=await inspect({contractId});
    return {disposition:observed.operation.status==='reconciled'?'reconciled-lineage':'unknown',contract:observed,reconciliationId:id};
  }

  async function resume({contractId,expectedRevision,expectedTaskRevision,expectedControlRevision,reconcileOnly=false,reconcileLineage}={},caller) {
    if(generation!==6) error('FLEET_V6_RECOVERY_UNAVAILABLE','Owned resume is a V6 contract capability.');
    const recovery=require('./fleet-v6-owned-recovery');
    const actor=recovery.principal(caller,{strict:true});
    let current=await findById(contractId),record=current.value;
    // An ownerless record cannot be adopted into a continuation: this hub retained no original
    // native launch binding for it (launch, conversation, account, capabilities), so that the
    // task running now is the one the work started in cannot be proven, and resume would have to
    // invent it. Its finished work can still be judged with assess, which needs no origin.
    if(!record.ownedExecution?.owner && actor && adoptableOwner(actor))
      error('FLEET_V6_RECOVERY_ORIGIN_UNRECORDED','This hub retained neither an owner nor the original native launch binding for this contract, so continuing its exact retained conversation cannot be proven. Judge its finished work with fleet.contract.assess; unfinished work needs a fresh contract.');
    const startupOrigin = hasZeroTurnStartupOrigin(record);
    if(!actor || !record.ownedExecution?.owner || (!record.ownedExecution.snapshot && !startupOrigin))
      error('FLEET_V6_RECOVERY_OWNER_UNKNOWN','This contract has no positive current transport/conversation ownership binding.');
    if(actor.principalId!==record.ownedExecution.owner.principalId)
      error('FLEET_V6_RECOVERY_FOREIGN_OWNER','Only its creating native connection or authenticated original durable owner context can resume this retained execution.');
    if(reconcileLineage!==undefined)return reconcileOwnedLineage(current,{contractId,expectedRevision,expectedTaskRevision,expectedControlRevision,reconcileLineage},actor,caller);
    if(typeof reconcileOnly!=='boolean') error('FLEET_V6_RECOVERY_UNAVAILABLE','reconcileOnly must be a boolean.');
    if(reconcileOnly){
      if(expectedRevision!==record.revision || expectedTaskRevision!==record.execution.taskRevision)
        error('FLEET_V6_RECOVERY_STALE_REVISION','Name the current contract and task revisions before reconciliation.');
      const [read,job]=await Promise.all([control.request({action:'read',nodeId:record.execution.nodeId,view:'full'}),control.request({action:'job-read',id:record.execution.jobId,view:'full'})]);
      if(read.revision!==job.revision || expectedControlRevision!==undefined && read.revision!==expectedControlRevision)
        error('FLEET_V6_RECOVERY_STALE_REVISION','Native control changed before reconciliation.');
      const before=read.executionBindings?.[record.execution.nodeId],proof=read.ownedRecovery?.[record.operation?.id];
      if(!recovery.failedContinuationEligible(record.operation,proof,actor.principalId,before,read.tasks?.[record.execution.nodeId],job,recovery.currentStop(read,before))
          || ['cancelled','closed','completed','held','preparing'].includes(record.status))
        error('FLEET_V6_RECOVERY_OUTCOME_UNKNOWN','This unresolved operation has no exact failed continuation cleanup path; no turn was replayed.');
      await control.request({action:'reconcile-resume',nodeId:record.execution.nodeId,expectedRevision:read.revision,expectedTaskRevision,
        expectedFailedRecovery:{id:record.operation.id,ownerPrincipalId:actor.principalId,before,operation:record.operation}},caller);
      const observed=await inspect({contractId});
      if(!observed.operation.failureReconciliation)
        error('FLEET_V6_RECOVERY_QUIESCENCE_UNKNOWN','The native failure reconciliation reply was not independently confirmed; inspect before another request.');
      return {disposition:'reconciled-failure',contract:observed,attemptId:record.operation.id};
    }
    if(record.operation.kind==='resume' && expectedRevision===record.operation.requestRevision
        && expectedTaskRevision===record.operation.before?.binding?.taskRevision){
      const observed=await inspect({contractId});
      return {disposition:observed.operation.failureReconciliation?'reconciled-failure':['confirmed','reconciled'].includes(observed.operation.status)?'replay':'unknown',contract:observed,attemptId:observed.operation.id};
    }
    if(expectedRevision!==record.revision || !Number.isSafeInteger(expectedTaskRevision) || expectedTaskRevision<1)
      error('FLEET_V6_RECOVERY_STALE_REVISION','Name the exact current contract and native task revisions.');
    const startupUnresolved = isUnresolvedZeroTurnStartup(record);
    if(['pending','unknown'].includes(record.operation.status) && !startupUnresolved)
      error('FLEET_V6_RECOVERY_OUTCOME_UNKNOWN','The prior native operation is unresolved; inspection cannot authorize another resume.');
    if(['cancelled','closed','completed','held','failed','preparing'].includes(record.status))
      error('FLEET_V6_RECOVERY_UNAVAILABLE','This contract has no unfinished resumable execution.');
    const [read,job,workers]=await Promise.all([
      control.request({action:'read',nodeId:record.execution.nodeId,view:'full'}),
      control.request({action:'job-read',id:record.execution.jobId,view:'full'}),
      startupUnresolved && typeof listWorkers === 'function' ? listWorkers() : null,
    ]);
    if(read.revision!==job.revision || expectedControlRevision!==undefined && expectedControlRevision!==read.revision)
      error('FLEET_V6_RECOVERY_STALE_REVISION','Native control changed before recovery.');
    const { before, amendedWork, continuation, startupFailure } = startupUnresolved
      ? zeroTurnStartupEvidence(record, read, job, workers ?? read?.workers, expectedTaskRevision)
      : resumableOwnedEvidence(record, read, job, expectedTaskRevision);
    const id='resume_'+crypto.randomUUID();
    const operation={kind:'resume',status:'pending',id,requestRevision:expectedRevision,before:structuredClone(before),
      ...(startupFailure?{startupFailure:true}:{}),
      ...(continuation?{continuation:structuredClone(continuation)}:{}),
      previousOperation:{kind:record.operation.kind,status:record.operation.status,...(record.operation.code?{code:record.operation.code}:{})},at:now()};
    const priorSnap = record.ownedExecution.snapshot;
    const adminBasis = priorSnap ? require('./fleet-v6-owned-recovery').administrativeAnchor(priorSnap,before,read,{amendment:Boolean(amendedWork)}) : null;
    const intent={...record,revision:record.revision+1,intentRevision:record.revision+1,status:'resuming',operation,
      resumeAttempts:[...(record.resumeAttempts||[]),{id,status:'pending',before:structuredClone(before),owner:actor,at:operation.at,
        priorFailure:record.failure||null,priorStop:record.stopAttribution||null,priorOwnedSnapshot:structuredClone(priorSnap),
        nativeLineageBasis:priorSnap?require('./fleet-v6-execution-lineage').path(priorSnap,before,read,job):null,
        ...(adminBasis?{administrativeBasis:structuredClone(adminBasis)}:{}),
        ...(amendedWork?{ownershipBasis:{amendment:structuredClone(amendedWork),priorSnapshot:structuredClone(priorSnap)}}:{}),
        ...(startupFailure?{startupFailureBasis:structuredClone(record.startupFailure.binding)}:{}),
        outcomes:[]}],updatedAt:now()};
    save(intent,current.revision);
    try {
      const receipt=await control.request({action:'resume',nodeId:record.execution.nodeId,expectedRevision:read.revision,expectedTaskRevision,
        expectedRecovery:{id,ownerPrincipalId:actor.principalId,before,...(startupFailure?{startupFailure:true}:{}),...(continuation?{continuation}: {})}},caller);
      const readback=await control.request({action:'read',nodeId:record.execution.nodeId,view:'full'});
      const proof=readback.ownedRecovery?.[id],after=readback.executionBindings?.[record.execution.nodeId];
      if(receipt.result?.resumed!==true || receipt.recovery?.id!==id || !recovery.resumeProofMatches(operation,proof,actor.principalId,after))
        error('FLEET_V6_RECOVERY_RECEIPT_UNKNOWN','Native resume/readback did not positively confirm this exact retained attempt.');
      const done={...intent,revision:intent.revision+1,status:'in_progress',operation:{...operation,status:'confirmed'},
        ownedExecution:{...intent.ownedExecution,snapshot:structuredClone(after)},
        ...(startupFailure?{startupRecovery:{source:'owned-contract-resume',attemptId:id,at:now()}}:{}),
        execution:{...record.execution,status:'running',controlRevision:readback.revision},
        resumeAttempts:intent.resumeAttempts.map(attempt=>attempt.id===id?{...attempt,status:'confirmed',outcomes:[{status:'confirmed',at:now(),after:structuredClone(after)}]}:attempt),updatedAt:now()};
      save(done,intent.revision);return {disposition:'resumed',contract:recordView(done),attemptId:id};
    } catch(cause){
      const unknown={...intent,revision:intent.revision+1,status:'unknown',operation:{...operation,status:'unknown',code:cause.code||'FLEET_V6_RECOVERY_OUTCOME_UNKNOWN'},
        resumeAttempts:intent.resumeAttempts.map(attempt=>attempt.id===id?{...attempt,status:'unknown',outcomes:[{status:'unknown',code:cause.code||'FLEET_V6_RECOVERY_OUTCOME_UNKNOWN',at:now()}]}:attempt),updatedAt:now()};
      try{save(unknown,intent.revision);}catch{ /* retain exact pending intent; never repeat the native effect */ }
      return {disposition:'unknown',contract:recordView(unknown),attemptId:id};
    }
  }

  async function cancel({ contractId, expectedRevision, expectedControlRevision, reason = 'Contract cancelled.' } = {}) {
    const current = await findById(contractId);
    if (current.value.revision !== expectedRevision) error('FLEET_V5_STALE_REVISION', 'The contract changed before cancellation.');
    if (expectedControlRevision !== undefined && (!Number.isSafeInteger(expectedControlRevision) || expectedControlRevision < 0))
      error('FLEET_V5_CONTROL_REVISION_INVALID', 'expectedControlRevision must be a nonnegative whole Fleet revision when supplied.');
    // A native job does not yet exist while preparation is awaiting admission.
    // Fence the retained submission before acknowledging cancellation. Every
    // continuation checks this tombstone before creating any job or turn.
    if (current.value.operation?.placementFenced === true)
      return { disposition: 'cancelled', replay: true, contract: recordView(current.value), execution: current.value.operation.receipt };
    if (waitingPrePreparation(current.value) || current.value.execution?.nodeId === null && current.value.execution?.status === 'preparing'
        && current.value.operation?.kind === 'submit' && ['pending', 'unknown'].includes(current.value.operation.status)) {
      const receipt = { action: 'contract-cancel', contractId, revision: expectedRevision + 1,
        placementFenced: true, historyRetained: true, executorQuiescence: waitingPrePreparation(current.value) ? 'confirmed' : 'unknown' };
      const cancelled = { ...current.value, revision: expectedRevision + 1, intentRevision: expectedRevision + 1,
        status: 'cancelled', execution: { ...current.value.execution, status: 'cancelled-before-job' },
        operation: { kind: 'cancel', status: 'confirmed', placementFenced: true, receipt }, updatedAt: now() };
      save(cancelled, current.revision);
      return { disposition: 'cancelled', contract: recordView(cancelled), execution: receipt };
    }
    const startupCandidate = current.value.startupFailure && !current.value.ownedExecution?.snapshot
      && (current.value.operation?.kind === 'submit' || (current.value.operation?.kind === 'resume' && current.value.operation.startupFailure === true))
      && current.value.operation?.status === 'unknown';
    const preSnapshotSlotStopped = !current.value.startupFailure && !current.value.ownedExecution?.snapshot
      && current.value.operation?.kind === 'submit' && current.value.operation?.status === 'unknown'
      && current.value.operation?.code === 'TREE_SLOT_LIMIT'
      && current.value.status === 'recovery_required' && current.value.execution?.status === 'stopped'
      && current.value.execution?.jobId === current.value.contractId && Boolean(current.value.execution?.nodeId);
    if (!current.value.execution?.jobId || !startupCandidate && !preSnapshotSlotStopped && !waitingPreFirstTurnResume(current.value)
        && (['cancelled', 'closed', 'unknown', 'failed', 'preparing'].includes(current.value.status)
        || ['pending', 'unknown'].includes(current.value.operation?.status)))
      error('FLEET_V5_CANCEL_UNAVAILABLE', 'This contract has no safely cancellable native job state; inspect it before retrying.');
    const read = await control.request({ action: 'read', view: 'compact' });
    const controlRevision = currentControlRevision(read, expectedControlRevision, 'cancellation');
    let expectedExecution = null;
    if (startupCandidate) {
      const [job, nativeRead, workers] = await Promise.all([
        control.request({ action: 'job-read', id: current.value.execution.jobId, view: 'full' }),
        control.request({ action: 'read', nodeId: current.value.execution.nodeId, view: 'full' }),
        typeof listWorkers === 'function' ? listWorkers() : null
      ]);
      if (nativeRead.revision !== controlRevision) error('FLEET_CONTROL_STALE_REVISION', 'Native control changed before failed-start reconciliation.');
      expectedExecution = failedStartupBinding(current.value, { job, read: nativeRead, workers });
    }
    const intent = { ...current.value, revision: expectedRevision + 1, intentRevision: expectedRevision + 1, status: 'cancelling', operation: { kind: 'cancel', status: 'pending' }, updatedAt: now() };
    if (expectedExecution) intent.operation.expectedExecution = structuredClone(expectedExecution);
    save(intent, current.revision);
    const intentStoreRevision = current.revision + 1;
    try {
      const result = await quiesceCancellation({ control, record: intent, reason, expectedRevision: controlRevision, expectedExecution });
      const done = { ...intent, revision: intent.revision + 1, status: 'cancelled', operation: { ...intent.operation, status: 'confirmed', quiescence: result.quiescence }, execution: { ...intent.execution, status: 'closed', controlRevision: result?.revision ?? intent.execution.controlRevision, quiescence: result.quiescence }, updatedAt: now() };
      save(done, intentStoreRevision);
      if (waitingKnown !== false) admitWaiting().catch(() => {});
      return { disposition: 'cancelled', contract: recordView(done), execution: result };
    } catch (cause) {
      const unknown = { ...intent, revision: intent.revision + 1, status: 'unknown', operation: { ...intent.operation, status: 'unknown', code: cause.code || 'FLEET_V5_EXTERNAL_OUTCOME_UNKNOWN', quiescence: cause.quiescence || { status: 'unknown' } }, updatedAt: now() };
      try { save(unknown, intentStoreRevision); } catch { /* retain intent as unknown */ }
      return { disposition: 'unknown', contract: recordView(unknown) };
    }
  }

  // Omission mutants of a finished contract's work, run in throwaway copies of
  // its authorized workspace with Fleet's own check runner. The result is kept
  // as review.determinacy; each surviving mutant is a weak-check event. It is
  // feedback only and never changes the contract's status.
  async function determinacy({ contractId } = {}) {
    await inspect({ contractId });
    const record = (await findById(contractId)).value;
    const scope = record.contract?.scope;
    const workspace = scope && typeof scope === 'object' && scope.mode === 'folder' && typeof scope.folder === 'string' ? scope.folder : null;
    const setting = record.contract?.determinacy?.mutants;
    let result;
    if (!workspace) result = determinacyLib.notRun('no-workspace');
    else if (typeof authorizeWorkspace !== 'function' || await authorizeWorkspace(workspace) !== workspace) result = determinacyLib.notRun('workspace-unauthorized');
    else if (!['completed', 'held', 'closed', 'cancelled'].includes(record.status)) result = determinacyLib.notRun('not-finished');
    else result = await determinacyLib.runDeterminacy({ workspace, review: record.review?.before,
      checks: record.contract.requirements.checks, runChecks: verification.runChecks,
      mutants: setting === 'worker' ? determinacyLib.readWorkerMutants(workspace) : Array.isArray(setting) ? setting : [] });
    const at = now();
    result = { ...result, at };
    for (let attempt = 0; ; attempt++) {
      const stored = await findById(contractId);
      let next = { ...stored.value, review: { events: [], ...(stored.value.review || {}), determinacy: structuredClone(result) } };
      for (const event of determinacyLib.weakCheckEvents(result, at))
        next = withEvent(next, event, row => row.type === 'weak-check' && row.mutantId === event.mutantId && row.checkId === event.checkId
          && stable(row.resolves) === stable(event.resolves));
      next = { ...next, revision: stored.value.revision + 1, updatedAt: now() };
      try { save(next, stored.revision); break; }
      catch (cause) { if (attempt >= 2) throw cause; }
    }
    await inspect({ contractId });
    return structuredClone(result);
  }

  // An explicit lead decision. Bound to this check and the current digest;
  // an empty reason is refused, and a later check or task change does not
  // keep the waiver. Inspect shows it as status waived with that reason.
  async function waiveDeterminacy({ contractId, expectedRevision, checkId, reason, digest } = {}) {
    // A draft waiver is recorded before any contract exists. It is bound to
    // the check id and the gate digest, not to a contract revision.
    if (digest !== undefined || contractId === undefined) {
      if (contractId !== undefined || expectedRevision !== undefined)
        error('FLEET_V5_DETERMINACY_WAIVER_INVALID', 'A draft determinacy waiver takes checkId, digest and a nonempty reason, and omits contractId. A retained contract waiver takes contractId, expectedRevision, checkId and a nonempty reason.');
      return recordDraftWaiver({ checkId, digest, reason });
    }
    if (typeof checkId !== 'string' || !checkId.trim() || typeof reason !== 'string' || !reason.trim()
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
      error('FLEET_V5_DETERMINACY_WAIVER_INVALID', 'checkId, expectedRevision and a nonempty reason are required.');
    const current = await findById(contractId);
    if (current.value.revision !== expectedRevision)
      error('FLEET_V5_STALE_REVISION', 'The contract changed before the determinacy waiver could be recorded.');
    if (!declaredFolder(current.value.contract))
      error('FLEET_V5_DETERMINACY_WAIVER_INVALID', 'A determinacy waiver applies only to a declared folder workspace.');
    const material = gateMaterial(current.value);
    if (!material.checks.some(check => check.id === checkId))
      error('FLEET_V5_DETERMINACY_WAIVER_INVALID', 'The named check is not an active completion command.');
    const boundDigest = determinacyLib.gateDigest(material);
    const trimmed = reason.trim();
    const waivers = (current.value.determinacyWaivers || []).filter(row => !(row.checkId === checkId && row.digest === boundDigest));
    waivers.push({ checkId, digest: boundDigest, reason: trimmed, at: now() });
    const intent = { ...current.value, determinacyWaivers: waivers, revision: expectedRevision + 1, updatedAt: now() };
    paintDeterminacy(intent);
    save(intent, current.revision);
    return { disposition: 'waived', contract: recordView(intent), waiver: { checkId, digest: boundDigest, reason: trimmed } };
  }

  // Capacity queue. waitingKnown: null until the first scan, then whether any
  // retained submit is waiting_capacity. A cheap capacity() check runs before
  // any scan, so ordinary commits cost nothing while the tree is full.
  let waitingKnown = null;
  let draining = null;
  let drainAgain = false;
  let capacityTimer = null;
  const admissionBackoff = new Map();
  // After a scan that could attempt nothing (all backed off or without a
  // retained request), commit-driven calls skip rescanning for a while.
  let quietUntil = 0;
  // Max-Ship (the user's mode, maxShipJob): queued contracts start as soon as a worker finishes, matching
  // standalone Fleet V5/V6 admission responsiveness. While a Max-Ship job waits, the queue is rescanned on every
  // slot release (host-agent-mode.js scheduleLeadAlerts and openshell-agent-host.js onSlotReleased) and is never
  // quieted; the periodic retry is a backstop every MAX_SHIP_RETRY_MS; a failed retry backs off for seconds
  // (at most MAX_SHIP_BACKOFF_MS), never up to an hour; and a job held back for a reason of its own does not
  // stop the Max-Ship jobs queued behind it. Every other job keeps capacityRetryMs, quietUntil and hour backoff.
  const MAX_SHIP_RETRY_MS = 2000;
  const MAX_SHIP_BACKOFF_MS = 10000;
  let maxShipWaiting = false;
  let capacityTimerDue = 0;
  function noteWaiting(maxShip = false) { noteAdmissionActivity(); waitingKnown = true; quietUntil = 0; if (maxShip) maxShipWaiting = true; armCapacityRetry(); }
  function armCapacityRetry() {
    if (!Number.isFinite(capacityRetryMs) || capacityRetryMs <= 0) return;
    const delayMs = maxShipWaiting ? Math.min(capacityRetryMs, MAX_SHIP_RETRY_MS) : capacityRetryMs;
    const due = Date.now() + delayMs;
    if (capacityTimer) {
      if (capacityTimerDue <= due) return;
      clearTimeout(capacityTimer);
    }
    capacityTimerDue = due;
    capacityTimer = setTimeout(() => { capacityTimer = null; admitWaiting().catch(() => {}); }, delayMs);
    if (typeof capacityTimer.unref === 'function') capacityTimer.unref();
  }
  // A reason that is this computer being full (or its readings), as opposed to a reason that belongs to one job alone
  // (its request's own number, its saved width, its depth, where it was placed).
  const COMPUTER_WIDE = /^(?:computer-|unreadable-)|^(?:memory|cpu|processor|disk|swap|running|ceiling|cap|error|width|hub-fleet|hub-teci)$/;
  const ownBlock = limitedBy => Array.isArray(limitedBy) && limitedBy.length > 0 && !limitedBy.some(reason => COMPUTER_WIDE.test(String(reason)));
  function recordUsesUnlimitedWidth(record) {
    return Boolean(
      record?.contract?.workforce?.maxAgents === null
      || record?.selection?.workforce?.maxAgents === null
      || (typeof record?.widthMode === 'string' && record.widthMode !== 'level')
    );
  }
  async function slotFree(options = null) {
    if (typeof capacity !== 'function') return true;
    const use = await capacity(options || undefined);
    return !use || !Number.isSafeInteger(use.used) || !Number.isSafeInteger(use.limit) || use.used < use.limit;
  }
  function waitingQueue() {
    const rows = [];
    const candidateKeys = ensureNamespaceIndexed()
      ? [...waitingCandidateKeys]
      : store.memoryKeys({ namespace: NAMESPACE, prefix: KEY_PREFIX });
    for (const key of candidateKeys) {
      if (!key.startsWith(KEY_PREFIX)) continue;
      const proven = provenHeadIdentity(key);
      if (proven?.bound && proven.waitingStatus === false) continue;
      if (!proven) {
        let headRow;
        try { headRow = store.getMemory({ namespace: NAMESPACE, key }); } catch { continue; }
        const head = headRow?.value;
        if (head && typeof head.idempotencyKey === 'string' && keyFor(head.idempotencyKey) === key
            && head.contractId === `fc_${hash(head.idempotencyKey).slice(0, 32)}`
            && typeof head.status === 'string' && head.status !== 'waiting_capacity') {
          contractKeys.set(head.contractId, key);
          if (typeof headRow.valueHash === 'string') {
            rememberHeadIdentity(key, { valueHash: headRow.valueHash, bound: true, contractId: head.contractId, waitingStatus: false });
          }
          continue;
        }
      }
      let row;
      try { row = read(key); } catch { continue; }
      if (waitingCapacity(row?.value)) rows.push(row.value);
    }
    return rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.contractId.localeCompare(b.contractId));
  }
  async function drainOnce() {
    const admitted = [];
    if (waitingKnown === false || Date.now() < quietUntil) {
      if (waitingKnown !== false) armCapacityRetry();
      return admitted;
    }
    let queue = null;
    if (!(await slotFree({ unlimited: true, ...(maxShipWaiting ? { maxShip: true } : {}) }))) {
      // After a restart, maxShipWaiting starts false; inspect the queue once so waiting Max-Ship
      // contracts are checked against Max-Ship headroom even while Standard capacity is full.
      if (waitingKnown === null && !maxShipWaiting) {
        queue = waitingQueue();
        waitingKnown = queue.length > 0;
        maxShipWaiting = queue.some(record => maxShipJob(record));
        if (!maxShipWaiting || !(await slotFree({ unlimited: true, maxShip: true }))) {
          if (waitingKnown) armCapacityRetry();
          return admitted;
        }
      } else {
        armCapacityRetry();
        return admitted;
      }
    }
    if (!queue) queue = waitingQueue();
    waitingKnown = queue.length > 0;
    const maxShipQueued = queue.map(record => maxShipJob(record));
    maxShipWaiting = maxShipQueued.some(Boolean);
    if (waitingKnown) noteAdmissionActivity();
    let attempted = false;
    for (const [index, record] of queue.entries()) {
      if ((admissionBackoff.get(record.contractId)?.until || 0) > Date.now()) continue;
      const source = record.reviewSource?.contract || record.capacityRequest?.contract;
      if (!source) continue; // Pre-queue records without a retained request still accept a lead resubmit.
      const maxShip = maxShipQueued[index];
      const unlimited = recordUsesUnlimitedWidth(record) || maxShip;
      // A job of another mode is measured more strictly than Max-Ship: its being full does not stop a Max-Ship job
      // behind it, and neither does a Max-Ship job's own reason (ownBlock).
      const passOn = limitedBy => (!maxShip && maxShipQueued.slice(index + 1).some(Boolean)) || (maxShip && ownBlock(limitedBy));
      if (!(await slotFree(unlimited ? { unlimited: true, ...(maxShip ? { maxShip: true } : {}) } : null))) {
        if (!unlimited) continue;
        if (passOn(null)) continue;
        break;
      }
      // A job whose request is on an Auto choice also waits for the computer and for its own request. The host answers
      // without starting anything, so a job that would only be told to wait again is not resubmitted. A request that
      // is at its own number lets the jobs of other requests behind it through; a full computer stops the round.
      let preview = null;
      if (typeof admissionPreview === 'function') { try { preview = await admissionPreview(record); } catch { preview = null; } }
      if (preview && preview.admit === false) { if (preview.reason === 'request-full' || passOn(preview.capacity?.limitedBy)) continue; break; }
      // The original submission's control-revision precondition was already
      // met; it is not part of inputDigest and would refuse every retry.
      const { expectedControlRevision: _met, ...request } = structuredClone(source);
      const retryInternal = {
        ...(record.capacityInternal ? structuredClone(record.capacityInternal) : {}),
        ...(record.ownedExecution?.owner ? { owner: structuredClone(record.ownedExecution.owner) } : {}),
        ...(record.effortChoice && !record.capacityInternal?.stamped
          ? { stamped: { requestId: record.requestId ?? null, effortChoice: record.effortChoice } } : {}),
        capacityRetry: true,
      };
      attempted = true;
      try {
        const result = await submit({ contract: request, idempotencyKey: record.idempotencyKey }, undefined, retryInternal);
        admissionBackoff.delete(record.contractId);
        if (result?.disposition === 'waiting_capacity') {
          if (result.contract?.operation?.capacity?.limitedBy?.includes('request')) continue;
          if (!unlimited && result.contract?.operation?.capacity?.limitedBy?.includes('cap')) continue;
          if (passOn(result.contract?.operation?.capacity?.limitedBy)) continue;
          break;
        }
        admitted.push(record.contractId);
      } catch (cause) {
        const prev = admissionBackoff.get(record.contractId);
        const failures = (prev?.failures || 0) + 1;
        const until = Date.now() + (maxShip
          ? Math.min(Math.min(capacityRetryMs, MAX_SHIP_RETRY_MS) * 2 ** failures, MAX_SHIP_BACKOFF_MS)
          : Math.min(capacityRetryMs * 2 ** failures, 3600000));
        const code = typeof cause?.code === 'string' && cause.code ? cause.code : 'ADMISSION_RETRY_FAILED';
        const message = typeof cause?.message === 'string' && cause.message ? cause.message.slice(0, 400) : 'Admission retry failed.';
        admissionBackoff.set(record.contractId, { failures, until, code, message, at: now() });
      }
    }
    const remaining = attempted ? waitingQueue().length : queue.length;
    if (remaining) {
      waitingKnown = true;
      if (!attempted && !maxShipWaiting) quietUntil = Date.now() + capacityRetryMs / 2;
      armCapacityRetry();
    } else {
      waitingKnown = false;
      maxShipWaiting = false;
      if (absenceFeedbackQueue.length) setImmediate(pumpAbsenceFeedback);
    }
    if (admitted.length) noteAdmissionActivity();
    return admitted;
  }
  async function admitWaiting() {
    if (draining) { drainAgain = true; return draining; }
    draining = (async () => {
      const admitted = [];
      try { do { drainAgain = false; admitted.push(...await drainOnce()); } while (drainAgain); }
      finally { draining = null; }
      return { admitted };
    })();
    return draining;
  }
  async function findById(contractId) {
    if (typeof contractId !== 'string' || !contractId) error('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'contractId is required.');
    const row = readByContractId(contractId);
    if (row) return row;
    error('FLEET_V5_CONTRACT_NOT_FOUND', 'The retained Fleet V5 contract was not found.');
  }
  const SYNC_LOOKUP_VALUE = Symbol.for('fleet.v5.syncLookupValue');
  function lookup({ contractId, idempotencyKey } = {}) {
    try {
      let val;
      if (idempotencyKey) {
        val = read(keyFor(idempotencyKey))?.value || null;
      } else {
        if (typeof contractId !== 'string' || !contractId) error('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'contractId is required.');
        const row = readByContractId(contractId);
        val = row ? row.value : null;
      }
      const p = Promise.resolve(val);
      p[SYNC_LOOKUP_VALUE] = val;
      return p;
    } catch (cause) {
      if (cause.code === 'FLEET_V5_CONTRACT_NOT_FOUND') {
        const p = Promise.resolve(null);
        p[SYNC_LOOKUP_VALUE] = null;
        return p;
      }
      return Promise.reject(cause);
    }
  }
  // After a restart, retained waiting submits are found immediately and by periodic retry.
  if (typeof capacity === 'function') {
    armCapacityRetry();
    const initialAdmitTimer = setTimeout(() => { admitWaiting().catch(() => {}); }, 50);
    if (typeof initialAdmitTimer.unref === 'function') initialAdmitTimer.unref();
  }
  // The hub proves each stored review once in the background after start, one
  // record per event-loop turn, so reads find proofs instead of computing them.
  if (warmReviewProofs) {
    let keys = [];
    try { keys = store.memoryKeys({ namespace: NAMESPACE, prefix: KEY_PREFIX }).filter(key => key.startsWith(KEY_PREFIX)); } catch { /* reads still validate */ }
    let existingProofKeys = null;
    try { existingProofKeys = new Set(store.memoryKeys({ namespace: PROOF_NAMESPACE })); } catch { existingProofKeys = null; }
    const schedule = (delayMs = 25) => { const timer = setTimeout(warmNext, delayMs); if (typeof timer.unref === 'function') timer.unref(); };
    const warmNext = () => {
      while (keys.length > 0) {
        const key = keys.shift();
        if (existingProofKeys && existingProofKeys.has(`proof-${key.slice(KEY_PREFIX.length)}`)) continue;
        try { read(key); } catch { /* a read of this record reports the refusal */ }
        if (keys.length > 0) schedule(25);
        return;
      }
    };
    if (keys.length) schedule(50);
  }
  // After a restart the memory of which request a job belongs to is rebuilt from the saved job record. A record saved
  // before this build has no choice field; its written value is read through the same mapping (old spelling included).
  requestScopes.setScopeLoader(contractId => {
    const value = readByContractId(contractId)?.value;
    if (!value) return null;
    // fleetLevel and maxAgents are the hosting application's stamp (Max-Ship admission reads fleetLevel); a record
    // saved without them reads exactly as before.
    return { effortChoice: value.effortChoice ?? value.contract?.productEffort ?? value.contract?.userEffort, requestId: value.requestId ?? null,
      ...(value.fleetLevel !== undefined ? { fleetLevel: value.fleetLevel } : {}),
      ...(value.maxAgents !== undefined ? { maxAgents: value.maxAgents } : {}) };
  });
  function waitingSummary() {
    if (waitingKnown === false) return [];
    const queue = waitingQueue();
    waitingKnown = queue.length > 0;
    return queue.map((rec, index) => {
      const backoff = admissionBackoff.get(rec.contractId);
      return {
        contractId: rec.contractId,
        position: index + 1,
        createdAt: rec.createdAt || null,
        reasonCode: rec.operation?.code || 'TREE_SLOT_LIMIT',
        limitedBy: Array.isArray(rec.operation?.capacity?.limitedBy) ? [...rec.operation.capacity.limitedBy] : null,
        summary: typeof rec.operation?.capacity?.summary === 'string' && rec.operation.capacity.summary ? rec.operation.capacity.summary : null,
        computerId: rec.placement?.computerId || rec.contract?.computerId || null,
        ...(backoff ? {
          lastRetryFailure: {
            code: backoff.code || 'ADMISSION_RETRY_FAILED',
            message: backoff.message || 'Admission retry failed.',
            failures: backoff.failures,
            at: backoff.at || null,
            nextRetryAt: Number.isFinite(backoff.until) ? new Date(backoff.until).toISOString() : null,
          },
        } : {}),
      };
    });
  }
  return Object.freeze({ options, review, preflight, library, submit, inspect, determinacy, waiveDeterminacy, answer, amend, cancel, resume, assess, lookup, hasRetainedContractId, quiescentHeadProbe, readSelectionObservations, events, reconcileLeadAlerts, admitWaiting, waitingSummary,
    effortFactsFor, enforceWholeGoalGate, effortOriginFor, resolveEffortFor, resolveEffortChoice, pendingAutoStep });
}

module.exports = Object.freeze({ createFleetV5Contracts, NAMESPACE, submissionIdentity, mapRuleStorage, mapPolicyObservationStorage, selectionWorkIdentity, determinacyBlocks });
