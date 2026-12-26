'use strict';

// Native host workers use the shared tree and private Unix IPC. MCP itself
// remains stdio. No OpenShell identity, policy or credentials are fabricated.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

async function releaseGraphWorker({ nodeId, computerId, configuredComputerId, tree, control, rootSessionId }) {
  if (!computerId || typeof configuredComputerId !== 'function' || configuredComputerId() !== computerId)
    return { status: 'unknown', code: 'FLEET_V6_WORKER_ROUTE_UNKNOWN' };
  const member = tree.document.nodes.find(row => row.nodeId === nodeId);
  if (!member) return { status: 'released', evidence: 'worker-already-absent' };
  if (member.state === 'running' && member.turn === 'running') return { status: 'pending', code: 'FLEET_V6_WORKER_TURN_BUSY' };
  if (member.state === 'starting' || member.turn === 'waiting') return { status: 'pending', code: 'FLEET_V6_WORKER_TURN_NOT_QUIESCENT' };
  if (member.state !== 'running' || member.turn !== 'idle') return { status: 'unknown', code: 'FLEET_V6_WORKER_LIFECYCLE_UNKNOWN' };
  const current = await control.request({ action: 'read', view: 'compact' }, rootSessionId);
  if (!Number.isSafeInteger(current?.revision)) return { status: 'unknown', code: 'FLEET_V6_WORKER_CONTROL_REVISION_UNKNOWN' };
  const receipt = await control.request({ action: 'stop', nodeId, expectedRevision: current.revision }, rootSessionId);
  const stopped = receipt?.result;
  if (!Number.isSafeInteger(receipt?.revision) || stopped?.action !== 'stop-node' || stopped.stopped !== true
      || stopped.state !== 'stopped' || stopped.quiescent !== true)
    return { status: 'unknown', code: 'FLEET_V6_WORKER_QUIESCENCE_UNCONFIRMED' };
  const readback = await control.request({ action: 'read', view: 'full' }, rootSessionId);
  const controlWorker = readback?.workers?.find(row => row.nodeId === nodeId);
  const observedWorker = tree.document.nodes.find(row => row.nodeId === nodeId);
  if (controlWorker?.state !== 'stopped' || controlWorker?.turn !== 'none'
      || observedWorker?.state !== 'stopped' || observedWorker?.turn !== 'none')
    return { status: 'unknown', code: 'FLEET_V6_WORKER_QUIESCENCE_READBACK_UNKNOWN' };
  return { status: 'released', evidence: 'fleet-stop-quiescent-readback' };
}
// V6 graph admission counts the root's width with the host's own slot rule,
// so a stopped or finished idle worker never blocks a graph either.
// `lifted`: a graph whose request is on one of the three Auto choices is not bound by the saved tree width; its
// parts are admitted one by one against the computer and the request (openshell-agent-host.js computerAdmission).
function graphResourceSnapshot(host, document, graphWorkerIds = [], lifted = false) {
  const bounds = host.slotStatus();
  const use = host.slotUse({ parentNodeId: null, exclude: graphWorkerIds, ...(lifted ? { unlimited: true } : {}) });
  return { known: true, maxChildren: lifted ? Math.max(bounds.maxChildren, use.limit) : bounds.maxChildren, maxDepth: bounds.maxDepth, parentDepth: 0,
    outsideOccupants: use.used,
    unknownOccupants: document.nodes.filter(node => !node.nodeId || !node.state).length,
    retainedNodes: document.nodes.length,
    maxNodes: require('./openshell-agent-host').MAX_NODES };
}
const shared = require('./openshell-agent-host');
const store = require('./openshell-tree-store');
const link = require('./openshell-tree-link');
const runtimeSocket = require('./fleet-runtime-socket');

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function refusal(code, message) { return Object.assign(new Error(message), { code }); }
function confinedTreeHost(host, config, authorizeWorkspace = null) {
  const workspace = host.workspaceRoot;
  const exactWorkspace = () => {
    let real;
    try { real = fs.realpathSync(workspace); } catch {
      throw refusal('HOST_WORKSPACE_UNAVAILABLE', 'The sealed host workspace is unavailable; no Standard worker was started.');
    }
    if (real !== workspace) {
      throw refusal('HOST_WORKSPACE_SYMLINK_REFUSED', 'The sealed host workspace changed to an alias; no Standard worker was started.');
    }
  };
  return Object.freeze({ ...host,
    confinedTreeSpawnVersion: 1,
    confinedTreeLifecycleVersion: 1,
    confinedContinuationControlVersion: 1,
    commandContinuationConfined: request => {
      exactWorkspace();
      if (request?.action !== 'set-node-continuation') throw refusal('TREE_CONTINUATION_CONTROL_REFUSED', 'This host control accepts only continuation over already assigned tree tasks.');
      return host.command(request);
    },
    confinedConfigurationControlVersion: 1,
    commandConfigurationConfined: request => {
      exactWorkspace();
      if (!['set-node-model', 'set-node-effort', 'set-node-role'].includes(request?.action)) {
        throw refusal('TREE_CONFIGURATION_CONTROL_REFUSED', 'This host control accepts only model, effort or role selection on the retained tree.');
      }
      return host.command(request);
    },
    confinedSpeedControlVersion: 1,
    commandSpeedConfined: request => {
      exactWorkspace();
      if (request?.action !== 'set-node-speed') throw refusal('TREE_SPEED_CONTROL_REFUSED', 'The speed control accepts only a speed selection.');
      return host.command(request);
    },
    spawnConfined: request => {
      exactWorkspace();
      if (request?.workspaceRoot !== workspace || request.research !== undefined) {
        throw refusal('TREE_DELEGATION_REFUSED', 'A Standard host worker must stay in its sealed workspace.');
      }
      return host.spawn(request);
    },
    ...(typeof host.prepareWorker === 'function' ? { prepareWorker: async request => {
      exactWorkspace();
      const authorized = request?.workspaceRoot === workspace || typeof authorizeWorkspace === 'function'
        && await authorizeWorkspace(request?.workspaceRoot) === request?.workspaceRoot;
      if (!authorized || request.research !== undefined) {
        throw refusal('TREE_DELEGATION_REFUSED', 'A prepared Standard worker must stay in its sealed workspace.');
      }
      return host.prepareWorker(request);
    } } : {}),
    commandConfined: request => {
      exactWorkspace();
      if (!['resume-node', 'fresh-start-existing-node'].includes(request?.action)) {
        throw refusal('TREE_DELEGATION_REFUSED', 'A Standard host worker may resume or restart only through its tree.');
      }
      return host.command(request);
    },
  });
}
// Global host mode seals the account home as the workspace. Workers then start
// in the folder the lead works in (this server's working folder) when that is
// inside the home and outside its hidden entries; otherwise in the workspace.
function workerFolder(config, cwd = process.cwd(), env = process.env) {
  const fleetV2 = config.profile === 'fleetV2' && config.setupKind !== 'plugin';
  const inherited = fleetV2 && config.fleetV2Security === 'inherited-environment';
  const defaultFolder = inherited ? fs.realpathSync(cwd) : (() => {
    let home, real;
    try { home = fs.realpathSync(require('node:os').userInfo().homedir); real = fs.realpathSync(cwd); }
    catch { return config.workspace; }
    if (config.workspace !== home || real === home) return config.workspace;
    const boundary = require('./workspace-boundary');
    return boundary.containedBy(home, real) && !boundary.hiddenUnderHome(home, real) ? real : config.workspace;
  })();
  const requested = env.TOOLSENABLED_FLEET_WORKSPACE;
  if (requested !== undefined) {
    if (!fleetV2 || typeof requested !== 'string' || !path.isAbsolute(requested) || requested.includes('\0'))
      throw refusal('FLEET_WORKSPACE_INVALID', 'The internal worker workspace must be an absolute Fleet V5 folder.');
    let real;
    try { real = fs.realpathSync(requested); } catch { throw refusal('FLEET_WORKSPACE_UNAVAILABLE', 'The internal worker workspace is unavailable.'); }
    if (real !== path.resolve(requested) || !fs.statSync(real).isDirectory())
      throw refusal('FLEET_WORKSPACE_INVALID', 'The internal worker workspace must be a canonical directory.');
    if (inherited) {
      if (real !== defaultFolder) throw refusal('FLEET_WORKSPACE_REFUSED', 'Inherited-environment workers must remain in their established workspace.');
      return real;
    }
    const scope = require('./fleet-folder-scope').normalize(config.fleetV2Scope);
    const within = roots => roots.some(root => {
      const relative = path.relative(root, real);
      return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
    if (!within(scope.readRoots) || !within(scope.writeRoots))
      throw refusal('FLEET_WORKSPACE_REFUSED', 'The worker workspace is outside the saved Fleet read/write folder scope.');
    return real;
  }
  if (inherited) return defaultFolder;
  return defaultFolder;
}
function context({ agentId, sessionId, roleId, surface, config, workspaceRoot }) {
  return Object.freeze({ agentId, agentSessionId: sessionId,
    agentPrincipal: Object.freeze({ kind: 'agent-session', sessionId, agentId, provider: 'host', ...(roleId ? { roleId } : {}) }),
    agentRole: surface ? require('./role-functions').normalizeFunctionPolicy({ functions: surface.names,
      requiresDirectUserAuthorization: surface.requiresDirectUserAuthorization === true })
      : Object.freeze({ functions: null, requiresDirectUserAuthorization: false }),
    workspaceRoots: Object.freeze([workspaceRoot || workerFolder(config)]) });
}
function workerToken(env, config) {
  const filename = env.TOOLSENABLED_HOST_LINK_TOKEN_FILE;
  if (typeof filename !== 'string' || !path.isAbsolute(filename)
      || !filename.startsWith(path.join(config.stateRoot, 'workers') + path.sep)
      || fs.realpathSync(filename) !== filename) throw refusal('HOST_WORKER_LINK_INVALID', 'A worker needs its own private link file under this host state.');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (process.platform === 'win32') {
      const checked = require('./windows-state-security').assertEntry(filename, false);
      if (checked.dev !== stat.dev || checked.ino !== stat.ino) throw refusal('HOST_WORKER_LINK_INVALID', 'The worker link file changed during validation.');
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024
        || (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
      throw refusal('HOST_WORKER_LINK_INVALID', 'The worker link file must be private and owned by you.');
    }
    const token = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw refusal('HOST_WORKER_LINK_INVALID', 'The worker link token is invalid.');
    return token;
  } finally { fs.closeSync(fd); }
}
function actionPermissions({ readSaved, readSavedForPrincipal } = {}) {
  require('./action-permission-profiles').installHost({
    readSaved: readSaved || (() => ({ v: 1, activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default', parentId: null, actions: { agentResume: 'automatic' } }] })),
    ...(readSavedForPrincipal ? { readSavedForPrincipal } : {}),
    isDirectUserTurn: () => false, hasInheritedUserPermission: () => false,
  });
}
function absentSocket(socketPath, env) {
  runtimeSocket.assertPrivateRuntimeSocketPath(socketPath, { env });
  try { fs.lstatSync(socketPath); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  // Even an owned stale socket is retained. A fresh random basename per root
  // startup makes recovery possible without the shared link's stale unlink.
  throw refusal('HOST_WORKER_SOCKET_UNSAFE', 'The worker socket path already exists; it was preserved. Retry to select a fresh private socket name.');
}
function scopedHostPreparation(host, { ready, scopeRefresh } = {}) {
  if (typeof host?.prepareWorker !== 'function') return undefined;
  return async request => {
    await ready;
    if (scopeRefresh) await scopeRefresh.refresh();
    return host.prepareWorker(request);
  };
}
function startHostAgentMode({ config, actor, treeKey = null, allowNamedTree = false, enableRoleControl = false, env = process.env, listen = true, controlAttribution = () => null,
  fleetV5Capabilities = null,
  installTreeSpawnHost = require('./tree-host-registry').installTreeSpawnHost,
  createHost = shared.createOpenShellAgentHost,
  createLauncher = options => require('./host-worker-session').createHostWorkerLauncher(options),
  socketName = () => `${crypto.randomBytes(6).toString('hex')}.sock`,
  sampleResources = null,
} = {}) {
  if (config?.mode !== 'host' || config.workers !== true) return null;
  if (typeof enableRoleControl !== 'boolean') throw refusal('HOST_ROLE_CONTROL_INVALID', 'Role control must be an explicit boolean startup selection.');
  if (enableRoleControl && (env.TOOLSENABLED_HOST_NODE || env.TOOLSENABLED_HOST_TREE_SOCKET || env.TOOLSENABLED_HOST_SESSION)) {
    throw refusal('HOST_ROLE_CONTROL_ROOT_REQUIRED', 'The explicit role-control option belongs only to the owner root startup, never a worker-linked invocation.');
  }
  if (env.TOOLSENABLED_RUNTIME_MODE !== 'host') throw refusal('HOST_WORKERS_DISABLED', 'Host mode must be selected explicitly.');
  const inheritedEnvironment = config.profile === 'fleetV2' && config.setupKind !== 'plugin' && config.fleetV2Security === 'inherited-environment';
  const clean = inheritedEnvironment ? { ...env } : Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'OPENSHELL_SANDBOX' && !name.startsWith('TOOLSENABLED_OPENSHELL_')));
  clean.TOOLSENABLED_HOST_WORKERS = '1';
  if (clean.TOOLSENABLED_HOST_NODE || clean.TOOLSENABLED_HOST_TREE_SOCKET) {
    const nodeId = clean.TOOLSENABLED_HOST_NODE;
    const sessionId = clean.TOOLSENABLED_HOST_SESSION;
    const socketPath = clean.TOOLSENABLED_HOST_TREE_SOCKET;
    if (!ID.test(nodeId || '') || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
        || typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) {
      throw refusal('HOST_WORKER_LINK_INVALID', 'A host worker needs its bound node, session and Unix socket.');
    }
    const token = workerToken(clean, config);
    const host = shared.createOpenShellTreeClient({ socketPath, token, sessionId, ledgerContinuationVersion: 1 });
    const names = String(clean.TOOLSENABLED_TOOL_ALLOWLIST || '').split(',').filter(Boolean);
    if (!names.length) throw refusal('HOST_WORKER_LINK_INVALID', 'A host worker needs its narrowed tool list.');
    const roleId = clean.TOOLSENABLED_HOST_ROLE || null;
    const surface = { names, requiresDirectUserAuthorization: clean.TOOLSENABLED_HOST_DIRECT_ONLY === '1' };
    const workerHost = clean.TOOLSENABLED_FLEET_PROFILE === 'fleetV2' && config.setupKind !== 'plugin'
      // Fleet's task composition carries the complete manual on every managed
      // worker turn. Do not also put it in MCP instructions: clients can copy
      // those instructions into every discovered tool description.
      ? { ...host, fleetControlVersion: 1, workerManualInTask: true } : host;
    const confined = confinedTreeHost(workerHost, config);
    installTreeSpawnHost(confined);
    let permissionProfiles = { v: 1, activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default', parentId: null, actions: { agentResume: 'automatic' } }] };
    const resolvePermissionProfiles = async () => {
      const result = await host.fileAccess();
      if (result?.nodeId !== nodeId || result?.sessionId !== sessionId) throw refusal('HOST_WORKER_LINK_INVALID', 'Permission profiles belong to another session.');
      permissionProfiles = require('./action-permission-profiles').normalize(result.permissionProfiles);
      return permissionProfiles;
    };
    actionPermissions(clean.TOOLSENABLED_FLEET_PROFILE === 'fleetV2' ? { readSaved: () => permissionProfiles } : {});
    const resolveAmbientAccess = async () => {
      const result = await host.fileAccess();
      if (result?.nodeId !== nodeId || result?.sessionId !== sessionId) throw refusal('HOST_WORKER_LINK_INVALID', 'Ambient file authority belongs to another session.');
      return result.fleetV2Security === 'inherited-environment';
    };
    const resolveFolderScope = async () => {
      const result = await host.fileAccess();
      if (result?.nodeId !== nodeId || result?.sessionId !== sessionId)
        throw refusal('HOST_WORKER_LINK_INVALID', 'The folder scope belongs to a different worker session.');
      return require('./fleet-folder-scope').normalize(result.folderScope);
    };
    const resolveFileTask = async () => {
      const result = await host.fileAccess();
      if (result?.nodeId !== nodeId || result?.sessionId !== sessionId)
        throw refusal('HOST_WORKER_LINK_INVALID', 'The file task belongs to a different worker session.');
      return result.fileTask ? { nodeId, sessionId, ownerId: result.fileTask.ownerId, taskRevision: result.fileTask.taskRevision } : null;
    };
    const inheritedFileAccess = async () => {
      const cap = Number(clean.TOOLSENABLED_LEVEL_CAP);
      if ([1, 2, 3].includes(cap)) return false;
      const result = await host.fileAccess();
      if (result?.nodeId !== nodeId || result?.sessionId !== sessionId) {
        throw refusal('HOST_WORKER_LINK_INVALID', 'The file-access handoff belongs to a different worker session.');
      }
      return result.unrestricted === true;
    };
    return Object.freeze({ host: confined, context: Object.freeze({
      ...context({ agentId: nodeId, sessionId, roleId, surface, config }),
      inheritedFileAccess, ...(config.generation >= 5 ? { resolveFileTask } : {}), ...(clean.TOOLSENABLED_FLEET_PROFILE === 'fleetV2' ? { ...(config.fleetV2Security === 'inherited-environment' ? { resolveAmbientAccess } : { resolveFolderScope }), resolvePermissionProfiles } : {}) }),
      ready: Promise.resolve(), close: async () => {} });
  }
  const agentId = actor && ID.test(actor) ? actor : 'host-owner';
  const leadAgent = actor ? require('./agents/registry').activeRegistry().get(actor) : null;
  const root = { agentId, actor: actor || null, displayName: leadAgent ? leadAgent.name : 'Lead' };
  const rootSessionId = `host-root-${crypto.randomUUID()}`;
  const name = socketName();
  if (typeof name !== 'string' || !/^[a-z0-9_-]{1,16}\.sock$/.test(name)) {
    throw refusal('HOST_WORKER_SOCKET_UNSAFE', 'A host worker socket requires a bounded private basename.');
  }
  // Check the private short runtime location before acquiring durable tree
  // state; the socket itself never lives under the state-root pathname.
  runtimeSocket.runtimeSocketPath(path.join(config.stateRoot, 'workers', store.TREE_FOLDER, `${agentId}-32`, name),
    { env: clean, create: false });
  const tree = store.acquireTree({ stateRoot: path.join(config.stateRoot, 'workers'), baseKey: agentId, root, preferredKey: treeKey, allowNamedTree, storageFormat: config.treeStorage || 'json' });
  if (treeKey && tree.document.root?.displayName) root.displayName = tree.document.root.displayName;
  let socketPath;
  try { socketPath = runtimeSocket.runtimeSocketPath(path.join(tree.folder, name), { env: clean }); }
  catch (error) { tree.release(); throw error; }
  let host;
  let control;
  let accounts;
  let observability;
  let scopeRefresh;
  let resources;
  let currentFolderScope = config.fleetV2Scope;
  const fleetV2 = clean.TOOLSENABLED_FLEET_PROFILE === 'fleetV2' && config.setupKind !== 'plugin';
  const ambient = fleetV2 && config.fleetV2Security === 'inherited-environment';
  const interactions = require('./host-worker-interactions').createInteractionBroker();
  let interactionTerminal;
  let server;
  let ready;
  let cleaned;
  let folder;
  let ownedStateStore = null;
  let contractEvents = null;
  let routedEventRelay = null;
  let leadAlerts = null;
  let leadAlertPending = false;
  const scheduleLeadAlerts = () => {
    if (leadAlertPending || typeof leadAlerts?.reconcileLeadAlerts !== 'function') return;
    leadAlertPending = true;
    setImmediate(() => {
      leadAlertPending = false;
      const current = leadAlerts;
      if (typeof current?.reconcileLeadAlerts === 'function') current.reconcileLeadAlerts().catch(() => {});
      // The same commits and session ends can free a tree slot.
      if (typeof current?.admitWaiting === 'function') current.admitWaiting().catch(() => {});
    });
  };
  const cleanup = () => {
    if (!cleaned) cleaned = (async () => {
      try { if (resources) resources.close(); if (scopeRefresh) await scopeRefresh.close(); interactions.close(); if (interactionTerminal) await interactionTerminal.close(); if (host) await host.closeAll(); }
      finally {
        try { if (routedEventRelay) routedEventRelay.stop(); if (contractEvents) contractEvents.close(); }
        finally {
          try { if (server) await server.close(); }
          finally {
            try { if (ownedStateStore) ownedStateStore.close(); }
            finally { tree.release(); }
          }
        }
      }
    })();
    return cleaned;
  };
  try {
    absentSocket(socketPath, clean);
    folder = workerFolder(config, process.cwd(), clean);
    accounts = fleetV2 ? require('./fleet-v3-accounts').createAccountService({ env: clean }) : null;
    const nativeLauncher = createLauncher({ env: clean, config, workspaceRoot: folder, socketPath, interactionBroker: listen ? interactions : null, accountService: accounts });
    const configuredFootprint = config.customerResourceFootprint || config.resourceFootprint;
    const ownedFootprint = fleetV2 ? {
      ...(configuredFootprint && typeof configuredFootprint === 'object' ? configuredFootprint : {}),
      // The host-mode process is the verified TEHarness service root.  The sampler
      // follows only this PID's bounded descendants when an explicit cgroup
      // scope is unavailable; it never scans or falls through to root cgroups.
      mainPid: configuredFootprint?.mainPid ?? process.pid,
    } : null;
    if (fleetV2) resources = require('./fleet-v2-resources').createResourceGate({ rootSessionId,
      stateRoot: config.stateRoot || process.cwd(), maintenanceHoldFile: path.join(config.stateRoot || process.cwd(), 'admission-hold.json'),
      settings: () => require('./fleet-v2-resources').validatePolicy(tree.document.fleetControl?.resources || { mode: 'off' }),
      ...(typeof sampleResources === 'function' ? { sampleLocal: sampleResources } : {}),
      ownedFootprint });
    const launcher = resources ? {
      ...nativeLauncher,
      start(spec, launchOptions) {
        // Fleet retains the worker node across resumes and saves a new session ID for every launch.
        const jobId = tree.document.fleetControl?.tasks?.[spec.nodeId]?.lane || spec.nodeId;
        const tier = config.resourceTier || clean.TESI_RESOURCE_TIER || clean.TESI_RESOURCE_RUNTIME;
        // Max-Ship (the person's mode, stamped by the hosting application; fleet-request-facts.js isMaxShip) launches
        // on memory and disk readings without the processor and storage-wait holds (customer-resource-admission.js).
        const facts = require('./fleet-request-facts');
        const maxShip = facts.isMaxShip(facts.scopeOf(jobId), () => facts.hubFleetMode(config.stateRoot));
        return resources.start({ requestId: spec.sessionId, jobId, tier, ...(maxShip ? { maxShip: true } : {}),
          signal: launchOptions?.resourceSignal, onWaiting: launchOptions?.onResourceWait },
          () => nativeLauncher.start(spec, launchOptions));
      },
    } : nativeLauncher;
    // A plugin setup may limit subagents to some agent CLIs. The limit comes
    // from the saved setup, not from the OpenShell variables removed above.
    const limitsFor = saved => shared.rootLimits({ ...clean,
      ...(saved.providers ? { [shared.PROVIDERS_ENV]: saved.providers.join(',') } : {}),
      ...(saved.models ? { [shared.MODELS_ENV]: saved.models.join(',') } : {}) });
    // A plugin setup is re-read for each spawn, so changing providers or models
    // applies to this session; an unreadable file keeps this session's start.
    if (clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG && require('./fleet-v5-routing-transport').readRoutingConfig(clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG).treeKey !== tree.treeKey)
      throw refusal('FLEET_V5_ROUTING_CONFIG_INVALID', 'The routing broker belongs to a different Fleet tree.');
    const limits = config.setupKind === 'plugin'
      ? { limits: () => { const live = require('./host-runtime').currentPluginLimits();
        return limitsFor(live && live.workers ? live : config); } }
      : config.providers || config.models ? { limits: limitsFor(config) } : {};
    if (fleetV2) {
      const { produce } = require('./fleet-state-draft');
      if (tree.document.fleetControl && typeof tree.document.fleetControl === 'object') {
        tree.document.fleetControl = produce(tree.document.fleetControl, () => {});
      }
      if (tree.document.fleetMetrics && typeof tree.document.fleetMetrics === 'object') {
        tree.document.fleetMetrics = produce(tree.document.fleetMetrics, () => {});
      }
      observability = require('./fleet-v2-observability').createObservability({ document: tree.document, history: store.history(tree.treeFile), persist: (document, options) => store.saveTree(tree.treeFile, document, options), laneId: tree.document.treeKey });
    }
    async function quiesceAfterHold(event) {
      await host.notifyLane(event);
      if (!event?.noProgressHold || !control) return;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const current = await control.request({ action: 'read', nodeId: event.nodeId, view: 'full' }, rootSessionId);
          if (current.tasks?.[event.nodeId]?.lane !== event.laneId) return;
          const lane = await control.request({ action: 'lane-read', id: event.laneId, expectedRevision: current.revision }, rootSessionId);
          if (lane.state !== 'paused' || lane.attention?.kind !== 'no-progress-hold' || lane.attention.n !== event.n) return;
          await control.request({ action: 'pause', nodeId: event.nodeId, expectedRevision: current.revision }, rootSessionId);
          return;
        } catch (error) {
          if (!/STALE_REVISION/.test(String(error?.code || '')) || attempt === 1) return;
        }
      }
    }
    if (fleetV2) control = require('./fleet-v2-control').createFleetControl({
      maintenanceContract: contractId => leadAlerts?.lookup({contractId}),
      requireTaskRevision: require('./product-identity').transactionalGeneration(config.generation),
      recoveryVersion: config.generation === 6 ? 1 : 0, isClosing: () => host?.isClosing?.() === true,
      diagnosticRoot: config.stateRoot, scopedRevisions: require('./product-identity').transactionalGeneration(config.generation),
      // Open plain assignments continue at idle turn boundaries unless the
      // person turns it off for this hub (TOOLSENABLED_ASSIGNMENT_CONTINUATION=0).
      assignmentContinuation: clean.TOOLSENABLED_ASSIGNMENT_CONTINUATION !== '0',
      env: clean,
      document: tree.document, history: store.history(tree.treeFile), persist: (document, options) => store.saveTree(tree.treeFile, document, options), rootSessionId, resources, observability, accounts, onAsk: ask => host.notifyControlAsk(ask), onLane: event => quiesceAfterHold(event), wake: nodeId => host.laneWake(nodeId), inspect: () => host.list(), attribution: controlAttribution,
      command: request => host.command(request), stopSubtree: request => host.stopSubtree(request), slotStatus: () => host.slotStatus(), settings: (changes, options) => options?.import ? require('./fleet-v2-settings').importSettings(changes) : require('./fleet-v2-settings').set(changes),
      onCommitted: scheduleLeadAlerts,
    });
    host = createHost({ hubBudget: require('./fleet-hub-budget').createHubBudget(config.stateRoot + '.budget'), recoveryVersion: config.generation===6?1:0, fleetV2, ...(accounts ? { accountService: accounts } : {}), immutableReports: require('./product-identity').transactionalGeneration(config.generation), ...(ambient ? { fleetV2Security: 'inherited-environment' } : fleetV2 ? { folderScope: config.fleetV2Scope } : {}),
      ...(control ? { recordStopEvidence: control.recordStopEvidence, getAssignment: control.assignment, getRules: control.rulesFor, recordAssignment: control.ensureTask, controlRequest: control.request, laneTurn: control.laneTurn, scheduleTick: control.scheduleTick, pendingVerification: control.pendingVerification, finishVerification: control.finishVerification, getPermissionProfiles: control.permissionProfiles, statusIntroduction: observability.introduction, recordMetrics: observability.record } : {}), mode: 'host', enableRoleControl, rootSessionId, workspaceRoot: folder, env: clean, launcher, recordedTier: config.tier || 'unrestricted',
      unrestrictedFileRoot: config.setupKind !== 'plugin' && config.tier === 'unrestricted', ...limits,
      root, document: tree.document, history: store.history(tree.treeFile), persist: (document, options) => store.saveTree(tree.treeFile, document, options), nodeFolder: tree.nodeFolder,
      codexEndpoint: () => null, onExecutionEnded: scheduleLeadAlerts, onSlotReleased: scheduleLeadAlerts });
    if (fleetV2 && !ambient) {
      const refresh = require('./fleet-v2-scope-refresh');
      scopeRefresh = refresh.createScopeRefresh({ initialScope: config.fleetV2Scope,
        read: () => refresh.readScope(config.stateRoot), update: async scope => { await host.updateFolderScope(scope); currentFolderScope = scope; },
        onError: async error => {
          for (const node of host.list()) if (['running', 'starting'].includes(node.state))
            await host.command({ action: 'pause-node', nodeId: node.nodeId, parentSessionId: rootSessionId }).catch(() => {});
          process.stderr.write(`[fleetV2] parent folder refresh refused: ${error.code || 'UNAVAILABLE'}\n`);
        } });
    }
    server = listen ? link.createTreeLinkServer({ socketPath, refuseExisting: true,
      handle: async (token, op, request) => { if (scopeRefresh) await scopeRefresh.refresh(); return host.handleLink(token, op, request); } }) : null;
    const preSettle = new Map(tree.document.nodes
      .filter(node => ['running', 'starting'].includes(node.state))
      .map(node => [node.nodeId, {
        state: node.state,
        turn: node.turn,
        pauseRequested: false,
        idleBoundary: node.state === 'running' && node.turn === 'idle' && node.lastTurn?.status === 'completed',
      }]));
    ready = store.settleLoadedTree(tree.document, {
      canRecoverAssignment: node => fleetV2 && control?.laneTurn({ nodeId: node.nodeId, phase: 'recoverable' })?.ready === true,
    }).then(async ended => {
      if (config.generation === 6 && control && typeof control.recordStopEvidence === 'function') {
        const recovery = require('./fleet-v6-owned-recovery');
        const unconfirmed = ended?.unconfirmed instanceof Set ? ended.unconfirmed : new Set();
        const stopBatch = [];
        const baseRevision = tree.document.fleetControl?.revision || 0;
        for (const node of tree.document.nodes) {
          if (!node.sessionId || !node.threadId || unconfirmed.has(node.nodeId)) continue;
          const snap = recovery.snapshot(tree.document, node.nodeId);
          if (!snap || recovery.currentStop(tree.document.fleetControl, snap)) continue;
          if (preSettle.has(node.nodeId)) {
            const preClose = preSettle.get(node.nodeId);
            const [event] = recovery.stopEvents(tree.document, [node.nodeId],
              { ...recovery.rootPrincipal(tree.document, rootSessionId), origin: 'native-host-close' },
              'host-close', 'The previous native tree host ended; startup confirmed worker process termination.',
              baseRevision, 'confirmed');
            stopBatch.push({ ...event, preClose });
          } else if (node.state === 'stopped' && node.turn === 'none' && !node.process && node.stoppedReason === 'server-ended') {
            const idleBoundary = node.lastTurn?.status === 'completed';
            const [event] = recovery.stopEvents(tree.document, [node.nodeId],
              { ...recovery.rootPrincipal(tree.document, rootSessionId), origin: 'native-host-close' },
              'host-close', 'Retained server-ended worker launch verified quiescent on startup.',
              baseRevision, 'confirmed');
            stopBatch.push({ ...event, preClose: { state: 'running', turn: idleBoundary ? 'idle' : 'running', pauseRequested: false, idleBoundary } });
          } else if (node.state === 'failed' && node.turn === 'none' && !node.process
              && node.error?.code && node.error.code !== 'FLEET_QUIESCENCE_UNPROVEN') {
            const [event] = recovery.stopEvents(tree.document, [node.nodeId],
              recovery.rootPrincipal(tree.document, rootSessionId),
              'worker-exit', `Retained exited worker session (${node.error.code}) verified quiescent on startup.`,
              baseRevision, 'confirmed');
            stopBatch.push(event);
          }
        }
        if (stopBatch.length) await control.recordStopEvidence(stopBatch);
      }
      store.saveTree(tree.treeFile, tree.document);
      if (server) {
        interactionTerminal = await require('./host-interaction-terminal').startInteractionTerminal({
          stateRoot: config.stateRoot, broker: interactions, env: clean });
        absentSocket(socketPath, clean);
        await server.listen();
      }
      if (fleetV2 && host && typeof host.checkWorkers === 'function') {
        setImmediate(() => { if (!cleaned) host.checkWorkers().catch(() => {}); });
      }
    }).catch(async error => { await cleanup(); throw error; });
  } catch (error) {
    tree.release();
    cleanup().catch(() => {});
    throw error;
  }
  // A failed private link never silently starts a worker with broken routing.
  ready.catch(() => {});
  const prepareReady = async () => { await ready; if (scopeRefresh) await scopeRefresh.refresh(); };
  const authorizeContractWorkspace = async target => {
    await prepareReady();
    if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) return null;
    let physical;
    try { physical = fs.realpathSync(target); } catch { return null; }
    if (physical !== path.resolve(target)) return null;
    // A registered TEHarness release, or any folder inside one, is never a worker workspace (also in ambient mode).
    if (require('./sealed-release-guard').insideSealedRelease(physical, { stateRoot: config.stateRoot, env: clean })) return null;
    if (ambient) return fs.statSync(physical).isDirectory() ? physical : null;
    let scope;
    try { scope = require('./fleet-folder-scope').normalize(currentFolderScope); } catch { return null; }
    const contained = roots => roots.some(root => {
      const relative = path.relative(root, physical);
      return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
    return contained(scope.readRoots) && contained(scope.writeRoots) ? physical : null;
  };
  const scopedPrepareWorker = scopedHostPreparation(host, { ready, scopeRefresh });
  const resolverHost = scopedPrepareWorker ? Object.freeze({ ...host, prepareWorker: scopedPrepareWorker }) : host;
  let nativeContracts;
  let capabilities = fleetV5Capabilities;
  if (!capabilities && control && scopedPrepareWorker) {
    try {
      const computers = require('./fleet-v5-computers');
      if (typeof computers.createFleetV5ComputerResolver === 'function') {
        capabilities = computers.createFleetV5ComputerResolver({ env: clean, accounts, tree: tree.document,
          ...(clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG ? { computerId: require('./fleet-v5-routing-transport').readRoutingConfig(clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG).computerId }
            : clean.TOOLSENABLED_COMPUTERS_CONFIG && fs.existsSync(clean.TOOLSENABLED_COMPUTERS_CONFIG)
              ? { computerId: require('./fleet-computer-registry').readRegistryFile(clean.TOOLSENABLED_COMPUTERS_CONFIG).localComputerId } : {}),
          host: resolverHost, rootSessionId, ready: prepareReady,
          readContract: selector => nativeContracts.lookup(selector),
          ...(config.generation === 6 ? { readObservations: request => nativeContracts.readSelectionObservations(request) } : {}),
          authorizeWorkspace: authorizeContractWorkspace });
      }
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND' || !String(error.message).includes("'./fleet-v5-computers'")) throw error;
    }
  }
  if (config.generation === 6 && control && capabilities) {
    const leadEvents = require('./fleet-v6-contract-events');
    contractEvents = leadEvents.openContractEventLog({ file: path.join(tree.folder, 'contract-events.jsonl') });
    leadEvents.bindActiveLog(contractEvents);
  }
  const stallMs = (raw, fallback) => {
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return fallback;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed <= 30 * 24 * 60 * 60 * 1000 ? parsed : fallback;
  };
  const resolveHostStateStore = () => {
    const stateStore = require('./state-store');
    if (ownedStateStore) return ownedStateStore;
    const envPath = typeof clean.TOOLSENABLED_STATE_PATH === 'string' && clean.TOOLSENABLED_STATE_PATH.trim()
      ? clean.TOOLSENABLED_STATE_PATH.trim() : undefined;
    const processPath = typeof process.env.TOOLSENABLED_STATE_PATH === 'string' && process.env.TOOLSENABLED_STATE_PATH.trim()
      ? process.env.TOOLSENABLED_STATE_PATH.trim() : undefined;
    const processStateRoot = typeof process.env.TOOLSENABLED_STATE_ROOT === 'string' && process.env.TOOLSENABLED_STATE_ROOT.trim()
      ? process.env.TOOLSENABLED_STATE_ROOT.trim() : undefined;
    if (envPath && envPath !== processPath) {
      ownedStateStore = stateStore.createStateStore({ file: envPath, parsedMaxRows: 16384, parsedMaxChars: Math.min(96 * 1024 * 1024, Math.max(24 * 1024 * 1024, Math.floor(require('node:os').totalmem() / 128))) });
      ownedStateStore.ensureOpen();
      return ownedStateStore;
    }
    if (!processPath && !processStateRoot && config.stateRoot) {
      ownedStateStore = stateStore.createStateStore({ file: path.join(config.stateRoot, 'capability', 'state', 'toolsenabled.sqlite3'), parsedMaxRows: 16384, parsedMaxChars: Math.min(96 * 1024 * 1024, Math.max(24 * 1024 * 1024, Math.floor(require('node:os').totalmem() / 128))) });
      ownedStateStore.ensureOpen();
      return ownedStateStore;
    }
    return stateStore.getStateStore();
  };
  const leadEventDefaults = require('./fleet-v6-contract-events');
  nativeContracts = control && capabilities ? require('./fleet-v5-contracts').createFleetV5Contracts({
    generation: config.generation, store: resolveHostStateStore(), contractEvents, warmReviewProofs: true,
    askOpenThresholdMs: stallMs(clean.FLEET_V6_ASK_OPEN_MS, leadEventDefaults.DEFAULT_ASK_OPEN_MS),
    idleProgressThresholdMs: stallMs(clean.FLEET_V6_IDLE_PROGRESS_MS, leadEventDefaults.DEFAULT_IDLE_PROGRESS_MS),
    control: { request: async (request, context) => { await ready; if (scopeRefresh) await scopeRefresh.refresh(); return control.request(request, rootSessionId, context); },
      inspectionCurrent: (snapshot, nodeId) => control.inspectionCurrent(snapshot, nodeId) },
    authorizeWorkspace: authorizeContractWorkspace,
    roleLookup: roleId => require('./fleet-v6-task-permissions').lookupRole(roleId, clean),
    capabilities,
    // Root width for automatic admission of capacity-waiting submits.
    capacity: async (options = null) => {
      await ready;
      return typeof host.slotUse === 'function'
        ? host.slotUse({ parentNodeId: null, ...(options?.unlimited ? { unlimited: true } : {}), ...(options?.maxShip ? { maxShip: true } : {}) }) : null;
    },
    // The request's facts for the turn behind a lead's connection (fleet-request-facts.js): code puts the choice on
    // the job. The key is the verified local process of the connection, never a tool argument.
    requestFacts: caller => require('./fleet-request-facts').readRequestFacts({ stateRoot: config.stateRoot,
      peerPid: require('./fleet-v6-owned-recovery').principal(caller)?.nativePeer?.pid }),
    // This hub's own native identity, the same values fleet-v6-graphs receives: it is what an
    // owner context must be bound to before a carried owner or an adoption is accepted.
    identity: { generation: config.generation, stateRoot: config.stateRoot, actor: root.actor, treeKey: tree.treeKey },
    admissionPreview: async record => { await ready; return typeof host.previewAdmission === 'function' ? host.previewAdmission(record.contractId) : null; },
    listWorkers: async () => { await ready; if (scopeRefresh) await scopeRefresh.refresh();
      // Cancellation reconciliation needs the same complete native diagnostic
      // inventory as control reads, including launch identity and startup errors.
      const nodesById = new Map(tree.document.nodes.map(node => [node.nodeId, node]));
      return host.list().map(worker => {
        const membership = nodesById.get(worker.nodeId)?.workforceMembership;
        return membership ? { ...worker, workforceMembership: structuredClone(membership) } : worker;
      }); }
  }) : null;
  leadAlerts = nativeContracts;
  // Two ways to reach other computers. A broker Hub (TOOLSENABLED_CONTRACT_ROUTING_CONFIG)
  // introduces enrolled peers; a computer registry (TOOLSENABLED_COMPUTERS_CONFIG) names
  // them directly with their own measurement and dispatch transports. A registry also
  // supplies the placement step, so a contract that names no computer is placed in code.
  const computersConfig = clean.TOOLSENABLED_COMPUTERS_CONFIG;
  const fleetV5Contracts = nativeContracts && clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG
    ? require('./fleet-v5-contract-routing').createContractRouter({ local: nativeContracts,
      store: resolveHostStateStore(), treeKey: tree.treeKey,
      computerId: require('./fleet-v5-routing-transport').readRoutingConfig(clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG).computerId,
      transport: require('./fleet-v5-routing-transport').createRoutingTransport({ configFile: clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG }) })
    : nativeContracts && computersConfig
      ? (() => {
        const registryModule = require('./fleet-computer-registry');
        const resolveFallbackLocalId = () => (typeof capabilities?.localComputerId === 'function'
          ? capabilities.localComputerId()
          : require('./fleet-v5-computers').localComputerIdentity(clean).computerId);
        const readRegistry = () => {
          try {
            return registryModule.readRegistryFile(computersConfig);
          } catch (err) {
            const fallbackLocalId = resolveFallbackLocalId();
            if (err && err.code === 'ENOENT' && typeof fallbackLocalId === 'string' && fallbackLocalId) {
              return registryModule.normalizeRegistry({
                version: 1,
                localComputerId: fallbackLocalId,
                computers: [{ computerId: fallbackLocalId, local: true, enrolled: true }],
              });
            }
            throw err;
          }
        };
        // This computer's own occupancy goes into its placement row, so a job spills to another workspace computer
        // while this one is full instead of queueing behind it.
        const transport = require('./fleet-computer-transport').createRegistryTransport({ readRegistry, env: clean, stateRoot: config.stateRoot,
          localAgents: async () => { await ready; return typeof host.computerUse === 'function' ? host.computerUse() : null; } });
        return require('./fleet-v5-contract-routing').createContractRouter({ local: nativeContracts,
          store: resolveHostStateStore(), treeKey: tree.treeKey, computerId: () => readRegistry().localComputerId, transport, workspaceRoot: folder,
          hubBudget: require('./fleet-hub-budget').createHubBudget(config.stateRoot + '.budget'),
          placement: require('./fleet-placement-step').createPlacementStep({ transport, readRegistry, workspaceRoot: folder }) });
      })()
      // D3. No registry: no router, no transport, no measurement and no probe — but the
      // submit still records where the work was placed and why, so "which computer ran
      // what" is answerable here exactly as it is with a registry.
      : nativeContracts
        ? require('./fleet-local-placement').withLocalPlacement(nativeContracts, {
          localComputerId: typeof capabilities?.localComputerId === 'function'
            ? () => capabilities.localComputerId()
            : () => require('./fleet-v5-computers').localComputerIdentity(clean).computerId })
        : nativeContracts;
  // Routed contract events (fleet-v5-contract-routing.js startEventRelay): only the one
  // long-lived hub process relays, opted in by FLEET_ROUTED_EVENT_RELAY=1 in its service
  // environment; CLI calls and attached lead servers never start remote waits.
  if (contractEvents && fleetV5Contracts !== nativeContracts && typeof fleetV5Contracts?.startEventRelay === 'function'
      && (clean.FLEET_ROUTED_EVENT_RELAY === '1' || (listen && clean.FLEET_ROUTED_EVENT_RELAY !== '0'))) {
    const only = typeof clean.FLEET_ROUTED_EVENT_RELAY_COMPUTERS === 'string' && clean.FLEET_ROUTED_EVENT_RELAY_COMPUTERS.trim()
      ? clean.FLEET_ROUTED_EVENT_RELAY_COMPUTERS.split(',').map(id => id.trim()).filter(Boolean) : null;
    routedEventRelay = fleetV5Contracts.startEventRelay({ contractEvents, computers: only,
      // hub-release 2026-11-19: a SYNCHRONOUS write to fd 2. The hub ends process.stdout after its ready line, and under
      // systemd stdout and stderr are one journal socket, so a later process.stderr.write fails with an asynchronous
      // EPIPE 'error' event that no try/catch sees: it killed the local hub (exit 1, silent) on every relay log line.
      log: row => { try { fs.writeSync(2, `[Fleet] routed-events ${JSON.stringify(row)}\n`); } catch { /* logging never stops the relay */ } } });
  }
  const fleetV6Graphs = config.generation === 6 && fleetV5Contracts ? require('./fleet-v6-graphs').createFleetV6Graphs({
    store: resolveHostStateStore(), nativeContracts: fleetV5Contracts,
    identity: { generation: config.generation, stateRoot: config.stateRoot, actor: root.actor, treeKey: tree.treeKey },
    workspaceRoot: folder,
    runtimeDirectory: clean.XDG_RUNTIME_DIR || null,
    // The computer this hub routes as: graph parts run here, where their guard runner and snapshots live.
    localComputerId: () => (clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG ? require('./fleet-v5-routing-transport').readRoutingConfig(clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG).computerId
      : clean.TOOLSENABLED_COMPUTERS_CONFIG && fs.existsSync(clean.TOOLSENABLED_COMPUTERS_CONFIG)
        ? require('./fleet-computer-registry').readRegistryFile(clean.TOOLSENABLED_COMPUTERS_CONFIG).localComputerId
        : (typeof capabilities?.localComputerId === 'function' ? capabilities.localComputerId() : null)),
    resourceSnapshot: async ({ graphWorkerIds = [], autoWidth = false } = {}) => {
      await ready;
      return graphResourceSnapshot(host, tree.document, graphWorkerIds, autoWidth === true);
    },
    releaseWorker: async ({ nodeId, computerId }) => {
      await ready;
      return releaseGraphWorker({ nodeId, computerId, configuredComputerId: capabilities.localComputerId, tree, control, rootSessionId });
    } }) : null;
  const gated = Object.freeze({ ...host,
    ...(control ? { fleetControlVersion: 1, fleetOrchestrator: true, fleetControl: async (request, sessionId, context) => { await ready; if (scopeRefresh) await scopeRefresh.refresh(); return control.request(request, sessionId, context); }, ...(typeof control.jobQuiescentToken === "function" ? { fleetWorkJobQuiescentToken: id => control.jobQuiescentToken(id) } : {}) } : {}),
    ...(fleetV5Contracts ? { fleetV5ContractsVersion: 1, fleetV5Contracts, ...(config.generation===6?{fleetV6RecoveryVersion:1}:{}) } : {}),
    ...(fleetV6Graphs ? { fleetV6GraphsVersion: 1, fleetV6Graphs } : {}),
    ...(nativeContracts ? {
      fleetWorkContractLookup: args => nativeContracts.lookup(args),
      ...(typeof nativeContracts.quiescentHeadProbe === 'function' ? { fleetWorkQuiescentHeadProbe: id => nativeContracts.quiescentHeadProbe(id) } : {}),
      ...(typeof nativeContracts.hasRetainedContractId === 'function' ? { fleetWorkHasRetainedContractId: id => nativeContracts.hasRetainedContractId(id) } : {}),
    } : {}),
    // D3. routingComputerId names the computer this host ROUTES as, so it stays tied to a
    // configured route. The local placement wrapper is not a route: it changes no
    // destination, so it must not make this host claim one (and must not read a registry
    // file that does not exist).
    ...(fleetV5Contracts !== nativeContracts && (clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG || computersConfig)
      ? { routingComputerId: clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG
        ? require('./fleet-v5-routing-transport').readRoutingConfig(clean.TOOLSENABLED_CONTRACT_ROUTING_CONFIG).computerId
        : require('./fleet-computer-registry').readRegistryFile(computersConfig).localComputerId } : {}),
    ...(host.accountModelBindingVersion === 1 && typeof host.accountModelCatalog === 'function'
      ? { accountModelBindingVersion: 1,
        accountModelCatalog: async () => { await ready; if (scopeRefresh) await scopeRefresh.refresh(); return host.accountModelCatalog(); } }
      : {}),
    spawn: async request => { await ready; if (scopeRefresh) await scopeRefresh.refresh(); return host.spawn(request); },
    ...(scopedPrepareWorker ? { prepareWorker: scopedPrepareWorker } : {}),
    command: async request => { await ready; if (scopeRefresh) await scopeRefresh.refresh(); return host.command(request); },
    wait: async request => { await ready; return host.wait(request); } });
  const confined = confinedTreeHost(gated, config, authorizeContractWorkspace);
  try { installTreeSpawnHost(confined); actionPermissions(control ? { readSavedForPrincipal: principal => principal.sessionId === rootSessionId ? { v: 1, activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default', parentId: null, actions: { agentResume: 'automatic' } }] } : control.permissionProfiles() } : {}); }
  catch (error) {
    ready.then(cleanup, cleanup).catch(() => {});
    tree.release();
    throw error;
  }
  let closed;
  const close = () => {
    if (!closed) closed = (async () => {
      await ready.catch(() => {});
      await cleanup();
    })();
    return closed;
  };
  return Object.freeze({ host: confined, context: Object.freeze({
    ...context({ agentId, sessionId: rootSessionId,
      roleId: host.root.roleId, surface: host.root.surface, config, workspaceRoot: host.workspaceRoot }),
    ...(ambient ? { resolveAmbientAccess: async () => { await ready; const live = require('./host-runtime').readHostConfig(config.stateRoot); return live.profile === 'fleetV2' && live.setupKind !== 'plugin' && live.fleetV2Security === 'inherited-environment'; } } : fleetV2 ? { resolveFolderScope: async () => { await ready; await scopeRefresh.refresh(); return require('./fleet-folder-scope').normalize(currentFolderScope); } } : {}),
      permissionSession: require('./permission-tier-policy').effectiveSession(host.root.level, config.tier)
  }), ready, close, treeKey: tree.treeKey, socketPath });
}
module.exports = { startHostAgentMode, workerFolder, scopedHostPreparation, releaseGraphWorker, graphResourceSnapshot };
