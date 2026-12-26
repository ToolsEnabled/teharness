// The GPUs that run a model right now and that a lead can be attached to: this computer, Colab, rented computers, and
// model servers that were started without TEHarness. Every one is asked what it serves (model-server.mjs), and what it
// says is what every window shows. No entry and no setting names a running model.
import { UNKNOWN_MODEL, serverAddress, slotsText } from './model-server.mjs';
import { MODEL_FAMILIES, formatGpuJobStatus, knownModelFamily, normalizeLeadModelInstance, rentalPlace } from './model-instances.mjs';

/** A lead on any of these GPUs has this provider. It needs no entry that a person would have to keep up to date. */
export const GPU_PROVIDER = Object.freeze({ id: 'te-instance-manager', label: 'TE Instance Manager' });
export const GPU_EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'xhigh']);

// Where our own engines, llama.cpp, Ollama, LM Studio and vLLM listen unless they are told otherwise.
const USUAL_PORTS = Object.freeze([8080, 11434, 1234, 8000]);
const ENGINE_NAMES = { tesolo: 'TESolo', 'llama.cpp': 'llama.cpp', vllm: 'vLLM', ollama: 'Ollama', lmstudio: 'LM Studio' };

/** The ports to look at on this computer. `TEHARNESS_LOCAL_MODEL_PORTS=off` looks at none, a list looks at others. */
export function localModelPorts(env = process.env) {
  const set = env.TEHARNESS_LOCAL_MODEL_PORTS;
  if (set === undefined) return env.NODE_TEST_CONTEXT ? [] : USUAL_PORTS;
  return String(set).split(/[\s,]+/).map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
}

const isLoopback = (address) => /^https?:\/\/(?:127(?:\.\d+){3}|\[::1\]|localhost)(?::|\/|$)/.test(address || '');
const gpuName = (raw) => String(raw || '').replace(/^NVIDIA\s+/i, '').replace(/^(?:GeForce|Tesla)\s+/i, '').trim() || null;
const isLead = (lead) => lead && !lead.twinOf && !lead.archived;

/** A model server of the person's own: an entry marked local, or one with an address on this computer. */
export function isLocalEntry(entry) {
  return Boolean(entry && entry.kind !== 'custom-cli'
    && (String(entry.preset || '').trim().toLowerCase() === 'local'
      || (String(entry.protocol || '').trim().toLowerCase() !== 'anthropic' && isLoopback(serverAddress(entry.baseUrl)))));
}

/**
 * Entries for a local model server carry the name of the model that runs there now, and `written` keeps what the person
 * wrote. Several entries for one server are one server: `sameAs` names the entry that stands for all of them. The one
 * for the GPU at `managed` needs no row of its own in a list of models: Instance Manager has it.
 */
export function namedByServer(entries, last, managed = null) {
  const first = new Map();
  const rows = entries.map((entry) => {
    const address = isLocalEntry(entry) && serverAddress(entry.baseUrl);
    if (!address) return entry;
    const reading = last(address);
    const row = { ...entry, written: { label: entry.label, model: entry.model }, ...(address === managed ? { inInstanceManager: true } : {}) };
    if (reading?.model && !reading.choice) Object.assign(row, { label: reading.name, model: reading.model, models: [reading.model] });
    else if (reading?.choice) row.models = reading.models.map((model) => model.id);
    const fits = (other) => Number(other.enabled !== false) * 2 + Number(other.written.model === reading?.model);
    if (!first.has(address) || fits(row) > fits(first.get(address))) first.set(address, row);
    return row;
  });
  return rows.map((row) => {
    const shown = row.written && first.get(serverAddress(row.baseUrl));
    return shown && shown !== row ? { ...row, sameAs: shown.id } : row;
  });
}

/** The entry that stands for the model server at this address, or null. */
export function entryFor(url, entries) {
  const address = serverAddress(url);
  return (address && entries.find((row) => !row.sameAs && isLocalEntry(row) && serverAddress(row.baseUrl) === address)) || null;
}

/**
 * A lead on the desktop's GPU, on Colab or on a model server of the person's own. A rented GPU is confirmed by its
 * manager and keeps the provider of its rental.
 */
export function isGpuLead(lead, entries) {
  if (lead?.provider !== 'custom' || lead.customProviderId === 'tools-enabled-managed') return false;
  const entry = entries.find((row) => row.id === lead.customProviderId);
  return entry ? isLocalEntry(entry) : lead.customProviderId === GPU_PROVIDER.id || Boolean(lead.modelInstance && lead.customProviderLabel === GPU_PROVIDER.label);
}

/**
 * The provider of such a lead: its own connection, with the key and the limit of the entry for that address. A lead that
 * came through an entry needs one that is still there and on, a lead that was attached to its GPU does not.
 */
export function gpuProvider(lead, entries) {
  const binding = lead.modelInstance;
  const baseUrl = binding?.endpointUrl || entries.find((row) => row.id === lead.customProviderId)?.baseUrl;
  const entry = entryFor(baseUrl, entries);
  const attached = Boolean(binding && !binding.viaEntry);
  if (!baseUrl || !(attached || entry)) return null;
  return {
    id: lead.customProviderId || GPU_PROVIDER.id, label: GPU_PROVIDER.label, kind: 'api-key', preset: 'local',
    protocol: entry?.protocol || 'openai', baseUrl, model: lead.model, models: [lead.model].filter(Boolean),
    // A server that does not name its model may still want the name that the person wrote down for it.
    requestModel: lead.model || entry?.written?.model || null,
    enabled: attached || entry.enabled !== false,
    maxConcurrentRequests: entry?.maxConcurrentRequests || null, entryId: entry?.id || null,
  };
}

/** Where a GPU is, in the words of every window. */
export function gpuPlace(binding) {
  if (!binding || binding.detached) return 'No GPU';
  if (binding.managedId) return rentalPlace(binding);
  if (binding.target === 'server') return binding.place || 'This computer';
  return binding.target === 'desktop' ? 'Desktop' : `Colab ${binding.slot || 1}`;
}

const shortName = (name) => String(name).split('/').pop().slice(0, 22);

/** Names the model of a lead on a GPU. `model` is the ID that requests carry, null when the server names none. */
export function nameGpuLead(lead, { model, name }) {
  lead.model = model || null;
  lead.modelLabel = name || model || UNKNOWN_MODEL;
  lead.modelShort = shortName(lead.modelLabel);
  lead.modelEfforts = [...GPU_EFFORTS];
  if (!GPU_EFFORTS.includes(lead.effort)) lead.effort = /^(?:max|ultra|maximum)$/.test(lead.effort || '') ? 'xhigh' : 'high';
  if (lead.customProviderId !== 'tools-enabled-managed') lead.customProviderLabel = GPU_PROVIDER.label;
}

/** How a GPU was set up names its model until its server can be asked. */
export function setupModel({ model = null, modelFamily = null }) {
  return { id: model, name: MODEL_FAMILIES[knownModelFamily(model) || knownModelFamily(modelFamily)]?.short || model || UNKNOWN_MODEL };
}

/**
 * The model that a lead gets on this server: the one it runs, or where a server offers several, the one that the lead
 * asks for. Null while the server has not said it.
 */
export function servedModel(reading, wanted = null) {
  if (reading?.choice) return reading.models.find((model) => model.id === wanted) || null;
  if (!reading?.model && (!reading?.answers || reading.loading || reading.locked)) return null;
  return { id: reading.model, name: reading.name || UNKNOWN_MODEL, contextLength: reading.contextLength };
}

/**
 * The context of one lead and the slots, from what a GPU was set up with and what its server says. Our own engine knows
 * both, and so does a server that nobody started from here. llama.cpp can let its slots share one context: then only
 * the settings it was started with say how much of it a lead may take.
 */
function sizes(setup, reading, contextLength = reading.contextLength) {
  const { instanceSlots, perInstanceCtx, ctx } = setup;
  if (reading.native || setup.target === 'server') {
    const slots = reading.slots || instanceSlots;
    const context = contextLength || perInstanceCtx;
    return { instanceSlots: slots, perInstanceCtx: context, ctx: contextLength && setup.target !== 'server' ? context * (slots || 1) : context };
  }
  const context = perInstanceCtx ? Math.min(perInstanceCtx, contextLength || perInstanceCtx) : contextLength;
  const slots = instanceSlots || reading.slots;
  return { instanceSlots: slots, perInstanceCtx: context, ctx: ctx || (context ? context * (slots || 1) : null) };
}

/** A lead on a GPU takes over what its server says: the model, its name, the context and the slots. */
export function followServer(lead, reading) {
  const served = servedModel(reading, lead.model);
  if (!served) return;
  const binding = lead.modelInstance;
  const { id: model, name, contextLength } = served;
  nameGpuLead(lead, { model, name });
  const next = normalizeLeadModelInstance({
    ...binding, model, modelFamily: reading.family,
    ...(binding.model !== model ? { presetId: null, quant: null } : {}),
    ...sizes(binding, reading, contextLength || reading.contextLength),
    ...(reading.native && reading.slots ? { slots: reading.slots } : {}),
  });
  if (JSON.stringify(next) !== JSON.stringify(binding)) lead.modelInstance = next;
}

/** The runner's report about one GPU, with what its server says itself. */
function tellEntry(entry, reading) {
  entry.answers = reading.answers;
  if (!reading.answers || reading.loading || reading.locked) return;
  // A server that a person started by hand is in no report, but it answers.
  if (!entry.active) Object.assign(entry, { active: true, healthy: true });
  if (reading.choice) return;
  const family = knownModelFamily(reading.family) || knownModelFamily(reading.model);
  const started = entry.lockedPresetConfig || {};
  const instanceSlots = entry.windowCapReported === false && reading.slots ? null : entry.instanceSlots;
  const ctx = entry.ctx || started.ctx || null;
  const perInstanceCtx = entry.perInstanceCtx || started.per_instance_ctx || (ctx && instanceSlots ? Math.floor(ctx / instanceSlots) : null);
  Object.assign(entry, sizes({ target: entry.target, instanceSlots, perInstanceCtx, ctx }, reading), {
    model: reading.model, modelLabel: reading.name || UNKNOWN_MODEL, modelFamily: family,
    ...(family !== entry.modelFamily ? { quant: null, presetId: null, lockedPresetId: null, lockedPresetConfig: null } : {}),
    native: reading.native, busySlots: reading.busy, waitingCount: reading.waiting, cachedSessionCount: reading.cached,
    aggregateTokPerSec: reading.aggregateTokPerSec ?? null, tokensGeneratedTotal: reading.tokensGeneratedTotal ?? null, promptTokPerSec: reading.promptTokPerSec ?? null, promptTokensTotal: reading.promptTokensTotal ?? null,
  });
  if (reading.slots) entry.nSlots = reading.slots;
  if (entry.teOrch) {
    entry.windowCap = 1;
    entry.instanceSlots = 1;
    entry.freeInstanceSlots = Math.max(0, 1 - (entry.boundCount || 0));
    entry.full = (entry.boundCount || 0) >= 1;
  } else {
    entry.instanceSlots ||= 1;
    entry.windowCap = entry.instanceSlots;
    entry.freeInstanceSlots = Math.max(0, entry.instanceSlots - (entry.boundCount || 0));
  }
  const js = formatGpuJobStatus({
    boundLeads: entry.boundLeads,
    extWindows: entry.extWindows,
    busySlots: entry.busySlots,
    nSlots: entry.nSlots || entry.maxSlots || entry.instanceSlots,
    waitingCount: entry.waitingCount ?? entry.queuedRequests,
    active: entry.active,
    healthy: entry.healthy,
    launchActive: entry.launchActive,
    reconnecting: entry.reconnecting,
    allocatedOnly: entry.allocatedOnly,
    aggregateTokPerSec: entry.aggregateTokPerSec ?? null,
    promptTokPerSec: entry.promptTokPerSec ?? null,
  });
  entry.jobStatus = js.jobStatus;
  entry.jobState = js.jobState;
}

/**
 * Leads of earlier versions carry the name of the first local entry, whatever their GPU served. The model ID was right:
 * what the lead wrote with that model gets the model's name, and the lead gets the entry of its model, if there is one.
 */
export function repairGpuLead(lead, entries) {
  const id = lead.model;
  if (!id) return;
  const local = entries.filter(isLocalEntry).map((entry) => ({ id: entry.id, ...(entry.written || entry) }));
  const own = local.find((entry) => entry.model === id);
  const name = own?.label || setupModel(lead).name;
  const wrong = local.filter((entry) => entry.model !== id && entry.label !== name);
  const providerId = own?.id;
  const labels = wrong.flatMap((entry) => [entry.label, shortName(entry.label)]);
  const right = (text, to) => {
    const label = labels.find((label) => text.includes(label));
    return label ? text.replace(label, () => to) : text;
  };
  const fix = (row, fields) => {
    for (const field of fields) if (typeof row[field] === 'string') row[field] = right(row[field], field === 'modelShort' ? shortName(name) : name);
  };
  const rebind = (row, field, prefix = '') => {
    if (providerId && wrong.some((entry) => row?.[field] === prefix + entry.id)) row[field] = prefix + providerId;
  };

  fix(lead, ['modelLabel', 'modelShort']);
  rebind(lead, 'customProviderId');
  for (const worker of lead.workers || []) {
    if (worker?.model !== id) continue;
    fix(worker, ['modelLabel', 'modelShort']);
    // The lines of its log that the hub wrote about the model, none of what the worker said.
    if (Array.isArray(worker.logs)) worker.logs = worker.logs.map((line) => (/^\[(?:t\(x\)|handoff|local-model)\] /.test(line) ? right(line, name) : line));
  }
  for (const message of lead.messages || []) {
    if (message?.modelId === id) {
      fix(message, ['model', 'modelLabel', 'modelShort', 'providerLabel', 'routeBadge', 'statusLine']);
      for (const step of message.steps || []) fix(step, ['label', 'detail']);
      if (message.contract) fix(message.contract, ['placement']);
      if (typeof message.routeBadge === 'string') message.routeBadge = message.routeBadge.replace(/ · local-model$/, '');
      rebind(message, 'customProviderId');
    } else if (message?.kind === 'handoff' && message.model === id) {
      message.text = right(String(message.text || ''), GPU_PROVIDER.label);
      rebind(message, 'toProvider', 'custom:');
    }
  }
  for (const turn of [lead.inflight, ...(Array.isArray(lead.queue) ? lead.queue : [])]) rebind(turn?.route, 'customProviderId');
}

/**
 * One line of the list. `attached` counts the leads and windows on the GPU, `setup` is the number of slots it was set
 * up with, for a server that does not tell.
 */
export function describeGpu({ key, kind, place, gpu = null, attach, attached = 0, setup = null, ready = true, reading, model = null, teOrch = false }) {
  const slots = reading.slots || setup || null;
  // Our engine serves whoever comes and says how many it serves right now. Elsewhere a lead holds the slot it was given.
  const used = reading.native && reading.busy !== null ? reading.busy : Math.max(attached, reading.busy || 0);
  const note = !ready ? 'starting' : !reading.answers ? 'does not answer' : reading.locked ? 'wants a key'
    : reading.loading ? 'loading its model' : '';
  const counts = { slots, used, waiting: reading.waiting, cached: reading.cached };
  return {
    key, kind, place, gpu: gpu || ENGINE_NAMES[reading.engine] || null, attach,
    name: model?.name || reading.name || UNKNOWN_MODEL,
    model: model?.id || reading.model,
    family: reading.family,
    engine: reading.engine,
    contextLength: model?.contextLength || reading.contextLength,
    ...counts, attached, native: reading.native,
    ready: ready && reading.answers && !reading.loading && !reading.locked,
    teOrch: Boolean(teOrch),
    windowCap: teOrch ? 1 : (slots || null),
    freeAttachments: teOrch ? Math.max(0, 1 - attached) : (slots ? Math.max(0, slots - attached) : null),
    full: Boolean(teOrch || (!reading.native && slots && attached >= slots)),
    note, line: note || (teOrch ? (`TE Orch` + (slotsText(counts) ? ` · ${slotsText(counts)}` : ``)) : slotsText(counts)),
  };
}

/**
 * `servers` remembers the readings, `leads` and `entries` give the leads and the model servers that a person added
 * (with `label`, `baseUrl` and `apiKey`), `places` the computers that were set up as compute servers.
 */
export function createRunningGpus({ servers, leads, entries, places = () => [], ports = localModelPorts() }) {
  const keyFor = (address) => entries().find((entry) => serverAddress(entry.baseUrl) === address)?.apiKey || '';
  const read = (url, options = {}) => servers.read(url, { ...options, apiKey: keyFor(serverAddress(url)) });
  const onServer = (lead, address) => isLead(lead) && lead.modelInstance?.target === 'server' && !lead.modelInstance.detached
    && serverAddress(lead.modelInstance.endpointUrl) === address;
  const onUsualPort = (url) => ports.some((port) => serverAddress(url) === `http://127.0.0.1:${port}`);

  /** Asks the servers of the runner's report. Everything that shows or attaches a GPU reads this report. */
  async function ask(pool, options) {
    await Promise.all([pool.desktop, ...Object.values(pool.slots || {})].map(async (entry) => {
      if (!entry?.endpointUrl || entry.allocatedOnly) return;
      const reported = Boolean(entry.active || entry.boundLeads?.length);
      if (!reported && !(entry.slot === 0 && onUsualPort(entry.endpointUrl))) return;
      const reading = await read(entry.endpointUrl, options);
      if (reported || reading.native || reading.models.length) tellEntry(entry, reading);
    }));
    return pool;
  }

  /** What runs now. `pool` is the runner's report about the desktop and Colab, `rentals` that of Instance Manager. */
  async function list({ pool = null, rentals = [], waitMs = 2500, maxAgeMs = 3000 } = {}) {
    const all = leads().filter(isLead);
    const seen = new Set();
    const asked = [];
    const teOrchAddrs = new Set(
      all.filter((l) => l.te?.kind === 'orch' && l.te?.gpu?.endpointUrl)
        .map((l) => serverAddress(l.te.gpu.endpointUrl))
        .filter(Boolean)
    );
    const add = (url, needed, line) => {
      const address = serverAddress(url);
      if (!address || seen.has(address)) return;
      seen.add(address);
      const teOrch = teOrchAddrs.has(address);
      asked.push(read(address, { waitMs, maxAgeMs }).then((reading) => ({ address, reading, needed, line: teOrch ? { ...line, teOrch: true } : line })));
    };
    const slot = (info, kind, place) => {
      const reported = Boolean(info?.active || info?.boundLeads?.length);
      if (!info?.endpointUrl || info.allocatedOnly || !(reported || (kind === 'desktop' && onUsualPort(info.endpointUrl)))) return;
      add(info.endpointUrl, reported, {
        key: kind === 'desktop' ? kind : `${kind}-${info.slot}`, kind, place,
        gpu: gpuName(info.gpuLive) || (kind === 'colab' ? String(info.gpu || info.target || '').toUpperCase() : null),
        attach: { slot: info.slot, ...(info.allocationId ? { allocationId: info.allocationId } : {}), ...(info.target ? { target: info.target } : {}) },
        attached: info.boundCount || 0, setup: info.windowCapReported !== false && info.active ? info.instanceSlots : null,
      });
    };
    slot(pool?.desktop, 'desktop', 'Desktop');
    for (const info of Object.values(pool?.slots || {})) slot(info, 'colab', `Colab ${info.slot}`);
    for (const row of rentals) {
      const line = { key: row.id, kind: 'rental', place: rentalPlace(row), gpu: gpuName(row.gpu), attach: { managedId: row.id }, attached: row.holderCount ?? row.boundCount ?? 0, setup: row.instanceSlots };
      if (row.ready && row.endpointUrl) add(row.endpointUrl, true, line);
      else if (row.status !== 'disconnected') asked.push({ needed: true, reading: { name: row.model || null }, line: { ...line, ready: false } });
    }
    const server = (url, place, needed) => {
      const address = serverAddress(url);
      add(address, needed || all.some((lead) => onServer(lead, address)), {
        key: address, kind: 'server', place, attach: { server: address }, attached: all.filter((lead) => onServer(lead, address)).length,
      });
    };
    for (const place of places()) if (place.status === 'on') server(place.endpointUrl, place.name, true);
    for (const entry of entries()) server(entry.baseUrl, isLoopback(serverAddress(entry.baseUrl)) ? 'This computer' : entry.label, false);
    for (const lead of all) if (lead.modelInstance?.target === 'server') server(lead.modelInstance.endpointUrl, lead.modelInstance.place, false);
    for (const port of ports) server(`http://127.0.0.1:${port}`, 'This computer', false);

    return (await Promise.all(asked)).flatMap(({ reading, needed, line }) => {
      // Something else may listen on a usual port. Only what names a model there is a model server.
      if (!needed && !(reading.answers && (reading.native || reading.models.length))) return [];
      if (!reading.choice || line.kind !== 'server') return [describeGpu({ ...line, reading })];
      return reading.models.map((model) => describeGpu({
        ...line, key: `${line.key}#${model.id}`, attach: { ...line.attach, model: model.id }, reading, model,
        attached: all.filter((lead) => onServer(lead, line.key) && lead.modelInstance.model === model.id).length,
      }));
    });
  }

  return { ask, list, read, last: servers.last };
}
