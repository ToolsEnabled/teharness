'use strict';

/* A read-only catalog of execution destinations and their provider choices.
 * A snapshot says what a computer reports; it cannot prove that the computer
 * or account can launch. Native Fleet admission must revalidate at spawn time.
 */
const models = require('./agents/model-discovery');
const crypto = require('node:crypto');
const fs = require('node:fs');
const registryModule = require('./agents/registry');
const PLACEHOLDER_LOCAL_IDS = new Set(['tesi-guest']);

function refusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function freezeRow(row) {
  return Object.freeze({ ...row,
    ...(Array.isArray(row.efforts) ? { efforts: Object.freeze([...row.efforts]) } : {}),
  });
}

function buildComputerCatalog(snapshots) {
  if (!Array.isArray(snapshots)) throw refusal('FLEET_V5_CATALOG_INVALID', 'Computer snapshots must be an array.');
  const seen = new Set();
  const computers = snapshots.map(snapshot => {
    if (!snapshot || typeof snapshot.id !== 'string' || !snapshot.id.trim()
        || typeof snapshot.runtimeRevision !== 'string' || !snapshot.runtimeRevision.trim()
        || !snapshot.choices || typeof snapshot.choices !== 'object' || Array.isArray(snapshot.choices)) {
      throw refusal('FLEET_V5_CATALOG_INVALID', 'Each snapshot needs a computer id, runtime revision, and provider choices.');
    }
    if (seen.has(snapshot.id)) throw refusal('FLEET_V5_DUPLICATE_COMPUTER', `Computer id "${snapshot.id}" occurs more than once.`);
    seen.add(snapshot.id);
    const choices = Object.create(null);
    for (const provider of Object.keys(snapshot.choices).sort()) {
      const source = snapshot.choices[provider];
      if (!source || typeof source.state !== 'string' || !['listed','no-list','not-found','unreadable'].includes(source.state)) {
        throw refusal('FLEET_V5_CATALOG_INVALID', `Catalog state for provider "${provider}" is invalid.`);
      }
      const rows = source.rows || {};
      const providerRows = Object.create(null);
      for (const [key, row] of Object.entries(rows)) {
        if (!row || row.provider !== provider) continue;
        providerRows[key] = freezeRow(row);
      }
      choices[provider] = Object.freeze({ state: source.state,
        reason: typeof source.reason === 'string' ? source.reason : null,
        rows: Object.freeze(providerRows) });
    }
    return Object.freeze({ id: snapshot.id, runtimeRevision: snapshot.runtimeRevision, choices: Object.freeze(choices) });
  }).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return Object.freeze({ computers: Object.freeze(computers) });
}

function resolveComputerRequest(catalog, request) {
  if (!catalog || !Array.isArray(catalog.computers) || !request || typeof request !== 'object'
      || Array.isArray(request) || ![Object.prototype, null].includes(Object.getPrototypeOf(request))) {
    throw refusal('FLEET_V5_REQUEST_INVALID', 'A catalog and request object are required.');
  }
  if (Object.keys(request).some(key => !['computerId', 'provider', 'model', 'effort'].includes(key))) {
    throw refusal('FLEET_V5_REQUEST_INVALID', 'Supported selectors are computerId, provider, model and effort.');
  }
  for (const field of ['computerId', 'provider', 'effort']) {
    if (request[field] !== undefined && (typeof request[field] !== 'string' || !request[field].trim())) {
      throw refusal('FLEET_V5_REQUEST_INVALID', `${field} must be nonempty text when supplied.`);
    }
  }
  if (request.model !== undefined) {
    const invalidModel = models.modelRefusal({}, { provider: '', passThrough: true }, request.model);
    if (invalidModel) throw refusal('FLEET_V5_MODEL_REFUSED', invalidModel);
  }
  let candidates = catalog.computers.filter(computer => request.computerId === undefined || computer.id === request.computerId);
  if (!candidates.length && request.computerId !== undefined && catalog.computers.length === 1
      && (PLACEHOLDER_LOCAL_IDS.has(request.computerId) || PLACEHOLDER_LOCAL_IDS.has(catalog.computers[0].id))) {
    candidates = [catalog.computers[0]];
  }
  const matches = [];
  for (const computer of candidates) {
    const providerIds = request.provider === undefined ? Object.keys(computer.choices) : [request.provider];
    for (const provider of providerIds) {
      if (!Object.hasOwn(computer.choices, provider)) continue;
      const choice = computer.choices[provider];
      if (!choice) continue;
      if (request.model === undefined) {
        if (choice.rows[provider]) matches.push({ computer, provider, choice, row: choice.rows[provider], model: undefined, listed: false });
        continue;
      }
      const listed = models.listedSelection(choice.rows, provider, request.model);
      if (listed) matches.push({ computer, provider, choice, row: choice.rows[listed], model: request.model, listed: true });
      else if (choice.rows[provider] && choice.rows[provider].passThrough) matches.push({ computer, provider, choice, row: choice.rows[provider], model: request.model, listed: false });
    }
  }
  if (!matches.length) {
    if (request.computerId !== undefined && !candidates.length) throw refusal('FLEET_V5_COMPUTER_UNKNOWN', `Computer "${request.computerId}" is not in the catalog.`);
    const relevantChoices = candidates.flatMap(computer => Object.entries(computer.choices)
      .filter(([provider]) => request.provider === undefined || request.provider === provider)
      .map(([, choice]) => choice));
    if (request.model !== undefined && relevantChoices.some(choice => choice.state === 'unreadable' || choice.state === 'not-found')) {
      throw refusal('FLEET_V5_CATALOG_UNKNOWN', 'No readable catalog can confirm this model selection on the requested computer set.');
    }
    throw refusal('FLEET_V5_SELECTION_MISMATCH', 'No computer/provider choice matches the exact request.');
  }
  if (matches.length > 1) throw refusal('FLEET_V5_SELECTION_AMBIGUOUS', 'The request matches multiple computer/provider choices; specify computerId and provider.');
  const hit = matches[0];
  if (request.effort !== undefined) {
    const why = models.effortRefusal(hit.row, request.effort, hit.listed ? `${hit.provider}/${request.model}` : hit.provider);
    if (why) throw refusal('FLEET_V5_EFFORT_REFUSED', why);
  }
  const isModelApi = hit.row?.adapter === 'model-api';
  const args = {
    tier: isModelApi ? `model-${hit.provider}` : (hit.listed ? `${hit.provider}/${request.model}` : hit.provider),
    provider: hit.provider,
  };
  if (request.model !== undefined) args.model = request.model;
  if (request.effort !== undefined && !isModelApi) args.effort = request.effort;
  return Object.freeze({ computer: hit.computer.id, runtimeRevision: hit.computer.runtimeRevision,
    provider: hit.provider, model: request.model === undefined ? null : request.model,
    selection: hit.listed ? 'listed' : request.model === undefined ? 'provider-default' : 'pass-through',
    catalogState: hit.choice.state, launchability: 'unknown',
    spawnArgs: Object.freeze(args),
    provenance: Object.freeze({ computerId: hit.computer.id, runtimeRevision: hit.computer.runtimeRevision,
      provider: hit.provider, catalogState: hit.choice.state }) });
}

function candidateKey(configuration) {
  return `fleet-v5-${crypto.createHash('sha256').update(JSON.stringify(configuration)).digest('hex').slice(0, 32)}`;
}

function localComputerIdentity(env) {
  try {
    const record = require('./setup/machine-record');
    const servicesRoot = record.resolveServicesRoot({ env });
    const saved = record.readMachineRecord({ servicesRoot, adopt: false });
    const identity = require('./product-identity').productIdentity(env);
    if (!identity.version) throw new Error(identity.versionError || 'the running Fleet product has no version');
    return Object.freeze({
      computerId: saved?.machine?.id || record.defaultMachineId(),
      runtimeRevision: `${identity.name}@${identity.version}`,
    });
  } catch (cause) {
    throw Object.assign(new Error('The local computer/runtime identity could not be read; inject stable computerId and runtimeRevision or repair the machine/runtime record.'), {
      code: 'FLEET_V5_LOCAL_IDENTITY_UNKNOWN', cause,
    });
  }
}

function controlState(tree) {
  return tree?.fleetControl ? tree : tree?.document?.fleetControl ? tree.document : null;
}

function managedCodexChoice(snapshot) {
  const catalog = snapshot?.catalog;
  const fingerprint = require('./fleet-v3-accounts').accountCatalogFingerprint(catalog);
  if (!fingerprint || fingerprint !== snapshot.catalogFingerprint)
    throw refusal('FLEET_V5_CATALOG_UNKNOWN', 'The selected managed Codex account catalog is stale, partial, or unavailable.');
  const rows = Object.create(null), ids = new Set(), modelsSeen = new Set();
  for (const entry of catalog.models) {
    if (typeof entry.id !== 'string' || typeof entry.model !== 'string' || typeof entry.hidden !== 'boolean'
        || models.modelRefusal({}, { provider: 'codex', passThrough: true }, entry.id)
        || models.modelRefusal({}, { provider: 'codex', passThrough: true }, entry.model)
        || ids.has(entry.id) || modelsSeen.has(entry.model))
      throw refusal('FLEET_V5_CATALOG_INVALID', 'The selected account catalog contains an invalid model row.');
    ids.add(entry.id); modelsSeen.add(entry.model);
    if (entry.efforts !== undefined && (!Array.isArray(entry.efforts)
        || entry.efforts.some(effort => typeof effort !== 'string' || models.effortRefusal({ provider: 'codex',
          listed: true, takesEffort: true, efforts: [effort] }, effort, entry.model))))
      throw refusal('FLEET_V5_CATALOG_INVALID', 'The selected account catalog contains invalid effort metadata.');
    if (entry.defaultEffort !== undefined && (typeof entry.defaultEffort !== 'string'
        || !/^[a-z][a-z0-9_-]{0,31}$/.test(entry.defaultEffort)
        || Array.isArray(entry.efforts) && !entry.efforts.includes(entry.defaultEffort)))
      throw refusal('FLEET_V5_CATALOG_INVALID', 'The selected account catalog contains invalid default-effort metadata.');
    rows[`codex/${entry.id}`] = { provider: 'codex', model: entry.model, listed: entry.hidden !== true,
      takesEffort: Array.isArray(entry.efforts) && entry.efforts.length > 0,
      ...(Array.isArray(entry.efforts) ? { efforts: [...entry.efforts] } : {}),
      ...(typeof entry.defaultEffort === 'string' ? { defaultEffort: entry.defaultEffort } : {}) };
  }
  return { state: 'listed', reason: null, rows,
    accountBinding: { account: snapshot.account, defaultModel: snapshot.defaultModel,
      catalogFingerprint: fingerprint } };
}

function createFleetV5ComputerResolver({
  env = process.env, accounts = null, tree = null, host, computerId: configuredComputerId, runtimeRevision: configuredRuntimeRevision,
  discoverSnapshots, candidatePolicy = () => ({ eligible: true }),
  supplyPolicy = () => true,
  readObservations = () => [], readContract = null,
  hasActiveJob, ready, refresh, authorizeWorkspace: authorizeNativeWorkspace,
  automaticModelSelection = false,
} = {}) {
  const isAutomatic = Boolean(automaticModelSelection
    || (env.FLEET_AUTOMATIC_MODEL_SELECTION === '1' || env.FLEET_AUTOMATIC_MODEL_SELECTION === 'true'
    || env.TESI_AUTOMATIC_MODEL_SELECTION === '1' || env.TESI_AUTOMATIC_MODEL_SELECTION === 'true'));
  // The installed host's explicit provider ceiling applies to V6 discovery
  // as well as legacy agent.spawn. It is not a remote caller preference.
  const configuredProviders = typeof env.TOOLSENABLED_OPENSHELL_PROVIDERS === 'string'
    && env.TOOLSENABLED_OPENSHELL_PROVIDERS.trim()
    ? new Set(env.TOOLSENABLED_OPENSHELL_PROVIDERS.split(',').map(value => value.trim())) : null;
  const providerAllowed = provider => configuredProviders === null || configuredProviders.has(provider);
  if (!host || typeof host.rootSessionId !== 'string' || typeof host.workspaceRoot !== 'string'
      || typeof host.prepareWorker !== 'function' || typeof host.list !== 'function') {
    throw refusal('FLEET_V5_ADAPTER_INVALID', 'The native host must expose rootSessionId, workspaceRoot, list, and prepareWorker.');
  }
  function managedCandidateKey(binding, configuration) {
    const accountRef = crypto.createHash('sha256').update(binding.account).digest('hex');
    const identity = { configuration, supply: { accountRef, defaultModel: binding.defaultModel,
      catalogFingerprint: binding.catalogFingerprint } };
    return `fleet-v5-managed-${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32)}`;
  }

  function localIdentity() {
    const configuredIsConcrete = typeof configuredComputerId === 'string' && configuredComputerId
      && !PLACEHOLDER_LOCAL_IDS.has(configuredComputerId);
    if (configuredIsConcrete && typeof configuredRuntimeRevision === 'string' && configuredRuntimeRevision) {
      return { computerId: configuredComputerId, runtimeRevision: configuredRuntimeRevision };
    }
    let dynamicComputerId = configuredIsConcrete ? configuredComputerId : null;
    if (!dynamicComputerId && typeof env.TOOLSENABLED_COMPUTERS_CONFIG === 'string' && env.TOOLSENABLED_COMPUTERS_CONFIG.trim()) {
      try {
        const regId = require('./fleet-computer-registry').readRegistryFile(env.TOOLSENABLED_COMPUTERS_CONFIG.trim()).localComputerId;
        if (typeof regId === 'string' && regId && !PLACEHOLDER_LOCAL_IDS.has(regId)) dynamicComputerId = regId;
      } catch { /* fall through to machine-record */ }
    }
    let detected = null;
    try {
      detected = localComputerIdentity(env);
    } catch (err) {
      if (!(typeof configuredComputerId === 'string' && configuredComputerId
          && typeof configuredRuntimeRevision === 'string' && configuredRuntimeRevision)) {
        throw err;
      }
    }
    const effectiveComputerId = dynamicComputerId
      || (detected?.computerId && !PLACEHOLDER_LOCAL_IDS.has(detected.computerId) ? detected.computerId : null)
      || configuredComputerId
      || detected?.computerId;
    return {
      computerId: effectiveComputerId,
      runtimeRevision: configuredRuntimeRevision || detected.runtimeRevision,
    };
  }

  function activeJob(nodeId) {
    const state = controlState(tree);
    if (!state) return true;
    const injected = typeof hasActiveJob === 'function' ? hasActiveJob(nodeId) : false;
    if (injected === true) return true;
    const task = state.fleetControl.tasks?.[nodeId];
    if (task && !['completed', 'held', 'removed'].includes(task.status)) return true;
    const lanes = Object.values(state.fleetControl.lanes || {}).filter(lane => lane.nodeId === nodeId);
    return lanes.some(lane => !['closed', 'removed'].includes(lane.state));
  }

  function assertSupportedSetup(contract, configuration) {
    const limits = contract?.resourceLimits;
    if (limits !== undefined) {
      if (!limits || typeof limits !== 'object' || Array.isArray(limits))
        throw refusal('FLEET_V5_RESOURCE_LIMIT_INVALID', 'resourceLimits must be an object.');
      const unsupported = Object.keys(limits).find(key => key !== 'maxAgents' && limits[key] !== undefined);
      if (unsupported) throw refusal('FLEET_V5_RESOURCE_LIMIT_UNSUPPORTED', `Resource limit "${unsupported}" is not enforced by native Fleet admission.`);
      if (limits.maxAgents !== undefined && (!Number.isSafeInteger(limits.maxAgents) || limits.maxAgents < 1))
        throw refusal('FLEET_V5_RESOURCE_LIMIT_INVALID', 'resourceLimits.maxAgents must be a positive safe integer.');
    }
    const workforce = contract?.workforce ?? configuration?.workforce;
    if (!workforce && contract?.resourceLimits?.maxAgents !== undefined) {
      if (!Number.isSafeInteger(contract.resourceLimits.maxAgents) || contract.resourceLimits.maxAgents < 1)
        throw refusal('FLEET_V5_RESOURCE_LIMIT_INVALID', 'resourceLimits.maxAgents must be a positive safe integer.');
    }
    if (workforce !== undefined) {
      const rootRole = contract?.role ?? workforce.rootRole ?? contract?.roles?.[0] ?? 'worker';
      if (contract?.role !== undefined && workforce.rootRole !== undefined && contract.role !== workforce.rootRole)
        throw refusal('FLEET_V5_WORKFORCE_ROOT_ROLE_REFUSED', 'contract.role and workforce.rootRole disagree.');
      if (contract?.roles !== undefined && (!Array.isArray(contract.roles) || contract.roles.length !== 1 || contract.roles[0] !== rootRole))
        throw refusal('FLEET_V5_SETUP_UNSUPPORTED', 'contract.roles may name only the guaranteed root role; use workforce.allowedRoles for descendant choices.');
      const normalized = require('./fleet-v5-workforce').normalize({ ...workforce, rootRole }, { contractId: 'v5-preview-contract' });
      for (const coordination of [contract?.coordination, configuration?.coordination]) {
        if (coordination !== undefined && !require('node:util').isDeepStrictEqual(coordination, normalized.coordination))
          throw refusal('FLEET_V5_WORKFORCE_INVALID', 'coordination and the selected workforce coordination must agree.');
      }
      if (Array.isArray(contract?.setup?.agents) && contract.setup.agents.length !== 1
          || Array.isArray(contract?.agents) && contract.agents.length !== 1
          || Array.isArray(configuration?.setup?.agents) && configuration.setup.agents.length !== 1) {
        throw refusal('FLEET_V5_SETUP_UNSUPPORTED', 'Native workforce setup starts from one prepared Fleet root; descendants are added through native Fleet delegation.');
      }
      if (contract?.resourceLimits?.maxAgents !== undefined && contract.resourceLimits.maxAgents !== workforce.maxAgents)
        throw refusal('FLEET_V5_WORKFORCE_INVALID', 'resourceLimits.maxAgents and workforce.maxAgents must agree.');
      return { ...workforce, rootRole };
    }
    require('./fleet-v5-workforce').implicitShape(contract?.resourceLimits?.maxAgents, contract?.coordination);
    if (configuration?.coordination !== undefined)
      require('./fleet-v5-workforce').implicitShape(configuration.maxAgents ?? configuration.agentCount, configuration.coordination);
    const contractAgents = contract?.setup?.agents ?? contract?.agents;
    const configuredAgents = configuration?.setup?.agents ?? configuration?.agents;
    if (Array.isArray(contractAgents) && contractAgents.length !== 1
        || Array.isArray(configuredAgents) && configuredAgents.length !== 1
        || contract?.agentCount !== undefined && contract.agentCount !== 1
        || configuration?.agentCount !== undefined && configuration.agentCount !== 1
        || Array.isArray(contract?.roles) && contract.roles.length !== 1
        || Array.isArray(configuration?.roles) && configuration.roles.length !== 1) {
      throw refusal('FLEET_V5_SETUP_UNSUPPORTED', 'This adapter requires one Fleet root unless an explicit supported workforce policy is supplied.');
    }
    return null;
  }

  // The accounts the host presents for worker work right now, or null when there is no presenter
  // or it could not be read (an unknown list leaves every gate open, exactly as before).
  function presentedNow() {
    try { return require('./fleet-tree-width').availableAccounts({ env }); } catch { return null; }
  }
  // A stored provider default (fleet.control account-select) is a preference, not a binding. While
  // the host presents its account for worker work, and that account serves the model the default
  // pins, it is used exactly as before. When the host stops presenting it, Fleet neither holds the
  // work nor shrinks it: the default is set aside for this read, ordinary discovery supplies the
  // models, and the account is chosen for each launch from the presented list, in the order the
  // host presents them (fleet-v3-accounts.js bindAccountRouteForLaunch -> the host's own launch
  // resolver). The stored default is never written here, so it applies again as soon as its
  // account is presented again. No credential is read and no account list is kept here.
  function defaultSetAside(route, presented) {
    if (!route || typeof route.provider !== 'string' || typeof route.account !== 'string') return null;
    const presents = require('./fleet-tree-width').presentsAccount(presented, route.provider, route.account,
      typeof route.model === 'string' && route.model ? route.model : null);
    if (presents !== false) return null;
    return { provider: route.provider, applied: false, source: 'account-select',
      reason: 'The host does not currently present this provider default account for worker work, so it was set aside for this read; the stored default is unchanged and applies again when that account is presented again.' };
  }
  function accountModelRefusal(nodeId, configuration, binding = null, presented = null) {
    if (configuration.provider !== 'codex') return null;
    const state = controlState(tree);
    const saved = nodeId ? state?.nodes?.find(node => node.nodeId === nodeId) : null;
    // Match native bindAccountRoute: retained conversations keep their route;
    // a new launch inherits the current default only when not already bound.
    const fromDefault = saved?.accountRouteProvider !== 'codex' && !saved?.threadId;
    const route = saved?.accountRouteProvider === 'codex' ? saved.accountRoute
      : saved?.threadId ? null : state?.fleetControl.accountDefaults?.codex;
    if (!route) return null;
    // A default the host no longer presents does not pin this candidate's model now. A route a
    // worker is already bound to is untouched: rotation keeps today's behaviour.
    if (fromDefault && defaultSetAside(route, presented)) return null;
    if (route.provider !== 'codex') return 'The retained native account route does not match this provider.';
    if (route.admission === 'ordinary-work' && configuration.model !== route.model && !binding)
      return 'The native account route pins a different explicit model; this configuration cannot use that route.';
    if (route.authentication === 'api-key' && typeof route.model === 'string'
        && configuration.model !== route.model && !binding)
      return 'The configured Codex API-key route pins a different requested model.';
    if (binding && saved && (saved.accountRoute?.account !== binding.account
        || saved.accountRoute?.model !== configuration.model
        || (saved.accountRoute?.effort ?? null) !== (configuration.vendorEffort ?? null)))
      return 'The saved worker is pinned to a different managed account.';
    return null;
  }

  async function snapshots() {
    let result;
    if (discoverSnapshots) result = await discoverSnapshots({ env, accounts, tree, host });
    else {
      const local = localIdentity();
      const registry = registryModule.activeRegistry(env);
      const ids = registryModule.workerAgentIds(registry).filter(providerAllowed);
      const discovery = models.workerChoices(registry, ids, { env });
      const choices = Object.fromEntries(ids.map(provider => [provider, {
        state: discovery.lists[provider].state,
        reason: discovery.lists[provider].reason,
        rows: discovery.rows,
      }]));
      try {
        const workerProviders = require('./openshell-worker-providers');
        const catalogTiers = workerProviders.workerCatalog({ env }).tiers || {};
        for (const row of Object.values(catalogTiers)) {
          if (!row || row.adapter !== 'model-api' || !row.provider || !row.model) continue;
          if (!providerAllowed(row.provider) || Object.hasOwn(choices, row.provider)) continue;
          choices[row.provider] = {
            state: 'listed',
            reason: null,
            rows: {
              [`${row.provider}/${row.model}`]: {
                provider: row.provider,
                model: row.model,
                listed: true,
                adapter: 'model-api',
                source: row.connection?.source || 'local',
                connectionTier: row.tier || 'standard',
                takesEffort: false,
                efforts: [],
              },
            },
          };
        }
      } catch { /* ignore unreadable model connections during discovery */ }
      result = [{ id: local.computerId, runtimeRevision: local.runtimeRevision, choices }];
    }
    const selected = controlState(tree)?.fleetControl.accountDefaults?.codex;
    if (!selected || !providerAllowed('codex')) return result;
    // Set aside: ordinary discovery stays the model source, so the work moves to a presented
    // account instead of being held behind one that cannot take it.
    if (defaultSetAside(selected, presentedNow())) return result;
    // API-key routes have no subscription account home to query. Keep ordinary
    // native discovery as the model source so requested models still require a
    // currently advertised provider catalog entry.
    if (selected.authentication === 'api-key') return result;
    if (host.accountModelBindingVersion !== 1 || typeof host.accountModelCatalog !== 'function') {
      if (selected.admission === 'ordinary-work')
        throw refusal('FLEET_V5_ACCOUNT_MODEL_BINDING_UNAVAILABLE', 'Authenticated exact-model catalog and native binding are unavailable for the selected ordinary-work Codex route.');
      return result;
    }
    const authenticated = await host.accountModelCatalog();
    if (authenticated.account !== selected.account || authenticated.defaultModel !== (selected.model ?? null))
      throw refusal('FLEET_V5_CATALOG_STALE', 'The selected managed Codex account route changed during discovery.');
    const choice = managedCodexChoice(authenticated);
    const local = localIdentity();
    let localSnapshot = result.find(snapshot => snapshot.id === local.computerId);
    if (!localSnapshot) {
      localSnapshot = { id: local.computerId, runtimeRevision: local.runtimeRevision, choices: {} };
      result = [...result, localSnapshot];
    }
    const choices = { ...localSnapshot.choices, codex: choice };
    result = result.map(snapshot => snapshot === localSnapshot ? { ...snapshot, choices } : snapshot);
    return result;
  }

  function configurationFor(computer, provider, row, effort, contract, effortWidth = null) {
    if (contract?.productEffort !== undefined && contract?.userEffort !== undefined
        && !require('node:util').isDeepStrictEqual(contract.productEffort, contract.userEffort)) {
      throw refusal('FLEET_V5_EFFORT_CONFLICT', 'productEffort and its userEffort alias disagree.');
    }
    const productEffort = contract?.productEffort !== undefined ? contract.productEffort : contract?.userEffort;
    let workforce = contract?.workforce;
    if (workforce && !workforce.providers.includes(provider)) return null;
    const resourceMax = contract?.resourceLimits?.maxAgents;
    if (resourceMax !== undefined && (!Number.isSafeInteger(resourceMax) || resourceMax < 1))
      throw refusal('FLEET_V5_RESOURCE_LIMIT_INVALID', 'resourceLimits.maxAgents must be a positive safe integer.');
    // A fixed product effort (low..ultra) bounds how many agents one contract may use. Under the three Auto choices
    // (effortWidth.mode auto, fast or ultrafast) a job has no per-contract number: the request's own number bounds its
    // agents at admission, so a job is never refused for asking for too many agents. It queues.
    const autoWidth = effortWidth && ['auto', 'fast', 'ultrafast'].includes(effortWidth.mode) ? effortWidth : null;
    const productCeiling = require('./fleet-product-effort.js').effortAgentCeiling(productEffort);
    const effortCeiling = autoWidth ? null : productCeiling;
    const requestedAgents = workforce ? workforce.maxAgents : resourceMax;
    if (effortCeiling !== null && (requestedAgents === null || Number.isSafeInteger(requestedAgents) && requestedAgents > effortCeiling))
      throw refusal('FLEET_V5_EFFORT_AGENT_LIMIT', `productEffort ${productEffort} allows at most ${effortCeiling} agent${effortCeiling === 1 ? '' : 's'} per contract; `
        + `lower resourceLimits.maxAgents (or workforce.maxAgents) to ${effortCeiling} or less, or submit the request at a higher effort.`);
    if (workforce && resourceMax !== undefined && workforce.maxAgents !== resourceMax)
      throw refusal('FLEET_V5_WORKFORCE_INVALID', 'resourceLimits.maxAgents and workforce.maxAgents must agree.');
    if (!workforce) {
      // A fixed product effort above low, with no explicit workforce, agent limit or coordination choice, sizes an
      // adaptive workforce up to the effort ceiling. Under Auto - Fast and Auto - Ultrafast (or any multi-part Auto
      // contract), standalone contracts get an unbounded adaptive workforce governed by the request's live agent
      // width and host CPU, memory and disk capacity; plain Auto single-part contracts size up to their resolved
      // effort ceiling (bounded at admission by Auto's request width).
      const isUnlimited = Boolean(autoWidth) && (
        autoWidth.mode === 'fast'
        || autoWidth.mode === 'ultrafast'
        || (Number.isSafeInteger(autoWidth.parts) && autoWidth.parts > 1)
      );
      const constraintCeiling = Number.isSafeInteger(contract?.constraints?.maxAgents) && contract.constraints.maxAgents >= 1
        ? contract.constraints.maxAgents : undefined;
      if (isUnlimited && resourceMax === undefined && contract?.coordination === undefined) {
        if (constraintCeiling !== undefined) {
          const shape = require('./fleet-v5-workforce').implicitShape(constraintCeiling, undefined);
          if (shape) workforce = { ...shape,
            allowedRoles: Array.isArray(contract?.roles) ? [...contract.roles] : [contract?.role || 'worker'],
            rootRole: contract?.role || contract?.roles?.[0] || 'worker', providers: [provider],
          };
        } else {
          workforce = {
            topology: 'adaptive',
            maxAgents: null,
            coordination: { mode: 'delegated' },
            allowedRoles: Array.isArray(contract?.roles) ? [...contract.roles] : [contract?.role || 'worker'],
            rootRole: contract?.role || contract?.roles?.[0] || 'worker',
            providers: [provider],
          };
        }
      } else {
        const defaultCeiling = autoWidth?.soloDefault ? 1 : (autoWidth ? productCeiling : effortCeiling);
        const effortSized = resourceMax === undefined && contract?.coordination === undefined
          && defaultCeiling !== null && defaultCeiling > 1 ? defaultCeiling : resourceMax;
        const shape = require('./fleet-v5-workforce').implicitShape(effortSized, contract?.coordination);
        if (shape) workforce = { ...shape,
          allowedRoles: Array.isArray(contract?.roles) ? [...contract.roles] : [contract?.role || 'worker'],
          rootRole: contract?.role || contract?.roles?.[0] || 'worker', providers: [provider],
        };
      }
    }
    const requestedRootRole = contract?.role ?? workforce?.rootRole ?? contract?.roles?.[0] ?? 'worker';
    if (workforce) {
      const normalized = require('./fleet-v5-workforce').normalize({ ...workforce, rootRole: requestedRootRole },
        { contractId: 'v5-preview-contract' });
      workforce = { topology: normalized.topology, rootRole: normalized.rootRole,
        maxAgents: normalized.maxAgents, allowedRoles: [...normalized.allowedRoles],
        providers: [...normalized.providers], coordination: normalized.coordination };
    }
    if (!workforce && contract?.roles !== undefined
        && (!Array.isArray(contract.roles) || contract.roles.length !== 1 || contract.roles[0] !== requestedRootRole))
      throw refusal('FLEET_V5_SETUP_UNSUPPORTED', 'A non-workforce configuration must identify exactly one guaranteed root role.');
    return Object.freeze({
      computerId: computer.id,
      runtimeRevision: computer.runtimeRevision,
      provider,
      ...(workforce?.topology === 'adaptive' ? { minimumAgents: 1, maxAgents: workforce.maxAgents } : { agentCount: 1, maxAgents: workforce?.maxAgents ?? 1 }),
      rootRole: workforce?.rootRole ?? requestedRootRole,
      roles: [workforce?.rootRole ?? requestedRootRole],
      ...(workforce ? { workforce: structuredClone(workforce) } : {}),
      ...(workforce?.coordination !== undefined ? { coordination: workforce.coordination } : contract?.coordination !== undefined ? { coordination: contract.coordination } : {}),
      ...(productEffort !== undefined ? { productEffort } : {}),
      ...(row.selectedModel !== undefined ? { model: row.selectedModel } : row.listed ? { model: row.model } : {}),
      ...(effort !== undefined ? { vendorEffort: effort } : {}),
      ...(contract?.rootNodeId ? { rootNodeId: contract.rootNodeId } : {}),
    });
  }

  async function collectCandidates(contract, observationSource, observe = true, options = {}) {
    assertSupportedSetup(contract);
    const discovered = await snapshots();
    // Host-presented accounts (TOOLSENABLED_AVAILABLE_ACCOUNTS). Read once per collection; unknown means no gate.
    let presentedAccounts = null;
    try { presentedAccounts = require('./fleet-tree-width').availableAccounts({ env }); } catch { presentedAccounts = null; }
    const storedDefault = controlState(tree)?.fleetControl.accountDefaults?.codex || null;
    const providerDefaultSetAside = defaultSetAside(storedDefault, presentedAccounts);
    const accountBindings = new Map();
    for (const snapshot of discovered) for (const [provider, choice] of Object.entries(snapshot.choices || {}))
      if (choice.accountBinding) accountBindings.set(`${snapshot.id}\0${provider}`, choice.accountBinding);
    const catalog = buildComputerCatalog(discovered);
    const local = localIdentity();
    const rootNodeId = contract?.rootNodeId || null;
    const existing = rootNodeId ? host.list().find(node => node.nodeId === rootNodeId) : null;
    if (rootNodeId && !existing) throw refusal('FLEET_V5_WORKER_UNKNOWN', 'The requested existing worker is not in this tree.');
    const auto = isAutomatic || Boolean(options?.automaticModelSelection);
    const modelPolicy = String(contract?.modelPolicy || '').trim().toLowerCase();
    const isLocalOnly = modelPolicy === 'local' || modelPolicy === 'turbo';
    const isMixed = modelPolicy === 'mixed';
    const rawRequestedProvider = contract?.provider ?? contract?.configuration?.provider;
    const rawRequestedModel = contract?.model ?? contract?.configuration?.model;
    const requestedProvider = isLocalOnly
      ? (rawRequestedProvider && rawRequestedProvider !== 'local' ? rawRequestedProvider : undefined)
      : (auto ? undefined : rawRequestedProvider);
    const requestedModel = isLocalOnly
      ? rawRequestedModel
      : (auto ? undefined : rawRequestedModel);
    const requestedComputer = contract?.computerId ?? contract?.configuration?.computerId;
    const choices = [];
    const bindingByCandidateId = new Map();
    const matchesRequestedComputer = computer => requestedComputer === undefined
      || computer.id === requestedComputer
      || (computer.id === local.computerId && PLACEHOLDER_LOCAL_IDS.has(requestedComputer))
      || (PLACEHOLDER_LOCAL_IDS.has(computer.id) && requestedComputer === local.computerId);
    for (const computer of catalog.computers) {
      if (!matchesRequestedComputer(computer)) continue;
      for (const [provider, choice] of Object.entries(computer.choices)) {
        if (computer.id === local.computerId && !providerAllowed(provider)) continue;
        if (requestedProvider !== undefined && provider !== requestedProvider) continue;
        for (const [key, row] of Object.entries(choice.rows)) {
          if (row.provider !== provider || !(key === provider && row.providerDefault || row.listed)) continue;
          const isModelApiRow = row.adapter === 'model-api';
          if (isLocalOnly) {
            if (!isModelApiRow || row.source !== 'local') continue;
          } else if (isModelApiRow) {
            const explicitModelApi = !auto && requestedProvider === provider;
            if (!isMixed && !explicitModelApi) continue;
          }
          if (requestedModel !== undefined && (row.listed ? row.model !== requestedModel : !row.passThrough)) continue;
          const selectedModel = !row.listed && requestedModel !== undefined ? requestedModel : undefined;
          const selectedRow = selectedModel === undefined ? row : { ...row, selectedModel };
          const requestedEffort = (auto || isModelApiRow) ? undefined : contract?.vendorEffort;
          if (requestedEffort !== undefined) {
            const effortWhy = models.effortRefusal(row, requestedEffort,
              row.listed ? `${provider}/${row.model}` : provider);
            if (effortWhy) continue;
          }
          const efforts = isModelApiRow ? [undefined]
            : (requestedEffort !== undefined ? [requestedEffort]
              : Array.isArray(row.efforts) ? [...new Set([undefined, ...row.efforts])] : [undefined]);
          for (const effort of efforts) {
            const configuration = configurationFor(computer, provider, selectedRow, effort, contract, options?.effortWidth || null);
            if (!configuration) continue;
            const suppliedBinding = provider === 'codex' ? accountBindings.get(`${computer.id}\0${provider}`) || null : null;
            // A binding to the set-aside default account does not bind a new candidate.
            const accountBinding = suppliedBinding && providerDefaultSetAside
              && suppliedBinding.account === storedDefault?.account ? null : suppliedBinding;
            if (rootNodeId && (computer.id !== local.computerId
                || !['paused', 'stopped'].includes(existing.state) || existing.turn === 'running'
                || ['provider', 'model', 'effort'].some(field => Object.hasOwn(existing.pending || {}, field))
                || existing.parentNodeId !== null || existing.provider !== provider
                || existing.role !== configuration.rootRole
                || (existing.model ?? '') !== (selectedRow.listed ? selectedRow.model : selectedRow.selectedModel ?? '')
                || (existing.effort ?? null) !== (effort ?? null) || (existing.queue?.length || 0) > 0
                || activeJob(existing.nodeId))) continue;
            if (!supplyPolicy({ contract, computer, provider, row: selectedRow, effort, configuration })) continue;
            const policy = candidatePolicy({ contract, computer, provider, row: selectedRow, effort, configuration });
            const hasNativeRoute = computer.id === local.computerId && computer.runtimeRevision === local.runtimeRevision;
            const accountWhy = accountModelRefusal(rootNodeId, configuration, accountBinding, presentedAccounts);
            const boundAccount = accountBinding?.account
              || (rootNodeId && existing?.accountRoute?.provider === provider ? existing.accountRoute.account : null);
            const presentedWhy = isModelApiRow ? null
              : require('./fleet-tree-width').presentedModelRefusal(presentedAccounts, provider, configuration.model,
                boundAccount ? { account: boundAccount } : undefined);
            const eligibility = !hasNativeRoute ? { eligible: false, reason: 'No native preparation route exists for this computer.' }
              : accountWhy ? { eligible: false, reason: accountWhy }
              : presentedWhy ? { eligible: false, reason: presentedWhy }
              : policy === false ? { eligible: false, reason: 'Candidate policy refused this setup.' }
              : policy && typeof policy === 'object' ? policy : { eligible: true };
            const id = accountBinding ? managedCandidateKey(accountBinding, configuration) : candidateKey(configuration);
            if (accountBinding) bindingByCandidateId.set(id, accountBinding);
            choices.push(Object.freeze({
              candidateId: id,
              configuration,
              eligible: eligibility.eligible !== false,
              ...(eligibility.reason ? { reason: String(eligibility.reason) } : {}),
            }));
          }
        }
      }
    }
    const eligible = new Map(choices.map(candidate => [candidate.candidateId, candidate.eligible]));
    const observations = observe ? await readObservations({ contract, candidates: choices, source: observationSource ?? contract }) ?? [] : [];
    if (!Array.isArray(observations)) throw refusal('FLEET_V5_OBSERVATIONS_INVALID', 'Outcome observations must be supplied as an array.');
    const selectedDefault = controlState(tree)?.fleetControl.accountDefaults?.codex;
    const baselineMatches = selectedDefault?.provider === 'codex' && selectedDefault.admission === 'ordinary-work'
      && typeof selectedDefault.account === 'string' && typeof selectedDefault.model === 'string'
      ? choices.filter(candidate => candidate.eligible && candidate.configuration.provider === 'codex'
        && candidate.configuration.model === selectedDefault.model
        && (candidate.configuration.vendorEffort ?? null) === (selectedDefault.effort ?? null)
        && bindingByCandidateId.get(candidate.candidateId)?.account === selectedDefault.account) : [];
    const { selectEconomicalBaseline } = require('./fleet-v5-selector');
    let baselineCandidateId = baselineMatches.length === 1 ? baselineMatches[0].candidateId : null;
    if (auto || !baselineCandidateId) {
      const economical = selectEconomicalBaseline(choices.filter(candidate => candidate.eligible));
      if (economical) baselineCandidateId = economical;
    }
    const result = Object.freeze({
      // Said plainly, so a lead reading options sees why a stored default is not in force now.
      ...(providerDefaultSetAside ? { providerDefaults: Object.freeze([Object.freeze({ ...providerDefaultSetAside })]) } : {}),
      candidates: Object.freeze(choices.map(candidate => Object.freeze({
        id: candidate.candidateId,
        configuration: candidate.configuration,
        supply: Object.freeze({ computerId: candidate.configuration.computerId,
          runtimeRevision: candidate.configuration.runtimeRevision }),
        ...(candidate.candidateId === baselineCandidateId ? { baseline: true } : {}),
        ...(candidate.reason ? { reason: candidate.reason } : {}),
      }))),
      observations: Object.freeze([...observations]),
      ...(baselineCandidateId ? { baselineCandidateId } : {}),
      eligible(candidate) { return eligible.get(candidate?.id) === true; },
    });
    return { result, bindingByCandidateId };
  }

  async function candidates({ contract, observationSource, automaticModelSelection, effortWidth = null } = {}) {
    return (await collectCandidates(contract, observationSource, true, { automaticModelSelection, effortWidth })).result;
  }

  async function apply({ configuration, contract, candidateId, contractId, workspaceRoot, effortWidth = null } = {}) {
    assertSupportedSetup(contract, configuration);
    if (typeof ready === 'function') await ready();
    else if (ready) await ready;
    if (typeof refresh === 'function') await refresh();
    // Preparation revalidates supply; it never re-enters evidence collection.
    const { result: available, bindingByCandidateId } = await collectCandidates(contract, undefined, false, { effortWidth });
    const selected = available.candidates.find(candidate => candidate.id === candidateId);
    if (!selected || available.eligible(selected) !== true) throw refusal('FLEET_V5_CANDIDATE_STALE', 'The selected candidate is no longer available under current discovery and setup policy.');
    if (configuration && JSON.stringify(configuration) !== JSON.stringify(selected.configuration)) {
      throw refusal('FLEET_V5_CONFIGURATION_STALE', 'The selected configuration differs from the current candidate.');
    }
    const currentBinding = bindingByCandidateId.get(selected.id) || null;
    const picked = selected.configuration;
    const effectiveWorkforce = picked.workforce;
    const resolved = resolveComputerRequest(buildComputerCatalog(await snapshots()), {
      computerId: picked.computerId,
      provider: picked.provider,
      ...(Object.hasOwn(picked, 'model') ? { model: picked.model } : {}),
      ...(Object.hasOwn(picked, 'vendorEffort') ? { effort: picked.vendorEffort } : {}),
    });
    if (resolved.runtimeRevision !== picked.runtimeRevision) {
      throw refusal('FLEET_V5_CONFIGURATION_STALE', 'The computer runtime changed during resolution; no worker was prepared.');
    }
    const brief = contract?.objective;
    if (typeof brief !== 'string' || !brief.trim()) throw refusal('FLEET_V5_CONTRACT_INVALID', 'A non-empty contract assignment is required before worker preparation.');
    if (readContract && contractId && (await readContract({ contractId }))?.operation?.placementFenced === true)
      throw refusal('FLEET_V5_PLACEMENT_CANCELLED', 'The retained submission was cancelled before worker preparation.');
    let native;
    const preparedWorkspace = workspaceRoot ?? (contract?.scope && typeof contract.scope === 'object' ? contract.scope.folder : host.workspaceRoot);
    const rootNodeId = picked.rootNodeId;
    if (rootNodeId) {
      const existing = host.list().find(node => node.nodeId === rootNodeId);
      if (!existing || existing.parentNodeId !== null || !['paused', 'stopped'].includes(existing.state)
          || existing.turn === 'running' || ['provider', 'model', 'effort'].some(field => Object.hasOwn(existing.pending || {}, field))
          || existing.provider !== resolved.provider || (existing.model ?? '') !== (resolved.model ?? '')
          || !picked.roles?.includes(existing.role)
          || (Object.hasOwn(resolved.spawnArgs, 'effort') ? resolved.spawnArgs.effort : null) !== (existing.effort ?? null)
          || (existing.queue?.length || 0) > 0
          || activeJob(existing.nodeId)) {
        throw refusal('FLEET_V5_WORKER_INCOMPATIBLE', 'The requested existing worker is missing, active, busy, or has a different provider/model/effort; it was not changed.');
      }
      native = await host.prepareWorker({
        rootNodeId,
        parentSessionId: host.rootSessionId,
        workspaceRoot: preparedWorkspace,
        tier: resolved.spawnArgs.tier,
        provider: resolved.provider,
        ...(Object.hasOwn(resolved.spawnArgs, 'model') ? { model: resolved.spawnArgs.model } : {}),
        ...(Object.hasOwn(resolved.spawnArgs, 'effort') ? { effort: resolved.spawnArgs.effort } : {}),
        role: picked.rootRole,
        ...(effectiveWorkforce ? { objectiveRef: contractId, workforce: effectiveWorkforce } : {}),
      });
    } else {
      native = await host.prepareWorker({
        parentSessionId: host.rootSessionId,
        workspaceRoot: preparedWorkspace,
        tier: currentBinding ? 'codex' : resolved.spawnArgs.tier,
        provider: resolved.spawnArgs.provider,
        ...(Object.hasOwn(resolved.spawnArgs, 'model') ? { model: resolved.spawnArgs.model } : {}),
        ...(Object.hasOwn(resolved.spawnArgs, 'effort') ? { effort: resolved.spawnArgs.effort } : {}),
        ...(currentBinding ? { bindAccountModel: true, expectedAccount: currentBinding.account,
          expectedDefaultModel: currentBinding.defaultModel, expectedCatalogFingerprint: currentBinding.catalogFingerprint } : {}),
        ...(typeof contractId === 'string' && contractId ? { objectiveRef: contractId } : {}),
        ...(effectiveWorkforce ? { workforce: effectiveWorkforce } : {}),
        ...(contract?.resourceLimits ? { resourceLimits: contract.resourceLimits } : {}),
        brief,
        role: picked.rootRole,
        ...(contract?.requirements ? { requirements: contract.requirements } : {}),
        ...(contract?.tools ? { tools: contract.tools } : {}),
        ...(contract?.contractRole ? { contractRole: contract.contractRole } : {}),
      });
    }
    const expectedModel = rootNodeId ? existingModel(host, rootNodeId) : (resolved.model ?? '');
    if (!native?.nodeId || native.provider !== resolved.provider
        || (native.model ?? '') !== (expectedModel ?? '')
        || native.prepared !== true) {
      throw refusal('FLEET_V5_PREPARE_UNVERIFIED', 'Native Fleet did not confirm the requested worker identity and prepared state.');
    }
    return Object.freeze({ eligible: true, configuration: picked, nodeId: native.nodeId, prepared: true,
      nativeReceipt: native, productEffort: picked.productEffort ?? null, vendorEffort: picked.vendorEffort ?? null });
  }

  async function authorizeWorkspace(folder) {
    if (typeof ready === 'function') await ready();
    else if (ready) await ready;
    if (typeof refresh === 'function') await refresh();
    if (typeof authorizeNativeWorkspace === 'function') return authorizeNativeWorkspace(folder);
    if (typeof folder !== 'string' || !require('node:path').isAbsolute(folder) || folder !== host.workspaceRoot) return null;
    try {
      if (fs.realpathSync(folder) !== folder) return null;
    } catch { return null; }
    return folder;
  }

  return Object.freeze({ candidates, apply, authorizeWorkspace, localComputerId: () => localIdentity().computerId });
}

function existingModel(host, nodeId) {
  return host.list().find(node => node.nodeId === nodeId)?.model ?? '';
}

module.exports = Object.freeze({ buildComputerCatalog, resolveComputerRequest, createFleetV5ComputerResolver, localComputerIdentity });
