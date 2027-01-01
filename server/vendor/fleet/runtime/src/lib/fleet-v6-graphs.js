'use strict';
const { widthModeOf } = require('./fleet-product-effort');

const crypto = require('node:crypto');
const { mapRuleStorage } = require('./fleet-v5-contracts');
const recordParts = require('./fleet-v5-record-parts');
const { admitLaunch } = require('./fleet-live-capacity');
const { assertNoPlaintextMemorySecrets } = require('./state-store');
const catalogLib = require('./fleet-v5-catalog');
const osAwareCheck = require('./os-aware-check');
const { classifyFleetNodeForTeci } = require('./fleet-v6-teci-split');
function buildPortableArtifactCheckCommand(binding, mode = 'capture') {
  const specB64 = Buffer.from(JSON.stringify({ outputId: binding.outputId, path: binding.path, limit: 3072, mode }), 'utf8').toString('base64');
  const script = [
    "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
    `const spec=JSON.parse(Buffer.from('${specB64}','base64').toString('utf8'));`,
    "try{",
    "const rel=spec.path;",
    "if(typeof rel!=='string'||!rel||rel.length>240||path.isAbsolute(rel)||rel.includes('\\x00'))throw new Error('invalid output binding');",
    "const parts=rel.split(/[\\\\/]/);",
    "if(parts.some(p=>!p||p==='.'||p==='..'||p.includes(':')))throw new Error('invalid output binding');",
    "const realFn=typeof fs.realpathSync.native==='function'?fs.realpathSync.native:fs.realpathSync;",
    "const ws=realFn(process.cwd());",
    "let src=process.cwd();",
    "for(let i=0;i<parts.length;i++){src=path.join(src,parts[i]);const st=fs.lstatSync(src);if(st.isSymbolicLink())throw new Error('symlink output refused');if(i<parts.length-1&&!st.isDirectory())throw new Error('non-directory path component');if(i===parts.length-1&&!st.isFile())throw new Error('output is not a regular file');}",
    "const actual=realFn(src);const r=path.relative(ws,actual);",
    "if(!r||r==='..'||r.startsWith('..'+path.sep)||path.isAbsolute(r))throw new Error('out-of-workspace artifact refused');",
    "const fd=fs.openSync(src,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));",
    "let bytes;try{const fst=fs.fstatSync(fd);if(!fst.isFile()||fst.size>spec.limit)throw new Error('output exceeds '+spec.limit+' bytes');bytes=fs.readFileSync(fd);}finally{fs.closeSync(fd);}",
    "if(bytes.length>spec.limit)throw new Error('output exceeds '+spec.limit+' bytes');",
    "const sha256=crypto.createHash('sha256').update(bytes).digest('hex');",
    "if(spec.mode==='post'){process.stdout.write('FLEET_V6_ARTIFACT_POST:'+Buffer.from(JSON.stringify({version:1,outputId:spec.outputId,path:spec.path,size:bytes.length,sha256})).toString('base64')+'\\n');}",
    "else{const receipt={version:1,outputId:spec.outputId,path:spec.path,size:bytes.length,sha256,data:bytes.toString('base64')};process.stdout.write('FLEET_V6_ARTIFACT:'+Buffer.from(JSON.stringify(receipt)).toString('base64')+'\\n');}",
    "}catch(err){process.stderr.write('FLEET_V6_ARTIFACT_REFUSED:'+(err&&err.message||String(err))+'\\n');process.exit(23);}",
  ].join('');
  return osAwareCheck.encodePortableNodeCommand(script);
}
function declaredNodeChecks(contract) {
  const req = contract?.requirements || contract || {};
  const direct = Array.isArray(req.checks) ? [...req.checks] : [];
  if (contract?.compose === undefined) return direct;
  const compiled = catalogLib.compileContract({ catalog: contract.catalog, compose: contract.compose });
  if (compiled.status !== 'compiled') {
    fail('FLEET_V6_GRAPH_INVALID', 'Node composition does not compile: ' + compiled.problems.map(p => p.code + ': ' + p.message).join(' '));
  }
  return [...direct, ...compiled.checks, ...compiled.tasks.flatMap(t => t.checks)];
}
const NAMESPACE = 'fleet.v6.graphs';
const ARTIFACT_LIMIT = 3072;
const PREFIX = 'graph-';
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function normalizeTaint(raw) {
  if (!raw || typeof raw !== 'object') {
    return { tainted: false, untrustedSources: [], trustLevel: 'verified' };
  }
  const sources = Array.isArray(raw.untrustedSources)
    ? [...new Set(raw.untrustedSources.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))]
    : [];
  const tainted = Boolean(raw.tainted === true || raw.trustLevel === 'untrusted' || sources.length > 0);
  return { tainted, untrustedSources: sources, trustLevel: tainted ? 'untrusted' : 'verified' };
}
function mergeTaintMetadata(...items) {
  const sources = new Set();
  let tainted = false;
  for (const item of items) {
    const norm = normalizeTaint(item);
    if (norm.tainted) tainted = true;
    for (const s of norm.untrustedSources) sources.add(s);
  }
  return { tainted, untrustedSources: [...sources], trustLevel: tainted ? 'untrusted' : 'verified' };
}
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function validateGraph(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('FLEET_V6_GRAPH_INVALID', 'graph must be an object.');
  if (typeof input.idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.idempotencyKey))
    fail('FLEET_V6_GRAPH_INVALID', 'A stable graph idempotencyKey is required.');
  if (!Number.isSafeInteger(input.maxConcurrent) || input.maxConcurrent < 1)
    fail('FLEET_V6_GRAPH_BOUNDS_INVALID', 'maxConcurrent must be a positive integer.');
  if (!Array.isArray(input.nodes) || input.nodes.length < 1)
    fail('FLEET_V6_GRAPH_BOUNDS_INVALID', 'nodes must contain a positive number of model-worker nodes.');
  const byId = new Map();
  for (const node of input.nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node) || typeof node.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(node.id))
      fail('FLEET_V6_GRAPH_INVALID', 'Every node needs a stable valid id.');
    if (byId.has(node.id)) fail('FLEET_V6_GRAPH_DUPLICATE_NODE', `Duplicate node id ${node.id}.`);
    byId.set(node.id, node);
    if (!node.contract || typeof node.contract !== 'object' || Array.isArray(node.contract)
        || typeof node.contract.objective !== 'string' || !node.contract.objective.trim())
      fail('FLEET_V6_GRAPH_INVALID', `Node ${node.id} needs a V5 contract with an objective.`);
    if (!Array.isArray(node.dependsOn || [])) fail('FLEET_V6_GRAPH_INVALID', `Node ${node.id} dependsOn must be a list.`);
    const deps = node.dependsOn || [];
    if (new Set(deps).size !== deps.length) fail('FLEET_V6_GRAPH_DUPLICATE_DEPENDENCY', `Node ${node.id} repeats a dependency.`);
    if (deps.includes(node.id)) fail('FLEET_V6_GRAPH_SELF_DEPENDENCY', `Node ${node.id} cannot depend on itself.`);
    const req = node.contract.requirements || node.contract;
    const outputs = req.outputs || [], checks = declaredNodeChecks(node.contract);
    const guards = node.guards;
    if (!Array.isArray(outputs) || !outputs.length || !Array.isArray(checks) || !checks.length
        || !guards || !Array.isArray(guards.outputIds) || !guards.outputIds.length
        || !Array.isArray(guards.checkIds) || !guards.checkIds.length)
      fail('FLEET_V6_GRAPH_GUARDLESS', `Node ${node.id} must declare outputs, Fleet-run checks, and explicit outputIds/checkIds guards.`);
    const outputIds = new Set(outputs.map(x => x?.id)), checkIds = new Set(checks.map(x => x?.id));
    if (new Set(guards.outputIds).size !== guards.outputIds.length || guards.outputIds.some(id => !outputIds.has(id)))
      fail('FLEET_V6_GRAPH_GUARD_INVALID', `Node ${node.id} output guards must name unique declared output IDs.`);
    if (new Set(guards.checkIds).size !== guards.checkIds.length || guards.checkIds.some(id => !checkIds.has(id)))
      fail('FLEET_V6_GRAPH_GUARD_INVALID', `Node ${node.id} check guards must name unique declared Fleet check IDs.`);
    const bindings = guards.artifacts;
    if (!Array.isArray(bindings) || bindings.length !== guards.outputIds.length
        || new Set(bindings.map(row => row?.outputId)).size !== bindings.length
        || bindings.some(row => !row || typeof row.outputId !== 'string' || !guards.outputIds.includes(row.outputId)
          || typeof row.path !== 'string' || !row.path || require('node:path').isAbsolute(row.path)
          || row.path.length > 240 || row.path.includes('\0')
          || row.path.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.includes(':'))))
      fail('FLEET_V6_GRAPH_ARTIFACT_BINDING_INVALID', `Node ${node.id} must bind every guarded output ID to one safe relative artifact path.`);
    for (const binding of bindings) {
      const output = outputs.find(row => row?.id === binding.outputId);
      if (!output || output.path !== undefined && output.path !== binding.path)
        fail('FLEET_V6_GRAPH_ARTIFACT_BINDING_INVALID', `Node ${node.id} artifact path must match its declared output path.`);
    }
  }
  for (const node of input.nodes) for (const dep of node.dependsOn || [])
    if (!byId.has(dep)) fail('FLEET_V6_GRAPH_UNKNOWN_DEPENDENCY', `Node ${node.id} depends on unknown node ${dep}.`);
  const outputOwners = new Map();
  for (const node of input.nodes) for (const binding of node.guards.artifacts) {
    const conflict = [...outputOwners.keys()].find(path => path === binding.path || path.startsWith(`${binding.path}/`) || binding.path.startsWith(`${path}/`));
    if (conflict) fail('FLEET_V6_GRAPH_ARTIFACT_PATH_CONFLICT', `Nodes ${outputOwners.get(conflict)} and ${node.id} claim overlapping mutable output paths.`);
    outputOwners.set(binding.path, node.id);
  }
  const marks = new Map();
  function visit(id) {
    if (marks.get(id) === 1) fail('FLEET_V6_GRAPH_CYCLE', `Graph contains a dependency cycle at ${id}.`);
    if (marks.get(id) === 2) return;
    marks.set(id, 1); for (const dep of byId.get(id).dependsOn || []) visit(dep); marks.set(id, 2);
  }
  for (const id of byId.keys()) visit(id);
  const finalGuards = input.finalGuards;
  if (!Array.isArray(finalGuards) || !finalGuards.length || finalGuards.some(guard => !guard || !byId.has(guard.nodeId)
      || !Array.isArray(guard.outputIds) || !guard.outputIds.length || !Array.isArray(guard.checkIds) || !guard.checkIds.length
      || guard.outputIds.some(id => !byId.get(guard.nodeId).guards.outputIds.includes(id))
      || guard.checkIds.some(id => !byId.get(guard.nodeId).guards.checkIds.includes(id))))
    fail('FLEET_V6_GRAPH_FINAL_GUARD_INVALID', 'finalGuards must explicitly bind output and Fleet check IDs to declared nodes.');
  const modelPolicy = typeof input.modelPolicy === 'string' && ['frontier', 'local', 'mixed', 'turbo'].includes(input.modelPolicy.trim().toLowerCase())
    ? input.modelPolicy.trim().toLowerCase() : undefined;
  const taint = input.taint ? normalizeTaint(input.taint) : undefined;
  return { idempotencyKey: input.idempotencyKey, maxConcurrent: input.maxConcurrent,
    ...(modelPolicy ? { modelPolicy } : {}),
    ...(taint ? { taint } : {}),
    nodes: input.nodes.map(node => structuredClone({ ...node, dependsOn: node.dependsOn || [], guards: { ...node.guards, artifacts: node.guards.artifacts.map(row => ({ ...row })) } })),
    finalGuards: structuredClone(finalGuards) };
}
function createFleetV6Graphs({ store, nativeContracts, identity = {}, workspaceRoot = identity.workspaceRoot || identity.stateRoot || null,
  runtimeDirectory = null, resourceSnapshot = null, releaseWorker = null, localComputerId = null, now = () => new Date().toISOString(),
  teciExecutor = null, hubBudget = null, getTeciPolicy = null } = {}) {
  if (!store || typeof store.getMemory !== 'function' || typeof store.setMemory !== 'function') throw new TypeError('V6 graphs require Fleet StateStore.');
  if (!nativeContracts || typeof nativeContracts.submit !== 'function' || typeof nativeContracts.inspect !== 'function') throw new TypeError('V6 graphs require the native V5 contract service.');
  const fullIdentity = { generation: identity.generation ?? 'fleetV2', stateRoot: identity.stateRoot ?? store.file ?? 'unknown-state-root',
    actor: identity.actor ?? 'unknown-actor', treeKey: identity.treeKey ?? 'unknown-tree' };
  const identityDigest = hash(stable(fullIdentity));
  // Multi-computer & cross-OS V6 graph placement (D1849/D1852):
  // Single-computer hubs (!hub) or parts explicitly pinned to the local Linux hub use local bwrap snapshot overlays.
  // Multi-computer workspace parts leave computerId open for Fleet placement (or honor an allowed workspace peer) and use
  // cross-OS portable Node SHA-256 pre/post artifact guards + hardware-confined peer check execution + output sync.
  const hubComputer = () => {
    try { const id = typeof localComputerId === 'function' ? localComputerId() : localComputerId; return typeof id === 'string' && id.trim() ? id.trim() : null; }
    catch { return null; }
  };
  const usesLocalHubSnapshot = node => {
    const hub = hubComputer();
    if (!hub) return true;
    const explicit = node?.contract?.computerId;
    return typeof explicit === 'string' && (explicit === hub || explicit === 'local');
  };
  function assertGuardPlacement(node) {
    const hub = hubComputer();
    const contract = node.contract || {}, allowed = contract.constraints?.allowedComputerIds;
    if (Array.isArray(allowed)) {
      if (allowed.length === 0) {
        fail('FLEET_V6_GRAPH_GUARD_COMPUTER_OUTSIDE_WORKSPACE', `Graph part ${node.id} has an empty allowedComputerIds constraint; no workspace computer is enabled for workers.`);
      }
      if (typeof contract.computerId === 'string' && contract.computerId) {
        const localAliasAllowed = contract.computerId === 'local' && Boolean(hub) && allowed.includes(hub);
        if (!allowed.includes(contract.computerId) && !localAliasAllowed) {
          fail('FLEET_V6_GRAPH_GUARD_COMPUTER_OUTSIDE_WORKSPACE', `Graph part ${node.id} names computer ${contract.computerId}, which is outside this workspace's allowed computers.`);
        }
      }
    }
  }
  const placedContract = contract => contract;
  const namespace = `${NAMESPACE}.${identityDigest}`;
  const partNamespace = `${namespace}.parts`;
  const key = idempotencyKey => PREFIX + hash(`${identityDigest}\0${idempotencyKey}`);
  // Only graph state/identity stays inline. Nodes carry complete contracts and
  // growing native observations; the shared native splitter bounds each piece.
  const inline = new Set(['schema', 'graphId', 'identity', 'identityDigest', 'graphIdempotencyKey', 'storageKey',
    'idempotencyKey', 'inputDigest', 'revision', 'status', 'maxConcurrent', 'retainedNodeCount', 'actualWorkerCount',
    'createdAt', 'updatedAt', 'parts', 'admission']);
  const graphSnapshotCache = new Map();
  function read(storageKey, depCollector = null) {
    const row = store.getMemory({ namespace, key: storageKey });
    if (!row) return row;
    const value = recordParts.join(row.value, storageKey, pieceKey => {
      const pRow = store.getMemory({ namespace: partNamespace, key: pieceKey });
      if (depCollector && pRow && typeof pRow.valueHash === 'string') {
        depCollector.push({ namespace: partNamespace, key: pieceKey, expectedHash: pRow.valueHash });
      }
      return pRow?.value;
    });
    const logical = mapRuleStorage(value, 'decode');
    assertNoPlaintextMemorySecrets(mapRuleStorage(logical, 'encode'));
    return { ...row, value: logical };
  }
  function immutable(pieceKey, value) {
    const previous = store.getMemory({ namespace: partNamespace, key: pieceKey });
    if (previous) {
      if (stable(previous.value) !== stable(value)) fail('FLEET_V6_GRAPH_PART_CONFLICT', 'A retained graph part differs from its immutable content.');
      return;
    }
    try { store.setMemory({ namespace: partNamespace, key: pieceKey, value,
      note: 'Retained part or attempted head of a private Fleet V6 graph.', tags: ['fleet-v6', 'graph-part'], expectedRevision: 0 }); }
    catch (cause) {
      const raced = store.getMemory({ namespace: partNamespace, key: pieceKey });
      if (!raced || stable(raced.value) !== stable(value)) throw cause;
    }
  }
  function ensureIndex(record) {
    const indexKey = `id-${record.graphId}`, value = { storageKey: record.storageKey };
    const previous = store.getMemory({ namespace, key: indexKey });
    if (previous) {
      if (previous.value.storageKey !== record.storageKey) fail('FLEET_V6_GRAPH_INDEX_INVALID', 'The graph ID index names a different record.');
      return;
    }
    try { store.setMemory({ namespace, key: indexKey, value, note: 'Fleet V6 graph ID index.', tags: ['fleet-v6', 'contract-graph'], expectedRevision: 0 }); }
    catch (cause) {
      if (store.getMemory({ namespace, key: indexKey })?.value.storageKey !== record.storageKey) throw cause;
    }
  }
  function persist(record, expectedRevision) {
    const stored = mapRuleStorage(record, 'encode');
    // Scan the entire typed value, including sensitive field names and strings
    // that would cross a piece boundary, BEFORE any piece or index is written.
    assertNoPlaintextMemorySecrets(stored);
    const previous = store.getMemory({ namespace, key: record.storageKey });
    const { head, writes } = recordParts.split(stored, record.storageKey,
      { previous: previous?.value, revision: expectedRevision + 1, always: [], inline });
    if (Buffer.byteLength(JSON.stringify(head)) > recordParts.VALUE_LIMIT)
      fail('MEMORY_VALUE_TOO_LARGE', 'The durable graph head exceeds the 32768-byte memory limit.');
    for (const piece of writes) immutable(piece.key, piece.value);
    // Verify completeness even for reused parts before publishing authority.
    recordParts.join(head, record.storageKey, pieceKey => store.getMemory({ namespace: partNamespace, key: pieceKey })?.value);
    // Retain every attempted head and every old piece, including failed CAS
    // attempts. Unlike V5's release policy, graph history is never overwritten.
    immutable(`head-${hash(record.storageKey)}/${expectedRevision + 1}/${hash(stable(head))}`, head);
    ensureIndex(record);
    return store.setMemory({ namespace, key: record.storageKey, value: head,
      note: 'Private durable Fleet V6 contract graph.', tags: ['fleet-v6', 'contract-graph'], expectedRevision });
  }
  function save(record, expectedRevision) {
    record.revision = expectedRevision + 1; record.updatedAt = now();
    return persist(record, expectedRevision);
  }
  function view(record) {
    const copy = structuredClone(record); delete copy.storageKey; delete copy.workspaceScope;
    const tokenFields = [['input', 'inputTokens'], ['output', 'outputTokens'], ['cacheRead', 'cacheReadTokens'], ['cacheWrite', 'cacheWriteTokens']];
    const validSubtotal = value => Number.isSafeInteger(value?.subtotal) && value.subtotal >= 0;
    const validCount = value => Number.isSafeInteger(value) && value >= 0;
    const measured = node => tokenFields.some(([, native]) => validSubtotal(node.usage?.tokens?.[native])
      && validCount(node.usage.tokens[native].measuredAttempts) && node.usage.tokens[native].measuredAttempts > 0);
    const safeTotal = values => {
      let total = 0;
      for (const value of values) {
        if (!validCount(value)) return null;
        total += value;
        if (!Number.isSafeInteger(total)) return null;
      }
      return total;
    };
    const usageComplete = usage => {
      if (usage?.complete !== true || !Array.isArray(usage.issues) || usage.issues.length !== 0) return false;
      const coverage = usage.coverage;
      if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return false;
      return Object.values(coverage).every(value => validCount(value) && value === 0);
    };
    const known = copy.nodes.filter(measured).length;
    const workers = copy.nodes.flatMap(node => Array.isArray(node.actualWorker) ? node.actualWorker : node.actualWorker ? [node.actualWorker] : []);
    const workerObservations = workers.filter(worker => ['starting', 'running', 'paused', 'stopped', 'completed', 'held', 'failed', 'removed'].includes(worker.state)).length;
    const runningKnown = workers.filter(worker => worker.state === 'running' && worker.turn === 'running').length;
    copy.resources = { retainedGraphNodes: copy.retainedNodeCount, retainedNodeLimit: null, maxConcurrent: copy.maxConcurrent,
      liveTreeWidth: copy.admission?.live?.maxChildren ?? null, liveTreeDepth: copy.admission?.live?.maxDepth ?? null,
      currentlyRunningWorkers: workerObservations >= copy.nodes.length ? runningKnown : null,
      runningWorkerObservationUnknownNodes: Math.max(0, copy.nodes.length - workerObservations) };
    const releasePending = copy.nodes.filter(node => node.status === 'verified' && node.release?.status === 'pending').length;
    const releaseUnknown = copy.nodes.filter(node => node.status === 'verified' && node.release?.status === 'unknown').length;
    copy.releaseCoverage = { checkedNodes: copy.nodes.filter(node => node.status === 'verified').length,
      releasedNodes: copy.nodes.filter(node => node.status === 'verified' && node.release?.status === 'released').length,
      pendingNodes: releasePending, unknownNodes: releaseUnknown,
      occupiedGraphSlots: copy.nodes.filter(node => ['submitting', 'submitted', 'in_progress', 'verifying', 'paused', 'unknown'].includes(node.status)
        || node.status === 'verified' && ['pending', 'unknown'].includes(node.release?.status)).length };
    const aggregateTokens = Object.fromEntries(tokenFields.map(([field, nativeField]) => {
      const values = copy.nodes.map(node => node.usage?.tokens?.[nativeField]);
      const valid = values.map(validSubtotal);
      let sum = 0, overflow = false;
      for (let i = 0; i < values.length; i++) if (valid[i]) {
        sum += values[i].subtotal;
        if (!Number.isSafeInteger(sum)) overflow = true;
      }
      const unknownNodes = valid.filter(value => !value).length;
      const measuredAttempts = safeTotal(values.map(value => value?.measuredAttempts));
      const unknownAttempts = safeTotal(values.map(value => value?.unknownAttempts));
      return [field, { subtotal: unknownNodes || overflow ? null : sum, unknownNodes, overflow,
        measuredAttempts, unknownAttempts,
        complete: unknownNodes === 0 && !overflow && measuredAttempts !== null && measuredAttempts > 0
          && unknownAttempts === 0 && values.every(value => value?.complete === true)
          && copy.nodes.every(node => usageComplete(node.usage)) }];
    }));
    const fullyMeasuredNodes = copy.nodes.filter(node => usageComplete(node.usage) && tokenFields.every(([, field]) => {
      const value = node.usage?.tokens?.[field]; return validSubtotal(value) && validCount(value?.measuredAttempts)
        && value.measuredAttempts > 0 && validCount(value.unknownAttempts) && value.unknownAttempts === 0 && value.complete === true;
    })).length;
    copy.costCoverage = { nodes: copy.nodes.length, measuredNodes: known, partiallyMeasuredNodes: known - fullyMeasuredNodes,
      fullyMeasuredNodes, unknownNodes: copy.nodes.length - known,
      tokenAccounting: 'native-provider-reported', aggregateTokens,
      perNode: copy.nodes.map(node => ({ id: node.id, usage: node.usage || { attribution: 'unknown' }, selection: node.selection || null, worker: node.actualWorker || null })) };
    return copy;
  }
  const idForNode = (record, nodeId) => `v6-${identityDigest.slice(0, 20)}-${hash(`${record.idempotencyKey}\0${nodeId}`).slice(0, 32)}`;
  async function inspectNode(node) {
    if (!node.native?.contractId) return null;
    return nativeContracts.inspect({ contractId: node.native.contractId });
  }
  function checkedProjection(native, node) {
    // Native check rows are scanned as typed data before any artifact receipt
    // can cause a memory write. Captured opaque bytes retain their established
    // base64 representation; this does not reinterpret artifact contents.
    assertNoPlaintextMemorySecrets(mapRuleStorage({ checkedOutcome: native?.checkedOutcome,
      reportedOutcome: native?.reportedOutcome }, 'encode'));
    const expected = new Set(node.guards.checkIds);
    const verification = native?.checkedOutcome?.fleetVerification;
    const hub = hubComputer();
    const isRemotePeerRecord = !verification && Boolean(hub) && typeof native?.computerId === 'string' && native.computerId !== hub && native.computerId !== 'local';
    const checkRows = verification?.checks || (isRemotePeerRecord && Array.isArray(native?.checkedOutcome?.checks) ? native.checkedOutcome.checks : []);
    const rowChecks = (native?.reportedOutcome?.items || []).flatMap(item => item.verification?.checks || []);
    const checks = checkRows.length ? checkRows : rowChecks;
    const byId = new Map(checks.map(check => [check.id, check]));
    const matches = [...expected].map(id => byId.get(id));
    const revision = native?.reportedOutcome?.items?.find(item => expected.has(item.verification?.checks?.[0]?.id))?.taskRevision
      ?? native?.reportedOutcome?.items?.[0]?.taskRevision
      ?? (isRemotePeerRecord ? (native?.execution?.taskRevision ?? null) : undefined);
    const taskRevMatches = verification
      ? (native?.reportedOutcome?.items?.length > 0 && native?.reportedOutcome?.items?.filter(item => item.verification?.status === 'passed')
          .every(item => item.taskRevision === item.verification.taskRevision && item.taskRevision === item.verification.verificationTaskRevision) || false)
      : (isRemotePeerRecord && native?.status === 'completed' && Number.isSafeInteger(native?.execution?.taskRevision));
    const outcomeRows = native?.reportedOutcome?.items || [];
    const reportedArtifacts = outcomeRows.flatMap(item => item.artifacts || []);
    const allExpectedChecksPassed = matches.length > 0
      && matches.every(check => check?.status === 'passed' && check.exitCode === 0 && check.timedOut !== true);
    const fleetChecksPassed = allExpectedChecksPassed && taskRevMatches && (
      (native?.checkedOutcome?.status === 'verified' && verification?.status === 'passed' && verification?.source === 'Fleet')
      || (isRemotePeerRecord && native?.status === 'completed' && native?.checkedOutcome?.status === 'verified')
    );
    const outputReferencesPassed = isRemotePeerRecord
      ? (outcomeRows.length > 0 || native?.status === 'completed')
      : (outcomeRows.length > 0 && node.guards.outputIds.every(id => {
          const binding = node.guards.artifacts?.find(row => row.outputId === id);
          return binding && reportedArtifacts.some(artifact => artifact.id === id && artifact.reference === binding.path);
        }));
    const snapshots = [], snapshotErrors = [];
    let guardMutatedArtifact = false;
    for (const binding of fleetChecksPassed && outputReferencesPassed ? node.guards.artifacts || [] : []) {
      const checkId = node.artifactChecks?.[binding.outputId];
      const row = byId.get(checkId);
      const marker = /FLEET_V6_ARTIFACT:([A-Za-z0-9+/=]+)/.exec(row?.outputTail || '');
      if (!marker) continue;
      try {
        const receipt = JSON.parse(Buffer.from(marker[1], 'base64').toString('utf8'));
        const bytes = Buffer.from(receipt.data, 'base64');
        if (receipt.version !== 1 || receipt.outputId !== binding.outputId || receipt.path !== binding.path || bytes.length !== receipt.size
            || bytes.length > ARTIFACT_LIMIT || hash(bytes) !== receipt.sha256) continue;
        const postCheckId = node.postArtifactChecks?.[binding.outputId];
        if (postCheckId) {
          const postRow = byId.get(postCheckId);
          const postMarker = /FLEET_V6_ARTIFACT_POST:([A-Za-z0-9+/=]+)/.exec(postRow?.outputTail || '');
          if (!postMarker) { guardMutatedArtifact = true; snapshotErrors.push({ outputId: binding.outputId, code: 'ARTIFACT_POST_GUARD_MISSING' }); continue; }
          const postReceipt = JSON.parse(Buffer.from(postMarker[1], 'base64').toString('utf8'));
          if (postReceipt.sha256 !== receipt.sha256 || postReceipt.size !== receipt.size || postReceipt.path !== binding.path) {
            guardMutatedArtifact = true;
            snapshotErrors.push({ outputId: binding.outputId, code: 'ARTIFACT_MUTATED_DURING_GUARD' });
            continue;
          }
        }
        const artifactKey = `sha256-${receipt.sha256}`;
        const artifactNamespace = `${namespace}.artifacts`;
        let saved = store.getMemory({ namespace: artifactNamespace, key: artifactKey });
        if (!saved) {
          try { store.setMemory({ namespace: artifactNamespace, key: artifactKey,
            value: { digest: receipt.sha256, size: bytes.length, data: bytes.toString('base64') },
            note: 'Immutable bytes captured by a Fleet-run V6 artifact guard.', tags: ['fleet-v6', 'checked-artifact'], expectedRevision: 0 }); }
          catch { /* Read below reconciles a concurrent immutable insert. */ }
          saved = store.getMemory({ namespace: artifactNamespace, key: artifactKey });
        }
        if (!saved || saved.value.digest !== receipt.sha256 || saved.value.data !== bytes.toString('base64')) continue;
        snapshots.push({ outputId: binding.outputId, path: binding.path, digest: receipt.sha256, size: bytes.length,
          storeKey: artifactKey, checkId, source: 'Fleet', taskRevision: revision ?? null });
      } catch (cause) { snapshotErrors.push({ outputId: binding.outputId, code: cause.code || cause.name || 'ARTIFACT_CAPTURE_UNKNOWN' }); }
    }
    const artifacts = reportedArtifacts.length > 0
      ? reportedArtifacts
      : (isRemotePeerRecord ? snapshots.map(s => ({ id: s.outputId, reference: s.path })) : []);
    const outputComplete = !guardMutatedArtifact && (outcomeRows.length > 0 || isRemotePeerRecord) && node.guards.outputIds.every(id => {
      const binding = node.guards.artifacts?.find(row => row.outputId === id);
      return binding && artifacts.some(artifact => artifact.id === id && artifact.reference === binding.path)
        && snapshots.some(snapshot => snapshot.outputId === id && snapshot.path === binding.path);
    });
    const passed = fleetChecksPassed && outputComplete;
    const peerTerminalCheckFailed = isRemotePeerRecord && native?.checkedOutcome?.status === 'failed' && native?.status !== 'in_progress';
    const failed = guardMutatedArtifact || peerTerminalCheckFailed || native?.checkedOutcome?.fleetVerification?.status === 'failed' || native?.status === 'failed'
      || native?.status === 'held' || native?.status === 'rework' || native?.checkedOutcome?.status === 'review-required';
    const effectiveVerificationStatus = verification?.status || (passed ? 'passed' : (peerTerminalCheckFailed || guardMutatedArtifact ? 'failed' : 'unknown'));
    const effectiveVerificationSource = verification?.source || (isRemotePeerRecord && (passed || peerTerminalCheckFailed) ? 'Fleet' : null);
    return { passed, failed, status: passed ? 'verified' : failed ? 'failed' : native?.status === 'cancelled' ? 'cancelled' : 'unknown',
      evidence: { producerContractId: native?.contractId || node.native.contractId,
        contractRevision: native?.revision ?? null, taskRevision: revision ?? null,
        checkRevision: verification?.taskRevision ?? revision ?? null, checkIds: [...expected], checks: structuredClone(checks),
        verificationStatus: effectiveVerificationStatus, verificationSource: effectiveVerificationSource,
        outputRows: outcomeRows.map(item => ({ taskRevision: item.taskRevision ?? revision ?? null, artifacts: item.artifacts || (isRemotePeerRecord ? artifacts : []) })), artifactEvidence: structuredClone(artifacts),
        outputComplete, taskRevisionMatched: taskRevMatches,
        outputIds: node.guards.outputIds, checkIds: [...expected], artifacts: structuredClone(artifacts), snapshots, snapshotErrors, evidenceDigest: hash(stable(checks)) } };
  }
  function dependencyContext(record, node) {
    return node.dependsOn.map(depId => {
      const producer = record.nodes.find(candidate => candidate.id === depId);
      if (producer.status !== 'verified' || !producer.guardEvidence) return null;
      const depTaint = mergeTaintMetadata(record.taint, producer.taint, producer.contract?.taint, producer.teciResult?.taint);
      const taintPrefix = depTaint.tainted ? `[UNTRUSTED_TAINT: ${depTaint.untrustedSources.join(', ') || depId}] ` : '';
      if (producer.teciResult?.ok === true && producer.guardEvidence.teciVerified === true) {
        const snippet = String(producer.teciResult.output || '').slice(0, 2000);
        return {
          id: `v6-${depId}`,
          reference: `fleet-v6://graph/${record.graphId}/node/${depId}/teci`,
          description: `${taintPrefix}Verified TECI sub-task ${depId} (${producer.teciResult.kind || 'teci-api'}): ${snippet}`,
          ...(depTaint.tainted ? { taint: depTaint } : {}),
        };
      }
      const artifacts = producer.guardEvidence.artifacts || [];
      const snapshots = (producer.guardEvidence.snapshots || []).map(snapshot => {
        const saved = store.getMemory({ namespace: `${namespace}.artifacts`, key: snapshot.storeKey });
        if (!saved || saved.value.digest !== snapshot.digest || hash(Buffer.from(saved.value.data, 'base64')) !== snapshot.digest) return null;
        return { ...snapshot, data: saved.value.data };
      });
      if (snapshots.length !== producer.guards.outputIds.length) return null;
      return { id: `v6-${depId}`, reference: `fleet-v6://graph/${record.graphId}/node/${depId}/revision/${producer.guardEvidence.taskRevision}`,
        description: `${taintPrefix}Verified producer ${depId}, contract ${producer.guardEvidence.producerContractId}, contract revision ${producer.guardEvidence.contractRevision}, task/check revision ${producer.guardEvidence.checkRevision}, outputs ${JSON.stringify(artifacts)}, immutable checked snapshots ${JSON.stringify(snapshots)}, checks ${producer.guards.checkIds.join(', ')}, evidence digest ${producer.guardEvidence.evidenceDigest}.`,
        ...(depTaint.tainted ? { taint: depTaint } : {}) };
    });
  }
  async function reconcile(record) {
    let changed = false;
    for (const node of record.nodes) {
      const nativeResumableHold = ['held', 'rework'].includes(node.native?.status);
      if (!node.native?.contractId || (['failed', 'cancelled'].includes(node.status) && !nativeResumableHold)) continue;
      try {
        const native = await inspectNode(node);
        assertNoPlaintextMemorySecrets(mapRuleStorage({ usage: native?.operationalObservation?.usage,
          members: native?.workforceMembers?.members }, 'encode'));
        const nextNativeStatus = typeof native?.status === 'string' ? native.status : node.native?.status;
        const projection = checkedProjection(native, node);
        const next = projection.passed ? 'verified' : projection.failed ? 'failed' : projection.status === 'cancelled' ? 'cancelled'
          : ['submitted', 'assigned', 'prepared', 'preparing', 'in_progress', 'verifying', 'paused'].includes(native?.status) ? native.status : 'unknown';
        const nextUsage = native?.operationalObservation?.usage || { status: 'unknown', attribution: 'unknown' };
        const nextWorkers = Array.isArray(native?.workforceMembers?.members) && native.workforceMembers.members.length
          ? structuredClone(native.workforceMembers.members)
          : native?.execution?.nodeId ? [{ nodeId: native.execution.nodeId, state: 'unknown', turn: 'unknown', accountBinding: native.accountBinding || null }] : null;
        if (node.status !== next || node.native?.status !== nextNativeStatus
            || (projection.evidence && stable(node.guardEvidence || {}) !== stable(projection.evidence))
            || stable(node.usage || {}) !== stable(nextUsage) || stable(node.actualWorker || null) !== stable(nextWorkers)) {
          node.status = next; node.nativeRevision = native?.revision ?? node.nativeRevision;
          if (node.native && nextNativeStatus) node.native.status = nextNativeStatus;
          if (projection.evidence) node.guardEvidence = projection.evidence;
          node.actualWorker = nextWorkers;
          node.usage = nextUsage;
          changed = true;
        }
      } catch (cause) {
        if (cause.code === 'MEMORY_SECRET_REJECTED') throw cause;
        node.status = 'unknown'; node.inspectError = { code: cause.code || 'FLEET_V6_NATIVE_INSPECT_UNKNOWN' }; changed = true;
      }
    }
    if (changed) save(record, record.revision);
  }
  async function schedule(record) {
    await reconcile(record);
    for (const node of record.nodes) {
      const nativeNonTerminal = ['submitted', 'assigned', 'prepared', 'preparing', 'in_progress', 'verifying', 'paused', 'held', 'rework'].includes(node.native?.status)
        && node.status !== 'verified' && record.status !== 'cancelled';
      const cleanRev = node.guardEvidence?.checkRevision ?? node.nativeRevision ?? 1;
      if (!nativeNonTerminal && (['verified', 'failed', 'cancelled'].includes(node.status)
          || ['passed', 'failed'].includes(node.guardEvidence?.verificationStatus))
          && node.snapshotId && node.snapshotCleanedRevision !== cleanRev) {
        try {
          const cleaned = require('./fleet-v6-artifact-check').cleanup(node.snapshotId) === true;
          node.snapshotCleaned = cleaned;
          if (cleaned) node.snapshotCleanedRevision = cleanRev;
        } catch { node.snapshotCleaned = false; }
      }
    }
    for (const node of record.nodes) if (node.status === 'blocked' && node.blockedBy) {
      const dependency = record.nodes.find(candidate => candidate.id === node.blockedBy);
      if (dependency?.status === 'verified') {
        node.blockedHistory = [...(node.blockedHistory || []), { dependency: node.blockedBy, reason: 'dependency-later-verified', at: now() }];
        node.status = 'pending'; delete node.blockedBy;
      }
    }
    if (record.status === 'cancelled' || record.status === 'failed') return record;
    if (['cancelling', 'cancellation-unknown'].includes(record.status)) {
      const unresolved = record.nodes.some(node => ['unknown', 'cancellation-requested', 'submitting'].includes(node.status));
      const nextStatus = unresolved ? 'cancellation-unknown' : 'cancelled';
      if (record.status !== nextStatus) { record.status = nextStatus; save(record, record.revision); }
      return record;
    }
    if (typeof releaseWorker === 'function') for (const node of record.nodes) {
      const workerId = node.native?.execution?.nodeId;
      if (node.status !== 'verified' || !workerId || node.release?.status === 'released') continue;
      try {
        const receipt = await releaseWorker({ graphId: record.graphId, contractId: node.native.contractId, nodeId: workerId,
          computerId: node.selection?.computerId || null });
        node.release = receipt?.status === 'released' ? { status: 'released', at: now(), evidence: receipt.evidence || null }
          : { status: receipt?.status === 'pending' ? 'pending' : 'unknown', code: receipt?.code || 'FLEET_V6_WORKER_RELEASE_UNKNOWN' };
      } catch (cause) { node.release = { status: 'unknown', code: cause.code || 'FLEET_V6_WORKER_RELEASE_UNKNOWN' }; }
      save(record, record.revision);
    }
    const graphWorkerIds = record.nodes.flatMap(row => Array.isArray(row.actualWorker) ? row.actualWorker : row.actualWorker ? [row.actualWorker] : []).map(row => row.nodeId).filter(Boolean);
    const snapshot = typeof resourceSnapshot === 'function' ? await resourceSnapshot({ graphId: record.graphId, graphWorkerIds, autoWidth: record.autoWidth === true }) : null;
    // The graph's own durable owner context travels with every part it submits, so a part is
    // owned by the lead that asked for the graph even though this scheduler submits it later.
    const carriedOwner = record.owner ? { owner: record.owner } : null;
    const stampedOptions = record.effortFacts ? { stamped: record.effortFacts, ...carriedOwner }
      : record.effortLeadTurn === true ? { leadTurn: true, ...carriedOwner } : carriedOwner;
    // Retain the submitting lead's workspace scope so placement and remote Knowledge follow the lead
    // that asked for the graph, not whichever caller's inspect drives this scheduler.
    const scopeLib = require('./fleet-workspace-scope');
    const retainedScope = Object.hasOwn(record, 'workspaceScope')
      ? (record.workspaceScope ? scopeLib.normalizeWorkspaceScope(record.workspaceScope) : null) : undefined;
    const submitPart = (...submitArgs) => (retainedScope === undefined
      ? nativeContracts.submit(...submitArgs)
      : scopeLib.withRetainedWorkspaceScope(retainedScope, () => nativeContracts.submit(...submitArgs)));
    const readTeciRuntimeConfig = () => {
      const budgetPol = typeof hubBudget?.teciPolicy === 'function' ? hubBudget.teciPolicy() : null;
      const customPol = typeof getTeciPolicy === 'function' ? getTeciPolicy() : null;
      const preset = customPol?.activationPreset || record.effortFacts?.activationPreset || 'auto';
      const apiActive = customPol?.apiActive ?? budgetPol?.apiActive ?? record.effortFacts?.teciApiEnabled ?? false;
      const effectiveNodes = apiActive
        ? (Number.isSafeInteger(customPol?.effectiveNodes) ? customPol.effectiveNodes
          : Number.isSafeInteger(budgetPol?.effectiveNodes) ? budgetPol.effectiveNodes
          : (Number.isSafeInteger(record.effortFacts?.teciNodes) ? record.effortFacts.teciNodes : 0))
        : 0;
      return { preset, apiActive: Boolean(apiActive && effectiveNodes > 0), effectiveNodes: Math.max(0, effectiveNodes) };
    };
    const concurrentCap = record.autoWidth === true ? Number.MAX_SAFE_INTEGER : record.maxConcurrent;
    const externalRunning = Number.isSafeInteger(snapshot?.outsideOccupants) ? snapshot.outsideOccupants : 0;
    const externalUnknown = snapshot?.known === true ? Math.max(0, snapshot.unknownOccupants || 0) : Math.max(1, snapshot?.unknownOccupants || 1);
    const graphModelPolicy = String(record.modelPolicy || record.policy?.modelPolicy || '').trim().toLowerCase();
    const isLocalOnlyGraph = graphModelPolicy === 'local';
    const applyNodePolicyAndTaint = (contract, node, deps) => {
      const mergedTaint = mergeTaintMetadata(record.taint, node.taint, contract.taint, ...deps.map(d => d?.taint));
      if (mergedTaint.tainted) {
        node.taint = mergedTaint;
        contract.taint = mergedTaint;
        record.taint = mergeTaintMetadata(record.taint, mergedTaint);
      }
      if (isLocalOnlyGraph || ['local', 'turbo'].includes(String(contract.modelPolicy || '').trim().toLowerCase())) {
        if (String(contract.modelPolicy || '').trim().toLowerCase() !== 'turbo') contract.modelPolicy = 'local';
        contract.provider = 'local';
      }
    };
    const isFrontierActive = (node) => node.selection?.route !== 'teci-api' && node.selection?.provider !== 'local'
      && (['submitting', 'submitted', 'in_progress', 'verifying', 'paused', 'unknown'].includes(node.status)
        || node.status === 'verified' && ['pending', 'unknown'].includes(node.release?.status));
    let active = record.nodes.filter(isFrontierActive).length;
    for (const node of record.nodes.filter(row => row.status === 'submitting')) {
      const deps = dependencyContext(record, node);
      if (deps.some(x => x === null)) { node.status = 'unknown'; continue; }
      const contract = structuredClone(node.contract);
      const prior = contract.requirements?.inputs || contract.inputs || [];
      const edgeInputs = deps.map(({ taint: _t, ...input }) => ({ ...input }));
      applyNodePolicyAndTaint(contract, node, deps);
      if (contract.requirements) contract.requirements.inputs = [...prior, ...edgeInputs]; else contract.inputs = [...prior, ...edgeInputs];
      if (edgeInputs.length) contract.objective += `\n\nVerified dependency context:\n${edgeInputs.map(item => `- ${item.description} (${item.reference})`).join('\n')}`;
      try { const receipt = await submitPart({ contract: placedContract(contract), idempotencyKey: node.idempotencyKey }, undefined, stampedOptions); const native = receipt?.contract;
        if (!native?.contractId) node.status = 'unknown'; else { node.native = { contractId: native.contractId, revision: native.revision, status: native.status, execution: native.execution || null, disposition: receipt.disposition }; node.status = 'submitted'; }
      } catch (cause) {
        node.status = (cause.code === 'FLEET_HUB_CAPACITY' || (isLocalOnlyGraph && cause.code === 'LOCAL_NO_CAPACITY')) ? 'pending' : 'unknown';
        node.submitError = { code: cause.code || 'FLEET_V6_SUBMIT_RECONCILE_UNKNOWN' };
        if (isLocalOnlyGraph && node.status === 'pending') node.localWait = { reason: 'local_wait_no_capacity', at: now() };
      }
      save(record, record.revision);
    }
    active = record.nodes.filter(isFrontierActive).length;
    // Quota-Saver TECI sub-task routing: eligible read/verify/localize/inspect/digest nodes execute via
    // teciExecutor up to global `n` TECI nodes (0n when API is off — never caps frontier nodes!).
    // Local-only graphs skip hosted TECI completely and never fall back to frontier.
    if (typeof teciExecutor === 'function' && !isLocalOnlyGraph) {
      const teciCfg = readTeciRuntimeConfig();
      if (teciCfg.apiActive && teciCfg.effectiveNodes > 0) {
        const teciEligibleBatch = [];
        for (const node of record.nodes) {
          if (node.status !== 'pending' || node.teciFallback) continue;
          const deps = dependencyContext(record, node);
          if (deps.some(x => x === null)) continue;
          const cls = classifyFleetNodeForTeci(node.contract || node, {
            preset: teciCfg.preset,
            teciApiEnabled: teciCfg.apiActive,
            teciNodes: teciCfg.effectiveNodes,
          });
          if (!cls.eligible) continue;
          teciEligibleBatch.push({ node, deps, cls });
        }
        const batchSlots = [];
        for (const item of teciEligibleBatch) {
          const slotKey = `graph-teci:${record.graphId}:${item.node.id}`;
          if (typeof hubBudget?.claimTeci === 'function') {
            const claim = hubBudget.claimTeci(slotKey, { count: 1 });
            if (!claim.admit) break;
            batchSlots.push({ ...item, slotKey });
          } else {
            if (batchSlots.length >= teciCfg.effectiveNodes) break;
            batchSlots.push({ ...item, slotKey: null });
          }
        }
        if (batchSlots.length > 0) {
          await Promise.all(batchSlots.map(async ({ node, deps, cls, slotKey }) => {
            const contract = structuredClone(node.contract);
            const existingInputs = contract.inputs || contract.requirements?.inputs || [];
            const edgeInputs = deps.map(input => ({ ...input }));
            if (contract.requirements) contract.requirements.inputs = [...existingInputs, ...edgeInputs];
            else contract.inputs = [...existingInputs, ...edgeInputs];
            if (edgeInputs.length) {
              contract.objective += `\n\nVerified dependency context:\n${edgeInputs.map(item => `- ${item.description} (${item.reference})`).join('\n')}`;
            }
            let res = null;
            try {
              res = await teciExecutor({ graphId: record.graphId, node, contract, classification: cls, dependencyContext: edgeInputs });
            } catch (cause) {
              res = { ok: false, fallback: true, reason: cause?.message || 'teci_executor_error' };
            } finally {
              if (slotKey && typeof hubBudget?.releaseTeci === 'function') hubBudget.releaseTeci(slotKey);
            }
            const verified = Boolean(res && res.ok === true && !res.fallback && !res.escalateFrontier && res.checksPassed !== false);
            if (verified) {
              node.status = 'verified';
              node.selection = { computerId: 'hosted-teci', provider: 'teci', model: res.model || 'teci-api', route: 'teci-api', agentCount: 1 };
              node.teciResult = {
                ok: true,
                kind: cls.kind,
                output: typeof res.output === 'string' ? res.output : '',
                usage: res.usage || null,
                latencyMs: res.latencyMs ?? null,
                at: now(),
              };
              node.guardEvidence = {
                teciVerified: true,
                outputIds: Array.isArray(node.guards?.outputIds) ? [...node.guards.outputIds] : [],
                checkIds: Array.isArray(node.userGuardCheckIds) ? [...node.userGuardCheckIds] : [],
                outputs: Array.isArray(res.outputs) ? res.outputs : [],
              };
            } else {
              node.teciFallback = {
                reason: res?.reason || (res?.escalateFrontier ? 'escalate_frontier' : 'teci_failed_or_abstained'),
                escalateFrontier: Boolean(res?.escalateFrontier),
                at: now(),
              };
            }
          }));
          save(record, record.revision);
        }
      }
    }
    for (const node of record.nodes) {
      if (active >= concurrentCap || active + externalRunning + externalUnknown >= (Number.isSafeInteger(snapshot?.maxChildren) ? snapshot.maxChildren : Number.MAX_SAFE_INTEGER)) break;
      if (node.status !== 'pending') continue;
      const deps = dependencyContext(record, node);
      if (deps.some(x => x === null)) {
        const blockedBy = node.dependsOn.map(id => record.nodes.find(row => row.id === id)).find(dep => ['failed', 'cancelled', 'unknown', 'held', 'paused'].includes(dep.status));
        if (blockedBy) { node.status = 'blocked'; node.blockedBy = blockedBy.id; }
        continue;
      }
      const contract = structuredClone(node.contract);
      const existingInputs = contract.inputs || contract.requirements?.inputs || [];
      const edgeInputs = deps.map(({ taint: _t, ...input }) => ({ ...input }));
      applyNodePolicyAndTaint(contract, node, deps);
      if (contract.requirements) contract.requirements.inputs = [...existingInputs, ...edgeInputs];
      else contract.inputs = [...existingInputs, ...edgeInputs];
      if (edgeInputs.length) contract.objective += `\n\nVerified dependency context:\n${edgeInputs.map(item => `- ${item.description} (${item.reference})`).join('\n')}`;
      node.status = 'submitting'; node.idempotencyKey = idForNode(record, node.id);
      save(record, record.revision);
      try {
        const receipt = await submitPart({ contract: placedContract(contract), idempotencyKey: node.idempotencyKey }, undefined, stampedOptions);
        const native = receipt?.contract;
        if (!native?.contractId) { node.status = 'unknown'; node.submitDisposition = receipt?.disposition || 'unknown'; }
        else {
          node.native = { contractId: native.contractId, revision: native.revision, status: native.status,
            execution: native.execution || null, disposition: receipt.disposition };
          node.actualWorker = native.workforceMembers?.members || null;
          node.selection = native.selection ? { computerId: native.selection.computerId, provider: native.selection.provider, model: native.selection.model, account: native.selection.account,
            productEffort: native.selection.productEffort, userEffort: native.selection.userEffort, agentCount: native.selection.agentCount } : null;
          node.status = ['failed', 'cancelled'].includes(native.status) ? 'failed' : 'submitted';
          if (native.status === 'failed' && /TREE_SLOT_LIMIT/.test(native.operation?.code || '')) node.capacity = { classification: 'terminal-registration-failure', nextAction: 'wait-for-capacity-then-resubmit-with-new-graph-idempotency-key' };
          active++;
        }
      } catch (cause) {
        if (cause?.code === 'FLEET_HUB_CAPACITY') {
          node.status = 'pending';
          node.submitError = { code: cause.code };
          save(record, record.revision);
          break;
        }
        const refusal = cause?.preEffectReceipt;
        const boundPreEffect = cause?.code === 'MEMORY_SECRET_REJECTED'
          && refusal?.schema === 'ai.toolsenabled/fleet-v5-pre-effect-refusal/v1'
          && refusal.phase === 'selection-persistence-before-preparation' && refusal.effect === 'none'
          && refusal.idempotencyKey === node.idempotencyKey && /^fc_[a-f0-9]{32}$/.test(refusal.contractId || '')
          && /^[a-f0-9]{64}$/.test(refusal.inputDigest || '');
        if (boundPreEffect) {
          node.status = 'pre-effect-refused';
          node.preEffectReceipt = { ...structuredClone(refusal), graphId: record.graphId, nodeId: node.id,
            graphInputDigest: record.inputDigest };
          node.submitError = { code: cause.code };
        } else { node.status = 'unknown'; node.submitError = { code: cause.code || 'FLEET_V6_NODE_SUBMIT_OUTCOME_UNKNOWN' }; }
      }
      save(record, record.revision);
    }
    if (record.nodes.some(node => node.status === 'failed' || node.status === 'blocked')) record.status = 'blocked';
    else if (record.nodes.every(node => node.status === 'verified') && record.finalGuards.every(guard => {
      const producer = record.nodes.find(node => node.id === guard.nodeId);
      return producer?.status === 'verified' && guard.outputIds.every(id => producer.guardEvidence?.outputIds?.includes(id))
        && guard.checkIds.every(id => producer.guardEvidence?.checkIds?.includes(id));
    })) record.status = 'verified';
    else record.status = 'in_progress';
    save(record, record.revision);
    return record;
  }
  async function submit({ graph } = {}, caller) {
    const normalized = validateGraph(graph), storageKey = key(normalized.idempotencyKey);
    if (typeof nativeContracts.enforceWholeGoalGate === 'function') {
      nativeContracts.enforceWholeGoalGate(normalized.nodes.map(n => n.contract), caller);
    }
    // The request's facts are taken once, when the lead submits the graph, and travel with every part: the parts are
    // submitted later by this scheduler, outside any lead turn. Under the three Auto choices the graph's own
    // maxConcurrent is ignored: the hub runs every part whose inputs are ready, up to the request's number.
    const effortOrigin = typeof nativeContracts.effortOriginFor === 'function' ? nativeContracts.effortOriginFor(caller)
      : typeof nativeContracts.effortFactsFor === 'function' && nativeContracts.effortFactsFor(caller) ? { stamped: nativeContracts.effortFactsFor(caller) } : null;
    const effortFacts = effortOrigin?.stamped || null;
    // Taken once, with the request's facts, from the lead that submits the graph.
    const recovery = require('./fleet-v6-owned-recovery');
    const owner = recovery.durableOwner(recovery.principal(caller, { strict: true }));
    const carriedOwner = owner ? { owner } : null;
    // A graph from a lead turn with no request behind it: what the lead wrote on its parts is not read.
    const effortLeadTurn = effortOrigin?.leadTurn === true;
    const choiceOf = contract => (typeof nativeContracts.resolveEffortChoice === 'function' ? nativeContracts.resolveEffortChoice(contract, effortFacts, { leadTurn: effortLeadTurn }) : null);
    const autoWidth = normalized.nodes.length > 0
      && normalized.nodes.every(node => widthModeOf(choiceOf(node.contract)) !== 'level');
    const stampedOptions = effortFacts ? { stamped: effortFacts, ...carriedOwner }
      : effortLeadTurn ? { leadTurn: true, ...carriedOwner } : carriedOwner;
    // The submitting lead's workspace scope, retained for the parts this scheduler submits later (null: none).
    const submitterScope = require('./fleet-workspace-scope').currentWorkspaceScope();
    const workspaceScope = submitterScope ? JSON.parse(JSON.stringify(submitterScope)) : null;
    // Guard preparation encodes commands. Check the original typed graph first
    // so credential text in a command cannot disappear behind that encoding.
    assertNoPlaintextMemorySecrets(mapRuleStorage(normalized, 'encode'));
    for (const node of normalized.nodes) assertGuardPlacement(node);
    if (normalized.nodes.some(node => usesLocalHubSnapshot(node))) {
      try { require('./fleet-v6-artifact-guard-runner').probe(workspaceRoot); }
      catch (cause) { fail('FLEET_V6_GRAPH_GUARD_ISOLATION_UNAVAILABLE', `Graph guards require proven read-only filesystem isolation before preparation: ${cause.message}`); }
    }
    let admission = null;
    if (typeof resourceSnapshot === 'function') {
      const snapshot = await resourceSnapshot({ graphId: null, graphWorkerIds: [], autoWidth });
      if (snapshot && snapshot.known === true && Number.isSafeInteger(snapshot.maxChildren)) {
        // Simultaneous demand is the smaller of the node count and maxConcurrent.
        // A higher maxConcurrent than the graph has nodes is not a second cap.
        admission = admitLaunch({ requested: autoWidth ? normalized.nodes.length : Math.min(normalized.nodes.length, normalized.maxConcurrent), snapshot, role: 'graph', placement: 'direct', code: 'FLEET_V6_GRAPH_CAPACITY' });
      }
    }
    for (const node of normalized.nodes) {
      const req = node.contract.requirements || node.contract;
      const localHubSnap = usesLocalHubSnapshot(node);
      for (const binding of node.guards.artifacts) {
        const declaredOut = Array.isArray(req.outputs) ? req.outputs.find(row => row && row.id === binding.outputId) : null;
        if (declaredOut && declaredOut.path === undefined) declaredOut.path = binding.path;
      }
      node.userGuardCheckIds = [...node.guards.checkIds];
      node.snapshotId = localHubSnap ? hash(`${identityDigest}\0${normalized.idempotencyKey}\0${node.id}`).slice(0, 32) : null;
      node.snapshotRoot = localHubSnap ? require('node:path').join(require('node:os').tmpdir(), `fleet-v6-snapshot-${node.snapshotId}`) : null;
      node.artifactChecks = {};
      if (!localHubSnap) node.postArtifactChecks = {};
      const runner = require('node:path').resolve(__dirname, 'fleet-v6-artifact-guard-runner.js');
      const guardIds = new Set(node.userGuardCheckIds);
      const wrapGuardCheck = (check, effectiveId) => {
        if (typeof check.command !== 'string' || !check.command.trim()) fail('FLEET_V6_GRAPH_GUARD_INVALID', `Node ${node.id} guard ${effectiveId} needs an executable command.`);
        if (!localHubSnap) {
          check.description = `Run graph guard ${effectiveId}. ${check.description || ''}`.trim();
          return;
        }
        const original = Buffer.from(check.command).toString('base64');
        const workspace = Buffer.from(require('node:path').resolve(workspaceRoot)).toString('base64');
        check.command = `${JSON.stringify(process.execPath)} ${JSON.stringify(runner)} ${JSON.stringify(node.snapshotRoot)} ${node.snapshotId} ${original} ${workspace}`;
        check.description = `Run graph guard ${effectiveId} against the immutable checked-output snapshot. ${check.description || ''}`.trim();
      };
      let firstGuardedTaskUnit = null;
      let lastGuardedTaskUnit = null;
      let hasCatalogCheckAtomGuard = false;
      if (node.contract.compose !== undefined && Array.isArray(node.contract.catalog)) {
        const composeOrder = new Map();
        if (Array.isArray(node.contract.compose)) {
          node.contract.compose.forEach((step, idx) => {
            if (typeof step?.use === 'string' && !composeOrder.has(step.use)) composeOrder.set(step.use, idx);
          });
        }
        const orderedUnits = [...node.contract.catalog].sort((a, b) =>
          (composeOrder.get(a?.id) ?? Number.MAX_SAFE_INTEGER) - (composeOrder.get(b?.id) ?? Number.MAX_SAFE_INTEGER));
        for (const unit of orderedUnits) {
          if (typeof unit?.id !== 'string') continue;
          if (unit?.semantics?.kind === 'check' && guardIds.has(unit.id)) {
            const pseudo = { command: unit.semantics.command, description: unit.text || '' };
            wrapGuardCheck(pseudo, unit.id);
            unit.semantics.command = pseudo.command;
            hasCatalogCheckAtomGuard = true;
            continue;
          }
          const unitChecks = unit?.semantics?.completion?.checks || unit?.checks;
          if (!Array.isArray(unitChecks)) continue;
          for (const check of unitChecks) {
            const compiledId = `${unit.id}-${check?.id}`;
            if (!guardIds.has(compiledId) && !guardIds.has(check?.id)) continue;
            if (!firstGuardedTaskUnit) firstGuardedTaskUnit = { unit, unitChecks };
            lastGuardedTaskUnit = { unit, unitChecks };
            wrapGuardCheck(check, guardIds.has(compiledId) ? compiledId : check.id);
          }
        }
      }
      let hasDirectGuardedCheck = false;
      for (const rows of new Set([node.contract.checks, node.contract.requirements?.checks].filter(Array.isArray))) {
        for (const check of rows) {
          if (!guardIds.has(check?.id)) continue;
          hasDirectGuardedCheck = true;
          wrapGuardCheck(check, check.id);
        }
      }
      const firstGuardedCatalogUnit = (hasDirectGuardedCheck || hasCatalogCheckAtomGuard) ? null : firstGuardedTaskUnit;
      const lastGuardedCatalogUnit = (hasDirectGuardedCheck || hasCatalogCheckAtomGuard) ? null : lastGuardedTaskUnit;
      const captureChecks = [];
      const postChecks = [];
      for (const [index, binding] of node.guards.artifacts.entries()) {
        const rawId = `v6_art_${hash(`${node.id}\0${binding.outputId}\0${binding.path}`).slice(0, 24)}`;
        const effectiveCheckId = firstGuardedCatalogUnit ? `${firstGuardedCatalogUnit.unit.id}-${rawId}` : rawId;
        const command = localHubSnap
          ? `${JSON.stringify(process.execPath)} ${JSON.stringify(require('node:path').resolve(__dirname, 'fleet-v6-artifact-check.js'))} ${Buffer.from(JSON.stringify({ snapshotId: node.snapshotId, bindings: node.guards.artifacts, index })).toString('base64')}`
          : buildPortableArtifactCheckCommand(binding, 'capture');
        captureChecks.push({ id: rawId, description: `Fleet snapshots ${binding.outputId} at ${binding.path} before graph guards run.`, command });
        node.artifactChecks[binding.outputId] = effectiveCheckId;
        node.guards.checkIds.push(effectiveCheckId);
        if (!localHubSnap) {
          const rawPostId = `v6_post_${hash(`${node.id}\0${binding.outputId}\0${binding.path}`).slice(0, 24)}`;
          const effectivePostId = lastGuardedCatalogUnit ? `${lastGuardedCatalogUnit.unit.id}-${rawPostId}` : rawPostId;
          postChecks.push({ id: rawPostId, description: `Fleet verifies ${binding.outputId} at ${binding.path} remained unmutated after graph guards.`, command: buildPortableArtifactCheckCommand(binding, 'post') });
          node.postArtifactChecks[binding.outputId] = effectivePostId;
          node.guards.checkIds.push(effectivePostId);
        }
      }
      if (firstGuardedCatalogUnit) {
        firstGuardedCatalogUnit.unitChecks.splice(0, 0, ...captureChecks);
        if (postChecks.length && lastGuardedCatalogUnit) lastGuardedCatalogUnit.unitChecks.push(...postChecks);
      } else {
        if (!Array.isArray(req.checks)) req.checks = [];
        req.checks.splice(0, 0, ...captureChecks);
        if (postChecks.length) req.checks.push(...postChecks);
      }
    }
    const digest = hash(stable(normalized));
    const previous = read(storageKey);
    if (previous) {
      if (previous.value.inputDigest !== digest) fail('FLEET_V6_GRAPH_IDEMPOTENCY_CONFLICT', 'Graph idempotency key is bound to different graph content.');
      const record = previous.value;
      ensureIndex(record);
      let recoveredPreEffect = false;
      for (const node of record.nodes) {
        const receipt = node.preEffectReceipt;
        if (node.status !== 'pre-effect-refused' || node.native?.contractId
            || receipt?.schema !== 'ai.toolsenabled/fleet-v5-pre-effect-refusal/v1'
            || receipt.phase !== 'selection-persistence-before-preparation' || receipt.effect !== 'none'
            || receipt.graphId !== record.graphId || receipt.nodeId !== node.id
            || receipt.graphInputDigest !== record.inputDigest || receipt.idempotencyKey !== node.idempotencyKey
            || !/^fc_[a-f0-9]{32}$/.test(receipt.contractId || '') || !/^[a-f0-9]{64}$/.test(receipt.inputDigest || '')) continue;
        node.status = 'pending'; recoveredPreEffect = true;
      }
      if (recoveredPreEffect) { record.status = 'in_progress'; save(record, record.revision); }
      if (['preparing', 'in_progress'].includes(record.status)) await schedule(record);
      return { disposition: 'replay', graph: view(record) };
    }
    const graphId = `fg_${hash(`${identityDigest}\0${normalized.idempotencyKey}`).slice(0, 32)}`;
    const graphKey = key(normalized.idempotencyKey);
    for (const node of normalized.nodes) {
      const limit = node.contract.resourceLimits?.maxAgents ?? node.contract.workforce?.maxAgents;
      if (limit !== undefined && limit > 1) fail('FLEET_V6_GRAPH_HIDDEN_WORKERS_UNBOUNDED', `Node ${node.id} requests more than one Fleet worker; graph membership counts model workers, including planning roles.`);
      if (node.contract.workforce?.topology && node.contract.workforce.topology !== 'solo') fail('FLEET_V6_GRAPH_HIDDEN_WORKERS_UNBOUNDED', `Node ${node.id} must use solo workforce topology.`);
      node.contract.resourceLimits = { ...(node.contract.resourceLimits || {}), maxAgents: 1 };
      node.contract.constraints = { ...(node.contract.constraints || {}), maxAgents: 1 };
    }
    // Preflight every node through V5 review before any node can prepare or start.
    await Promise.all(normalized.nodes.map(async node => {
      const derivedKey = idForNode({ idempotencyKey: normalized.idempotencyKey }, node.id);
      if (derivedKey.length > 200) fail('FLEET_V6_GRAPH_IDEMPOTENCY_INVALID', `Derived native idempotency key for ${node.id} exceeds the V5 limit.`);
      if (typeof nativeContracts.preflight === 'function') await nativeContracts.preflight({ contract: node.contract, idempotencyKey: derivedKey }, undefined, stampedOptions);
      await nativeContracts.review({ contract: node.contract }, caller, stampedOptions);
    }));
    const record = { schema: 'ai.toolsenabled/fleet-v6-graph/v1', graphId, identity: fullIdentity, identityDigest, graphIdempotencyKey: graphKey, storageKey, idempotencyKey: normalized.idempotencyKey,
      inputDigest: digest, runtimeDirectory, revision: 1, status: 'preparing', maxConcurrent: normalized.maxConcurrent,
      ...(effortFacts ? { effortFacts } : effortLeadTurn ? { effortLeadTurn: true } : {}), ...(autoWidth ? { autoWidth: true } : {}),
      ...(owner ? { owner } : {}),
      workspaceScope,
      ...(admission ? { admission } : {}),
      retainedNodeCount: normalized.nodes.length, actualWorkerCount: normalized.nodes.length,
      nodes: normalized.nodes.map(node => ({ ...node, status: 'pending', native: null })), finalGuards: normalized.finalGuards, createdAt: now(), updatedAt: now() };
    persist(record, 0);
    await schedule(record);
    return { disposition: 'submitted', graph: view(record) };
  }
  // Strictly observational graph metadata. This path must never reconcile,
  // schedule, release workers, capture artifacts or return full contracts.
  function snapshot({ graphId } = {}) {
    if (typeof graphId !== 'string' || !/^fg_[a-f0-9]{32}$/.test(graphId))
      fail('FLEET_V6_GRAPH_INVALID', 'A valid graph ID is required.');
    const indexKey = 'id-' + graphId;
    const index = store.getMemory({ namespace, key: indexKey });
    const storageKey = index?.value?.storageKey;
    if (typeof storageKey !== 'string' || !storageKey.startsWith(PREFIX))
      fail('FLEET_V6_GRAPH_NOT_FOUND', 'Graph is not retained in this graph service index.');
    const before = store.getMemory({ namespace, key: storageKey });
    if (before && typeof store.verifyMemoryDigest === 'function') {
      const cachedSnap = graphSnapshotCache.get(graphId);
      if (cachedSnap && cachedSnap.storageKey === storageKey
          && cachedSnap.indexRev === index.revision && cachedSnap.indexHash === index.valueHash
          && cachedSnap.headRev === before.revision && cachedSnap.headHash === before.valueHash) {
        const extGen = typeof store.externalMemoryGeneration === 'function' ? store.externalMemoryGeneration() : null;
        const curSeq = typeof store.inProcessMutationSeq === 'function' ? store.inProcessMutationSeq() : null;
        let partsOk = true;
        if (extGen !== null && curSeq !== null && cachedSnap.verifiedExtGen === extGen && typeof store.keyMutatedAfter === 'function') {
          if (cachedSnap.verifiedInProcSeq !== curSeq) {
            for (const dep of cachedSnap.deps) {
              if (store.keyMutatedAfter(dep.namespace, dep.key, cachedSnap.verifiedInProcSeq) && !store.verifyMemoryDigest(dep)) {
                partsOk = false;
                break;
              }
            }
            if (partsOk) cachedSnap.verifiedInProcSeq = curSeq;
          }
        } else {
          for (const dep of cachedSnap.deps) {
            if (!store.verifyMemoryDigest(dep)) {
              partsOk = false;
              break;
            }
          }
          if (partsOk && extGen !== null && curSeq !== null) {
            cachedSnap.verifiedExtGen = extGen;
            cachedSnap.verifiedInProcSeq = curSeq;
          }
        }
        if (partsOk) return structuredClone(cachedSnap.result);
        graphSnapshotCache.delete(graphId);
      }
    }
    const snapDeps = [];
    const stored = read(storageKey, snapDeps), record = stored?.value;
    const after = store.getMemory({ namespace, key: storageKey });
    const afterIndex = store.getMemory({ namespace, key: indexKey });
    if (!before || !stored || !after || !afterIndex || before.revision !== stored.revision
        || before.revision !== after.revision || stable(before.value) !== stable(after.value)
        || index.revision !== afterIndex.revision || storageKey !== afterIndex.value?.storageKey)
      fail('FLEET_V6_GRAPH_SNAPSHOT_CHANGED', 'Graph changed while its snapshot was read.');
    if (record.graphId !== graphId || record.identityDigest !== identityDigest || record.storageKey !== storageKey
        || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.revision !== stored.revision
        || !Array.isArray(record.nodes) || !record.nodes.length
        || !Number.isSafeInteger(record.retainedNodeCount) || record.retainedNodeCount !== record.nodes.length
        || !Array.isArray(record.finalGuards) || !record.finalGuards.length)
      fail('FLEET_V6_GRAPH_INCOMPLETE', 'Graph snapshot identity or complete membership is unavailable.');
    const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(value);
    const contractId = value => typeof value === 'string' && /^fc_[a-f0-9]{32}$/.test(value) ? value : null;
    const revision = value => Number.isSafeInteger(value) && value > 0 ? value : null;
    const state = value => typeof value === 'string' && /^[a-z][a-z_-]{0,39}$/.test(value) ? value : 'unknown';
    const ids = value => Array.isArray(value) && value.length > 0 && value.every(identifier) && new Set(value).size === value.length;
    const nodes = record.nodes.map(node => {
      if (!identifier(node?.id)) fail('FLEET_V6_GRAPH_INCOMPLETE', 'Graph node identity is invalid.');
      const evidence = node.guardEvidence, nativeId = contractId(node.native?.contractId);
      const nativeRevision = revision(node.nativeRevision ?? node.native?.revision);
      const guardEvidence = evidence && typeof evidence === 'object' ? {
        producerContractId: contractId(evidence.producerContractId),
        contractRevision: revision(evidence.contractRevision), taskRevision: revision(evidence.taskRevision),
        checkRevision: revision(evidence.checkRevision), verificationStatus: state(evidence.verificationStatus),
        verificationSource: evidence.verificationSource === 'Fleet' ? 'Fleet' : null,
        outputComplete: evidence.outputComplete === true, taskRevisionMatched: evidence.taskRevisionMatched === true,
        evidenceDigest: typeof evidence.evidenceDigest === 'string' && /^[a-f0-9]{64}$/.test(evidence.evidenceDigest) ? evidence.evidenceDigest : null,
        outputCount: ids(evidence.outputIds) ? evidence.outputIds.length : 0,
        checkCount: ids(evidence.checkIds) ? evidence.checkIds.length : 0,
      } : null;
      const guardedChecks = Array.isArray(evidence?.checks) ? new Map(evidence.checks.map(check=>[check?.id,check])) : new Map();
      const guardPassed = Boolean(node.status === 'verified' && nativeId && nativeRevision && guardEvidence
        && guardEvidence.producerContractId === nativeId && guardEvidence.contractRevision === nativeRevision
        && guardEvidence.taskRevision && guardEvidence.checkRevision === guardEvidence.taskRevision
        && guardEvidence.verificationStatus === 'passed' && guardEvidence.verificationSource === 'Fleet'
        && guardEvidence.outputComplete && guardEvidence.taskRevisionMatched && guardEvidence.evidenceDigest
        && ids(node.guards?.outputIds) && ids(node.guards?.checkIds) && ids(evidence.outputIds) && ids(evidence.checkIds)
        && node.guards.outputIds.every(id=>evidence.outputIds.includes(id))
        && node.guards.checkIds.every(id=>evidence.checkIds.includes(id) && guardedChecks.get(id)?.status === 'passed'
          && guardedChecks.get(id)?.exitCode === 0 && guardedChecks.get(id)?.timedOut !== true)
        && evidence.evidenceDigest === hash(stable(evidence.checks)));
      const members = Array.isArray(node.actualWorker) ? node.actualWorker : node.actualWorker ? [node.actualWorker] : [];
      const workers = members.map(worker => {
        if (!identifier(worker?.nodeId)) fail('FLEET_V6_GRAPH_INCOMPLETE', 'Graph worker identity is invalid.');
        return {nodeId:worker.nodeId,state:state(worker.state),turn:state(worker.turn)};
      });
      return { id:node.id,status:state(node.status),contractId:nativeId,nativeRevision,guardEvidence,guardPassed,workers,
        releaseStatus:['released','pending','unknown'].includes(node.release?.status) ? node.release.status : null };
    });
    if (new Set(nodes.map(node=>node.id)).size !== nodes.length)
      fail('FLEET_V6_GRAPH_INCOMPLETE', 'Graph node membership is ambiguous.');
    const byId = new Map(record.nodes.map(node=>[node.id,node]));
    const finalGuardPassed = record.status === 'verified' && nodes.every(node=>node.guardPassed)
      && record.finalGuards.every(guard => {
        const node=byId.get(guard?.nodeId);
        return node && ids(guard.outputIds) && ids(guard.checkIds)
          && guard.outputIds.every(id=>node.guardEvidence?.outputIds?.includes(id))
          && guard.checkIds.every(id=>node.guardEvidence?.checkIds?.includes(id));
      });
    const snapResult = {graph:{graphId,revision:record.revision,status:state(record.status),complete:true,
      retainedNodeCount:record.retainedNodeCount,nodes,finalGuardPassed}};
    if (graphSnapshotCache.size >= 1024) graphSnapshotCache.delete(graphSnapshotCache.keys().next().value);
    graphSnapshotCache.set(graphId, {
      storageKey,
      indexRev: index.revision,
      indexHash: index.valueHash,
      headRev: before.revision,
      headHash: before.valueHash,
      verifiedExtGen: typeof store.externalMemoryGeneration === 'function' ? store.externalMemoryGeneration() : null,
      verifiedInProcSeq: typeof store.inProcessMutationSeq === 'function' ? store.inProcessMutationSeq() : null,
      deps: snapDeps,
      result: structuredClone(snapResult),
    });
    return snapResult;
  }
  async function inspect({ graphId } = {}) {
    const index = store.getMemory({ namespace, key: `id-${graphId}` });
    if (!index) fail('FLEET_V6_GRAPH_NOT_FOUND', `Graph ${graphId} is not retained in this graph service index.`);
    const stored = read(index.value.storageKey);
    let record = stored?.value;
    if (!record) fail('FLEET_V6_GRAPH_INCOMPLETE', `Graph ${graphId} has an index but its initial head was not published; inspect or replay the retained submission.`);
    await schedule(record); return { graph: view(record) };
  }
  async function cancel({ graphId, expectedRevision } = {}) {
    const index = store.getMemory({ namespace, key: `id-${graphId}` });
    if (!index) fail('FLEET_V6_GRAPH_NOT_FOUND', `Graph ${graphId} is not retained in this graph service index.`);
    const stored = read(index.value.storageKey);
    const record = stored?.value;
    if (!record) fail('FLEET_V6_GRAPH_INCOMPLETE', `Graph ${graphId} has an index but its initial head was not published; inspect or replay the retained submission.`);
    if (record.revision !== expectedRevision) fail('FLEET_V6_GRAPH_STALE_REVISION', 'Graph changed before cancellation.');
    record.status = 'cancelling';
    for (const node of record.nodes) {
      if (['pending', 'blocked'].includes(node.status)) node.status = 'cancelled';
      else if (!['verified', 'failed', 'cancelled'].includes(node.status)) node.status = node.native?.contractId ? 'cancellation-requested' : 'unknown';
    }
    save(record, record.revision); // cancellation intent is durable before native calls
    for (const node of record.nodes) {
      if (node.status !== 'cancellation-requested') continue;
      try {
        const native = await nativeContracts.inspect({ contractId: node.native.contractId });
        if (native?.execution?.jobId && !['completed', 'cancelled', 'closed', 'failed', 'held'].includes(native.status)) {
          const receipt = await nativeContracts.cancel({ contractId: node.native.contractId, expectedRevision: native.revision,
            ...(Number.isSafeInteger(native.execution.controlRevision) ? { expectedControlRevision: native.execution.controlRevision } : {}), reason: 'Parent V6 graph cancelled.' });
          node.status = receipt?.disposition === 'cancelled' ? 'cancelled' : 'unknown';
          node.cancellation = { disposition: receipt?.disposition || 'unknown', nativeStatus: receipt?.contract?.status || null };
        } else if (['completed', 'cancelled', 'closed', 'failed', 'held'].includes(native?.status)) {
          const projection = checkedProjection(native, node);
          node.status = projection.passed ? 'verified' : projection.failed ? 'failed' : projection.status === 'cancelled' ? 'cancelled' : 'unknown';
          if (projection.evidence) node.guardEvidence = projection.evidence;
        } else node.status = 'unknown';
      } catch (cause) { node.cancelError = { code: cause.code || 'FLEET_V6_CANCEL_UNKNOWN' }; node.status = 'unknown'; }
      save(record, record.revision);
    }
    const unresolved = record.nodes.some(node => ['unknown', 'cancellation-requested'].includes(node.status));
    record.status = unresolved ? 'cancellation-unknown' : 'cancelled'; save(record, record.revision);
    return { disposition: unresolved ? 'unknown' : 'cancelled', graph: view(record) };
  }
  return Object.freeze({ submit, inspect, snapshot, cancel, validate: validateGraph });
}
module.exports = Object.freeze({ createFleetV6Graphs, validateGraph, normalizeTaint, mergeTaintMetadata, NAMESPACE });
