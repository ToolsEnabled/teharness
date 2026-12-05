'use strict';

// Transport presentation only. The native hub still receives canonical tool
// names and performs every authorization, dispatch and audit operation.
//
// Two independent presentations may be enabled for one attachment:
//   underscore   wire names with '_' for clients that do not discover dotted names;
//   resultView   'lead': a bounded view of the few contract and work results
//                whose complete form is far larger than a model client keeps.
// Neither changes what the hub receives, decides, records or returns to any
// other connection. The complete result stays one argument away (view "full").

// Results a lead reads on every delegation. Their complete form carries the
// lead's own authored contract, the full review it already ran and every
// compared model candidate, or (for a work read naming contracts) every
// retained report of the whole tree.
const VIEW_TOOLS = new Set([
  'fleet.contract.submit', 'fleet.contract.inspect', 'fleet.contract.amend',
  'fleet.contract.answer', 'fleet.contract.cancel', 'fleet.contract.assess',
  'fleet.contract.resume', 'fleet.contract.review', 'fleet.contract.library',
  'fleet.work'
]);
const SECTION = /^[A-Za-z0-9_]{1,64}(?:\.[A-Za-z0-9_]{1,64}){0,3}$/;
const VIEW_NOTE = ' On this connection the result is a bounded lead view by default (_view.omitted lists omitted parts). Pass view "full" for the full result. A sections list adds those dotted paths.';
const VIEW_PROPERTIES = Object.freeze({
  view: Object.freeze({ type: 'string', enum: ['lead', 'full'],
    description: 'lead (default, bounded; _view.omitted) or full.' }),
  sections: Object.freeze({ type: 'array', minItems: 1, maxItems: 16, uniqueItems: true,
    items: { type: 'string', pattern: '^[A-Za-z0-9_]{1,64}(\\.[A-Za-z0-9_]{1,64}){0,3}$' },
    description: 'Dotted top-level paths added beside the lead view.' })
});
const VIEW_ARGUMENT_REFUSAL = 'view must be "lead" or "full"; sections must be 1 to 16 distinct dotted paths.';
const PENDING_MAX = 4096;
// Correlation keys are JSON.stringify(id). One id, and the sum of every key still
// waiting on this attachment, each have a byte budget. A request that would exceed
// either budget is refused before it is forwarded. Admitted entries are never evicted.
const PENDING_ID_MAX_BYTES = 4096;
const PENDING_KEY_MAX_BYTES = 512 * 1024;
// runAttach buffers one client line at a time. This is that buffer's ceiling.
const PENDING_FRAME_MAX_BYTES = 8 * 1024 * 1024;
const PENDING_BUDGET_CODE = -32000;
const PENDING_COUNT_REFUSAL = 'This attachment cannot retain another unanswered MCP request. The request was not sent.';
const PENDING_ID_REFUSAL = 'The MCP request id exceeds this attachment\'s accepted length. The request was not sent.';
const PENDING_BYTES_REFUSAL = 'This attachment\'s unanswered-request budget is full. The request was not sent.';
const PENDING_FRAME_REFUSAL = 'The MCP request line exceeds this attachment\'s accepted byte budget. The request was not sent.';

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameJson = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };
// What a pending call keeps until its answer: only what projectWork reads, never the request's other arguments.
const SHORT = value => typeof value === 'string' && value.length <= 512 ? value : undefined;
const viewArguments = args => ({ action: SHORT(args.action), nodeId: SHORT(args.nodeId), id: SHORT(args.id),
  contractIds: Array.isArray(args.contractIds) && args.contractIds.length ? [true] : [],
  filtered: Boolean(SHORT(args.search) || SHORT(args.label) || SHORT(args.computerId)) });
const LIBRARY_UNFILTERED_BUNDLE_THRESHOLD = 50;
const LIBRARY_UNFILTERED_MAX_REUSED_CATALOG = 40;
const isRecord = value => plain(value) && typeof value.contractId === 'string';
function describe(path, value, entries) {
  const count = entries !== undefined ? entries : Array.isArray(value) ? value.length : plain(value) ? Object.keys(value).length : undefined;
  return { path, bytes: Buffer.byteLength(JSON.stringify(value) ?? ''), ...(count === undefined ? {} : { entries: count }) };
}
function viewNote(omitted) {
  return { name: 'lead', omitted,
    more: 'Repeat this call with view "full" for the complete result, or with sections naming the paths you need.' };
}

// One retained contract record: drop the authored contract body, the retained
// review and the compared-candidate evidence. Key order is kept, so a reader
// that expects the native leading keys still finds them.
function pruneRecord(record, base, omitted) {
  const at = name => (base ? `${base}.` : '') + name;
  const entries = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === 'review' || (key === 'contract' && !isRecord(value))
        || key === 'checkIdentityHistory' || key === 'operationalObservation' || key === 'effortHistory') {
      omitted.push(describe(at(key), value));
      continue;
    }
    if (key === 'selectionReceipt' && plain(value)) {
      const kept = [];
      for (const [name, part] of Object.entries(value)) {
        if (name === 'comparedCandidateEvidence' || name === 'eligibleCandidateIds') omitted.push(describe(`${at(key)}.${name}`, part));
        else kept.push([name, part]);
      }
      entries.push([key, Object.fromEntries(kept)]);
      continue;
    }
    if (key === 'determinacy' && plain(value) && Array.isArray(value.runs) && value.runs.length) {
      const kept = [];
      for (const [name, part] of Object.entries(value)) {
        if (name === 'runs') omitted.push(describe(`${at(key)}.runs`, part));
        else kept.push([name, part]);
      }
      entries.push([key, Object.fromEntries(kept)]);
      continue;
    }
    entries.push([key, value]);
  }
  return entries;
}

// Draft review: keep openPoints, structure, wording, trustOnly, space, tasks,
// snippets, library and fixes intact; omit bulky unit/trace/automaton arrays.
function projectReview(value) {
  if (Object.hasOwn(value, '_view')) return value;
  const omitted = [];
  const entries = [];
  for (const [key, part] of Object.entries(value)) {
    if (key === 'units' || key === 'coverage' || key === 'composition' || key === 'varianceRows' || key === 'gkat') {
      omitted.push(describe(key, part));
      continue;
    }
    if (key === 'completion' && plain(part) && Array.isArray(part.effectiveChecks) && part.effectiveChecks.length) {
      const kept = [];
      for (const [name, sub] of Object.entries(part)) {
        if (name === 'effectiveChecks') omitted.push(describe('completion.effectiveChecks', sub));
        else kept.push([name, sub]);
      }
      entries.push([key, Object.fromEntries(kept)]);
      continue;
    }
    if (key === 'determinacy' && plain(part) && Array.isArray(part.runs) && part.runs.length) {
      const kept = [];
      for (const [name, sub] of Object.entries(part)) {
        if (name === 'runs') omitted.push(describe('determinacy.runs', sub));
        else kept.push([name, sub]);
      }
      entries.push([key, Object.fromEntries(kept)]);
      continue;
    }
    entries.push([key, part]);
  }
  if (!omitted.length) return value;
  entries.push(['_view', viewNote(omitted)]);
  return Object.fromEntries(entries);
}

// Snippet library: keep built-in snippets and top reused retained snippets (or all
// bundles when filtered or small), omit embedded semantics/parameterSchema bodies and
// duplicated per-computer arrays (request search/label, sections:["bundles","computers"], or view:"full").
function selectLibraryBundles(rawBundles, filtered) {
  if (filtered || rawBundles.length <= LIBRARY_UNFILTERED_BUNDLE_THRESHOLD) {
    return { kept: rawBundles, dropped: [] };
  }
  const builtins = rawBundles.filter(b => plain(b) && b.source === 'builtin');
  const reusedCatalog = rawBundles
    .filter(b => plain(b) && b.source !== 'builtin' && Number(b.jobs) > 1)
    .sort((a, b) => (Number(b.jobs) - Number(a.jobs)) || String(a.id || '').localeCompare(String(b.id || '')))
    .slice(0, LIBRARY_UNFILTERED_MAX_REUSED_CATALOG);
  const kept = [...builtins, ...reusedCatalog];
  const keptSet = new Set(kept);
  const dropped = rawBundles.filter(b => !keptSet.has(b));
  return { kept, dropped };
}

function projectLibrary(value, args) {
  if (Object.hasOwn(value, '_view')) return value;
  const omitted = [];
  const hasComputers = Array.isArray(value.computers) && value.computers.length > 0;
  if (hasComputers) omitted.push(describe('computers', value.computers));

  let projectedBundles = value.bundles;
  if (Array.isArray(value.bundles) && value.bundles.length) {
    const { kept, dropped: droppedBundles } = selectLibraryBundles(value.bundles, Boolean(args?.filtered));
    const droppedFields = [];
    projectedBundles = kept.map(bundle => {
      if (!plain(bundle)) return bundle;
      const keptEntries = [];
      for (const [key, part] of Object.entries(bundle)) {
        if (key === 'semantics' || key === 'parameterSchema' || key === 'parameters') droppedFields.push([key, part]);
        else keptEntries.push([key, part]);
      }
      return Object.fromEntries(keptEntries);
    });
    if (droppedBundles.length) {
      const fieldBytes = droppedFields.length ? Buffer.byteLength(JSON.stringify(droppedFields.map(([, part]) => part))) : 0;
      const bundleBytes = Buffer.byteLength(JSON.stringify(droppedBundles));
      omitted.push({ path: 'bundles', bytes: bundleBytes + fieldBytes, entries: droppedBundles.length });
    } else if (droppedFields.length) {
      omitted.push(describe('bundles', droppedFields.map(([, part]) => part), value.bundles.length));
    }
  }
  if (!omitted.length) return value;
  const entries = [];
  for (const [key, part] of Object.entries(value)) {
    if (key === 'computers' && hasComputers) continue;
    entries.push([key, key === 'bundles' ? projectedBundles : part]);
  }
  entries.push(['_view', viewNote(omitted)]);
  return Object.fromEntries(entries);
}

function summarizeBatchContract(record) {
  const out = {
    contractId: record.contractId,
    ...(typeof record.idempotencyKey === 'string' ? { idempotencyKey: record.idempotencyKey } : {}),
    ...(Number.isSafeInteger(record.revision) ? { revision: record.revision } : {}),
    ...(typeof record.status === 'string' ? { status: record.status } : {}),
    ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {}),
  };
  if (plain(record.operation)) {
    out.operation = Object.fromEntries(['kind', 'status', 'code', 'retry'].filter(k => record.operation[k] != null).map(k => [k, record.operation[k]]));
  }
  if (plain(record.execution)) {
    out.execution = Object.fromEntries(['jobId', 'nodeId', 'taskRevision', 'status'].filter(k => record.execution[k] !== undefined).map(k => [k, record.execution[k]]));
  }
  if (plain(record.placement) && record.placement.computerId) {
    out.placement = { computerId: record.placement.computerId, ...(record.placement.code ? { code: record.placement.code } : {}) };
  }
  if (plain(record.cleanup)) {
    out.cleanup = Object.fromEntries(['status', 'workerState', 'turn'].filter(k => record.cleanup[k] !== undefined).map(k => [k, record.cleanup[k]]));
  }
  if (plain(record.reportedOutcome)) {
    out.reportedOutcome = {
      status: record.reportedOutcome.status ?? null,
      ...(Array.isArray(record.reportedOutcome.items) ? {
        items: record.reportedOutcome.items.map(it => plain(it) ? {
          n: it.n,
          ...(it.taskRevision !== undefined ? { taskRevision: it.taskRevision } : {}),
          status: it.status ?? null,
          ...(it.assessment != null ? { assessment: it.assessment } : {}),
          ...(it.verification?.status ? { verificationStatus: it.verification.status } : {}),
        } : it),
      } : {}),
    };
  }
  if (plain(record.checkedOutcome)) out.checkedOutcome = { status: record.checkedOutcome.status ?? null };
  if (Array.isArray(record.asks) && record.asks.length) {
    out.asks = record.asks.map(a => plain(a) ? { id: a.id, status: a.status } : a);
  }
  if (Array.isArray(record.blockingAsks) && record.blockingAsks.length) out.blockingAsks = record.blockingAsks;
  if (record.inspectError) out.inspectError = record.inspectError;
  return out;
}

function projectContract(value) {
  if (Object.hasOwn(value, '_view')) return value;
  const omitted = [];
  let entries;
  if (isRecord(value)) entries = pruneRecord(value, '', omitted);
  else {
    entries = [];
    for (const [key, part] of Object.entries(value)) {
      if (key === 'contract' && isRecord(part)) entries.push([key, Object.fromEntries(pruneRecord(part, 'contract', omitted))]);
      else if (key === 'contracts' && Array.isArray(part)) {
        let rawBytes = 0, keptBytes = 0;
        const projected = part.map(item => {
          if (!isRecord(item) || item.ok === false || item.error || item.status === 'refused' || nativeRefusal(item)) return item;
          rawBytes += Buffer.byteLength(JSON.stringify(item));
          const compact = summarizeBatchContract(item);
          keptBytes += Buffer.byteLength(JSON.stringify(compact));
          return compact;
        });
        if (rawBytes > keptBytes) omitted.push({ path: 'contracts', bytes: rawBytes - keptBytes, entries: part.length });
        entries.push([key, projected]);
      }
      else if (key === 'review' && plain(part)) omitted.push(describe('review', part));
      else entries.push([key, part]);
    }
  }
  if (!omitted.length) return value;
  entries.push(['_view', viewNote(omitted)]);
  return Object.fromEntries(entries);
}

function nodeIdsOf(value, depth = 0, out = new Set()) {
  if (depth > 3 || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) { for (const item of value) nodeIdsOf(item, depth + 1, out); return out; }
  for (const [key, part] of Object.entries(value)) {
    if (key === 'nodeId' && typeof part === 'string') out.add(part);
    else nodeIdsOf(part, depth + 1, out);
  }
  return out;
}

// A work read that names contracts answers about those contracts. The native
// result also carries every retained report and worker status of the tree;
// keep only the entries the call itself named or its contracts run on.
function projectWork(value, args) {
  if (!plain(args) || args.action !== 'read' || !Array.isArray(args.contractIds) || !args.contractIds.length) return value;
  if (Object.hasOwn(value, '_view')) return value;
  const nodes = nodeIdsOf(value.contracts);
  if (typeof args.nodeId === 'string') nodes.add(args.nodeId);
  const keepers = { workReports: id => typeof args.id === 'string' && id === args.id, tasks: id => nodes.has(id) };
  const omitted = [];
  const entries = [];
  for (const [key, part] of Object.entries(value)) {
    if (!Object.hasOwn(keepers, key) || !plain(part)) { entries.push([key, part]); continue; }
    const kept = [], dropped = [];
    for (const row of Object.entries(part)) (keepers[key](row[0]) ? kept : dropped).push(row);
    if (dropped.length) omitted.push(describe(key, Object.fromEntries(dropped), dropped.length));
    entries.push([key, Object.fromEntries(kept)]);
  }
  if (!omitted.length) return value;
  entries.push(['_view', viewNote(omitted)]);
  return Object.fromEntries(entries);
}

// Named parts are added to the lead view, never instead of it: downstream readers of a lead's tool results (the
// submission observer and continuation receipts) read the parts the
// lead view keeps, so a sections call must leave every one of them in place.
function sectionsOf(value, sections, lead, name = 'lead') {
  const found = [], missing = [];
  for (const path of sections) {
    let at = value, present = true;
    for (const part of path.split('.')) {
      if (plain(at) && Object.hasOwn(at, part)) at = at[part];
      else if (Array.isArray(at) && /^(?:0|[1-9]\d*)$/.test(part) && Number(part) < at.length) at = at[Number(part)];
      else { present = false; break; }
    }
    if (present) found.push([path, at]); else missing.push(path);
  }
  const requested = Object.fromEntries(found);
  // A native result may already use sections or _view. Those values stay as Fleet
  // wrote them. Presentation that would have overwritten either key is attached
  // under _leadPresentation, which is not a native field. Parts the lead view
  // leaves out stay listed on the note's omitted array.
  const nativeSections = plain(value) && Object.hasOwn(value, 'sections');
  const nativeView = plain(value) && Object.hasOwn(value, '_view');
  const carried = !nativeView && plain(lead._view) ? lead._view : { name, omitted: [] };
  const note = { ...carried, sections: { requested: [...sections], missing } };
  if (!nativeSections && !nativeView) {
    const base = Object.fromEntries(Object.entries(lead).filter(([key]) => key !== 'sections' && key !== '_view'));
    return { ...base, sections: requested, _view: note };
  }
  const out = { ...lead };
  const presentation = {};
  if (nativeSections) presentation.sections = requested;
  else out.sections = requested;
  if (nativeView) presentation._view = note;
  else out._view = note;
  out._leadPresentation = presentation;
  return out;
}

// Native producers (fleet-v5-contracts submit) return a refusal as
// disposition "refused" with contract.operation.status "refused" and no
// top-level status. Inspect of that record has operation.status "refused"
// on the record itself (status "failed" after a preparation refusal, or
// status "refused" when admission is not retryable). present() already
// passes through top-level status and isError; this catches the rest
// before any projection.
const operationRefused = value => plain(value) && value.status === 'refused';
function nativeRefusal(source) {
  if (source.disposition === 'refused') return true;
  if (operationRefused(source.operation)) return true;
  if (plain(source.contract) && operationRefused(source.contract.operation)) return true;
  return false;
}

// Refusals, errors, non-JSON text and anything that is not one JSON object are
// passed through untouched: a lead must see a refusal exactly as Fleet wrote it.
function present(result, entry) {
  if (result.isError === true) return result;
  if (entry.view === 'full' && !entry.sections) return result;
  const structured = Object.hasOwn(result, 'structuredContent') && plain(result.structuredContent);
  const texts = Array.isArray(result.content) ? result.content.filter(item => item?.type === 'text') : [];
  let fromText;
  if (texts.length === 1 && typeof texts[0].text === 'string') {
    try { fromText = JSON.parse(texts[0].text); } catch { fromText = undefined; }
  }
  // A structured result is reshaped only when it has no text or exactly one text item that is the same JSON object.
  // Text that says something else (a refusal, plain words) means the result is not one JSON object: untouched.
  if (structured && texts.length && !(texts.length === 1 && plain(fromText) && sameJson(fromText, result.structuredContent))) return result;
  const source = structured ? result.structuredContent : fromText;
  if (!plain(source)) return result;
  if (source.error || source.ok === false || source.accepted === false || ['refused', 'unsupported', 'skipped'].includes(source.status)) return result;
  if (nativeRefusal(source)) return result;
  const lead = entry.view === 'full' ? source
    : entry.tool === 'fleet.work' ? projectWork(source, entry.args)
    : entry.tool === 'fleet.contract.review' ? projectReview(source)
    : entry.tool === 'fleet.contract.library' ? projectLibrary(source, entry.args)
    : projectContract(source);
  const projected = entry.sections ? sectionsOf(source, entry.sections, lead, entry.view) : lead;
  if (projected === source) return result;
  const out = { ...result };
  if (structured) out.structuredContent = projected;
  if (plain(fromText)) out.content = result.content.map(item => item === texts[0] ? { ...item, text: JSON.stringify(projected) } : item);
  return out;
}

function advertise(tool) {
  const schema = plain(tool.inputSchema) ? tool.inputSchema : { type: 'object' };
  const properties = plain(schema.properties) ? schema.properties : {};
  return { ...tool, ...(typeof tool.description === 'string' ? { description: tool.description + VIEW_NOTE } : {}),
    inputSchema: { ...schema, properties: { ...properties, ...VIEW_PROPERTIES } } };
}
const hasNativeViewArguments = tool => plain(tool?.inputSchema?.properties)
  && (Object.hasOwn(tool.inputSchema.properties, 'view') || Object.hasOwn(tool.inputSchema.properties, 'sections'));

function createWireTransport({ writeClient, writeHub, underscore = false, resultView = null }) {
  if (resultView !== null && resultView !== 'lead') throw new Error('Unknown result view.');
  const pendingLists = new Map();
  const pendingViews = new Map();
  const keyBytes = key => Buffer.byteLength(key);
  function retainedKeyBytes() {
    let total = 0;
    for (const key of pendingLists.keys()) total += keyBytes(key);
    for (const key of pendingViews.keys()) total += keyBytes(key);
    return total;
  }
  // Store a correlation only when this id fits the length budget and the
  // attachment still has a free count and byte slot. A duplicate id replaces
  // its own entry (same key, no new bytes). Overflow refuses this request
  // and leaves every admitted correlation in place.
  function retain(map, id, stored) {
    const key = JSON.stringify(id);
    const bytes = keyBytes(key);
    if (bytes > PENDING_ID_MAX_BYTES) {
      writeClient(encode({ jsonrpc: '2.0', id, error: { code: PENDING_BUDGET_CODE, message: PENDING_ID_REFUSAL } }));
      return false;
    }
    if (map.has(key)) { map.set(key, stored); return true; }
    if (map.size >= PENDING_MAX) {
      writeClient(encode({ jsonrpc: '2.0', id, error: { code: PENDING_BUDGET_CODE, message: PENDING_COUNT_REFUSAL } }));
      return false;
    }
    if (retainedKeyBytes() + bytes > PENDING_KEY_MAX_BYTES) {
      writeClient(encode({ jsonrpc: '2.0', id, error: { code: PENDING_BUDGET_CODE, message: PENDING_BYTES_REFUSAL } }));
      return false;
    }
    map.set(key, stored);
    return true;
  }
  // Tools whose native schema already defines view or sections keep that
  // meaning: this presentation neither advertises nor removes them.
  const nativeViewArguments = new Set();
  let aliases = new Map();
  let hasListed = false;
  let refreshId = null;
  let refreshSeq = 0;
  const refreshQueue = [];
  let refreshBytes = 0;
  const REFRESH_QUEUE_MAX = 32;
  const REFRESH_BYTES_MAX = 512 * 1024;
  const encode = value => `${JSON.stringify(value)}\n`;
  function dispatchToolsCall(value) {
    let name = value.params?.name;
    if (underscore) {
      if (!aliases.has(name)) {
        if (value.id !== undefined) writeClient(encode({ jsonrpc: '2.0', id: value.id,
          error: { code: -32602, message: 'This MCP tool name is not advertised for this session.' } }));
        return;
      }
      name = aliases.get(name);
      value = { ...value, params: { ...value.params, name } };
    }
    const rawArgs = value.params?.arguments;
    if (resultView && VIEW_TOOLS.has(name) && !nativeViewArguments.has(name) && (rawArgs === undefined || plain(rawArgs))) {
      const args = rawArgs || {};
      const view = Object.hasOwn(args, 'view') ? args.view : resultView;
      const named = Object.hasOwn(args, 'sections');
      const sections = named ? args.sections : null;
      const valid = (view === 'lead' || view === 'full') && (!named || (Array.isArray(sections)
        && sections.length >= 1 && sections.length <= 16 && new Set(sections).size === sections.length
        && sections.every(path => typeof path === 'string' && SECTION.test(path))));
      if (!valid) {
        if (value.id !== undefined) writeClient(encode({ jsonrpc: '2.0', id: value.id,
          error: { code: -32602, message: VIEW_ARGUMENT_REFUSAL } }));
        return;
      }
      const native = rawArgs === undefined ? undefined : Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'view' && key !== 'sections'));
      if (native !== undefined) value = { ...value, params: { ...value.params, arguments: native } };
      if (value.id !== undefined) {
        if (!retain(pendingViews, value.id, { tool: name, view, sections, args: viewArguments(native || {}) })) return;
      }
    }
    writeHub(encode(value));
  }
  function applyToolsList(rawTools, continued) {
    let listed = rawTools;
    if (resultView) {
      if (!continued) nativeViewArguments.clear();
      listed = listed.map(tool => {
        if (!VIEW_TOOLS.has(tool?.name)) return tool;
        if (hasNativeViewArguments(tool)) { nativeViewArguments.add(tool.name); return tool; }
        return advertise(tool);
      });
    }
    if (underscore) {
      const next = continued ? new Map(aliases) : new Map();
      const tools = [];
      for (const tool of listed) {
        const canonical = tool.name;
        if (typeof canonical !== 'string') throw new Error('Invalid MCP tool name.');
        const wire = canonical.replace(/\./g, '_');
        if (next.has(wire) && next.get(wire) !== canonical) {
          aliases = new Map();
          hasListed = true;
          return { collision: true, tools: null };
        }
        next.set(wire, canonical);
        tools.push({ ...tool, name: wire });
      }
      aliases = next;
      listed = tools;
    }
    hasListed = true;
    return { collision: false, tools: listed };
  }
  function fromClient(line) {
    let value;
    try { value = JSON.parse(line); } catch { writeHub(`${line}\n`); return; }
    if (value?.method === 'tools/list' && value.id !== undefined) {
      if (!retain(pendingLists, value.id, Boolean(value.params?.cursor))) return;
    }
    if (value?.method === 'tools/call') {
      if (underscore && !hasListed && !aliases.has(value.params?.name)) {
        const bytes = Buffer.byteLength(line);
        if (refreshQueue.length >= REFRESH_QUEUE_MAX || refreshBytes + bytes > REFRESH_BYTES_MAX) {
          if (value.id !== undefined) writeClient(encode({ jsonrpc: '2.0', id: value.id,
            error: { code: PENDING_BUDGET_CODE, message: PENDING_COUNT_REFUSAL } }));
          return;
        }
        refreshQueue.push(value);
        refreshBytes += bytes;
        if (refreshId === null) {
          refreshId = '__fleet_wire_alias_refresh_' + (++refreshSeq);
          writeHub(encode({ jsonrpc: '2.0', id: refreshId, method: 'tools/list', params: {} }));
        }
        return;
      }
      dispatchToolsCall(value);
      return;
    }
    writeHub(encode(value));
  }
  function fromHub(line) {
    let value;
    try { value = JSON.parse(line); } catch { writeClient(`${line}\n`); return; }
    if (refreshId !== null && value?.id === refreshId) {
      refreshId = null;
      const queued = refreshQueue.splice(0);
      refreshBytes = 0;
      if (Array.isArray(value.result?.tools)) {
        const applied = applyToolsList(value.result.tools, false);
        if (applied.collision) {
          for (const item of queued) {
            if (item.id !== undefined) writeClient(encode({ jsonrpc: '2.0', id: item.id,
              error: { code: -32603, message: 'MCP wire alias collision; refusing to guess.' } }));
          }
          return;
        }
        for (const item of queued) dispatchToolsCall(item);
        return;
      }
      const errObj = plain(value?.error) ? value.error : { code: -32603, message: 'Unable to refresh MCP tool surface.' };
      for (const item of queued) {
        if (item.id !== undefined) writeClient(encode({ jsonrpc: '2.0', id: item.id, error: errObj }));
      }
      return;
    }
    const key = JSON.stringify(value?.id);
    if (pendingLists.has(key)) {
      const continued = pendingLists.get(key); pendingLists.delete(key);
      if (Array.isArray(value.result?.tools)) {
        const applied = applyToolsList(value.result.tools, continued);
        if (applied.collision) {
          writeClient(encode({ jsonrpc: '2.0', id: value.id,
            error: { code: -32603, message: 'MCP wire alias collision; refusing to guess.' } }));
          return;
        }
        value = { ...value, result: { ...value.result, tools: applied.tools } };
      }
    } else if (pendingViews.has(key)) {
      const entry = pendingViews.get(key); pendingViews.delete(key);
      if (plain(value.result)) {
        const result = present(value.result, entry);
        if (result !== value.result) value = { ...value, result };
      }
    }
    writeClient(encode(value));
  }
  return Object.freeze({ fromClient, fromHub });
}

function createUnderscoreWireTransport({ writeClient, writeHub }) {
  return createWireTransport({ writeClient, writeHub, underscore: true });
}

// One client line at a time, with a hard ceiling. A line past the ceiling is
// discarded until its newline and reported once; it is not kept and not parsed.
// A trailing CR before LF is removed so a CRLF frame matches readline.
function createBoundedLineInput(input, onLine, onOverflow, maxBytes = PENDING_FRAME_MAX_BYTES) {
  const chunks = [];
  let size = 0;
  let overflow = false;
  function drop() { chunks.length = 0; size = 0; }
  function onData(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    let start = 0;
    for (let i = 0; i <= buf.length; i++) {
      if (i < buf.length && buf[i] !== 0x0a) continue;
      if (i === buf.length) {
        const rest = buf.subarray(start);
        if (!rest.length || overflow) return;
        if (size + rest.length > maxBytes) { overflow = true; drop(); return; }
        chunks.push(Buffer.from(rest));
        size += rest.length;
        return;
      }
      if (overflow) { overflow = false; drop(); start = i + 1; onOverflow(); continue; }
      const piece = buf.subarray(start, i);
      if (size + piece.length > maxBytes) { drop(); start = i + 1; onOverflow(); continue; }
      if (piece.length) chunks.push(Buffer.from(piece));
      let line = Buffer.concat(chunks).toString('utf8');
      drop();
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
      start = i + 1;
    }
  }
  input.on('data', onData);
  if (typeof input.resume === 'function') input.resume();
  return { close() { input.removeListener('data', onData); } };
}

module.exports = {
  PENDING_MAX, PENDING_ID_MAX_BYTES, PENDING_KEY_MAX_BYTES, PENDING_FRAME_MAX_BYTES, PENDING_BUDGET_CODE,
  PENDING_COUNT_REFUSAL, PENDING_ID_REFUSAL, PENDING_BYTES_REFUSAL, PENDING_FRAME_REFUSAL,
  LIBRARY_UNFILTERED_BUNDLE_THRESHOLD, LIBRARY_UNFILTERED_MAX_REUSED_CATALOG, selectLibraryBundles,
  createBoundedLineInput, createUnderscoreWireTransport, createWireTransport, VIEW_TOOLS
};
