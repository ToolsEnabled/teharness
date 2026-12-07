'use strict';

// A lead's retained choice is metadata. Credentials remain in the existing
// account home; this module neither provisions nor refreshes nor copies them.
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
function refuse(code, message, reason) { throw Object.assign(new Error(message), { code, ...(reason ? { reason } : {}) }); }
const accountFailures = new WeakMap();
async function accountIO(subject, read) {
  try { return await read(); }
  catch (error) { accountFailures.set(error, subject); throw error; }
}
function accountVerificationFailure(error) {
  const subject = accountFailures.get(error) || 'account directory';
  if (error?.code === 'ENOENT')
    refuse(subject === 'account directory' ? 'FLEET_ACCOUNT_HOME_MISSING' : 'FLEET_ACCOUNT_FILE_MISSING',
      `The selected ${subject} is missing. Next: provision that directory or file through the existing account service.`, 'NOT_FOUND');
  if (['EACCES', 'EPERM'].includes(error?.code))
    refuse('FLEET_ACCOUNT_READ_DENIED', `The selected ${subject} is unreadable. Next: restore its owner and read permissions.`, 'READ_DENIED');
  if (['ENOTDIR', 'EISDIR', 'ELOOP'].includes(error?.code))
    refuse('FLEET_ACCOUNT_HOME_INVALID', `The selected ${subject} has an invalid file type or link path. Next: repair its directory and file layout.`, 'PATH_INVALID');
  if (error instanceof SyntaxError)
    refuse('FLEET_ACCOUNT_METADATA_INVALID', `The selected ${subject} contains invalid JSON. Next: repair it through the account service.`, 'INVALID_JSON');
  refuse('FLEET_ACCOUNT_UNVERIFIED', 'The existing account verification service failed. Next: check its identity/access integration; no credential details were retained.', 'ACCOUNT_VERIFICATION_FAILED');
}
async function classifyAccountHomeResolutionFailure(root, home, error) {
  if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
  const invalid = () => refuse('FLEET_ACCOUNT_HOME_INVALID',
    'The selected account home has an invalid path layout. Next: repair it through the existing account-home service.', 'PATH_INVALID');
  const alias = () => refuse('FLEET_ACCOUNT_HOME_INVALID',
    'The selected home crosses a link. Next: provision a verified canonical account home.', 'ACCOUNT_HOME_ALIAS');
  const missing = () => refuse('FLEET_ACCOUNT_HOME_MISSING',
    'The selected account directory is missing. Next: provision it through the existing account service.', 'NOT_FOUND');
  let canonicalRoot;
  try { canonicalRoot = await fs.realpath(root); }
  catch (rootError) { if (rootError?.code === 'ENOENT') return missing(); throw rootError; }
  if (canonicalRoot !== path.resolve(root)) return alias();
  let current = path.resolve(root);
  for (const segment of path.relative(current, path.resolve(home)).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (entryError) {
      if (entryError?.code === 'ENOENT') return missing();
      if (entryError?.code === 'ENOTDIR') return invalid();
      throw entryError;
    }
    if (stat.isSymbolicLink() || stat.isReparsePoint?.()) return alias();
    if (!stat.isDirectory()) return invalid();
  }
  return invalid();
}
const GRANT_FIELDS = ['account', 'email', 'workspaceId', 'creditAuthority', 'creditModels', 'grantedAt'];
function creditGrant(value, { account, email, workspaceId } = {}) {
  if (typeof account !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(account)
      || typeof email !== 'string' || typeof workspaceId !== 'string' || !workspaceId.trim()
      || !value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== GRANT_FIELDS.length || Object.keys(value).some(key => !GRANT_FIELDS.includes(key))
      || value.account !== account || typeof value.email !== 'string' || value.email !== email?.toLowerCase()
      || value.workspaceId !== workspaceId || !workspaceId
      || typeof value.creditAuthority !== 'string' || !value.creditAuthority.trim() || value.creditAuthority.length > 16384
      || !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/.test(value.creditAuthority)
      || typeof value.grantedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value.grantedAt) || !Number.isFinite(Date.parse(value.grantedAt))
      || !Array.isArray(value.creditModels) || !value.creditModels.length || value.creditModels.length > 100
      || value.creditModels.some(model => typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(model))
      || new Set(value.creditModels).size !== value.creditModels.length) return null;
  return { account, email: value.email, workspaceId, creditAuthority: value.creditAuthority,
    creditModels: [...value.creditModels].sort(), grantedAt: value.grantedAt };
}
function creditBalance(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return null;
  const balance = Number(value);
  return Number.isFinite(balance) && balance >= 0 ? balance : null;
}
function creditCompletionEvents(forward, codex) {
  if (!codex?.creditCompletion) return forward;
  const emit = typeof forward === 'function' ? forward : () => {};
  const completed = new Set();
  return event => {
    if (event?.type !== 'turn_completed' || !event.threadId || !event.turnId) return emit(event);
    const key = `${event.threadId}:${event.turnId}`;
    if (completed.has(key)) return;
    completed.add(key); if (completed.size > 128) completed.delete(completed.values().next().value);
    return Promise.resolve().then(() => codex.creditCompletion()).catch(() => ({
      ...codex.creditSpend(), balanceAtCompletion: null, completionStatus: 'unavailable'
    })).then(spend => emit({ ...event, creditSpend: spend }));
  };
}
const custodyErrors = new WeakSet();
function custodyUnavailable(reason, message) {
  const error = Object.assign(new Error(message), { code: 'FLEET_ACCOUNT_CUSTODY_UNAVAILABLE', reason });
  custodyErrors.add(error);
  throw error;
}
function rethrowCustody(error) {
  // Only our own diagnostics are safe to forward; arbitrary adapter errors can
  // contain credentials, stdout, stderr, or the remote command.
  if (custodyErrors.has(error)) throw error;
  custodyUnavailable('CUSTODY_READ_FAILED', 'Canonical Codex custody could not be read; check the configured custody adapter before retrying.');
}
function attestationReason(custody, auth) {
  const stated = custody?.reason ?? custody?.error;
  if (typeof stated !== 'string') return 'No reason was supplied.';
  let safe = stated;
  const secrets = [];
  const collect = (value, sensitive = false) => {
    if (typeof value === 'string' && sensitive && value) secrets.push(value);
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value))
      collect(item, sensitive || /token|secret|password|credential|api.?key|authorization/i.test(key));
  };
  collect(auth); collect(custody);
  for (const secret of secrets.sort((a, b) => b.length - a.length)) safe = safe.replaceAll(secret, '[redacted]');
  return safe.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(require('./secret-patterns').plaintextCredentialPattern('gi'), '[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|password|secret|credential)\b["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;"'}]+)/gi, '[redacted credential]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\bsk-[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 400);
}
// The custody service scrubs a stated refusal reason before Fleet's own redaction (Fleet holds no token).
async function refuseCustody(custody, identity, access, fallback) {
  const stated = custody?.reason ?? custody?.error;
  const scrubbed = custody && typeof stated === 'string' ? { ...custody, reason: await access.scrub(stated), error: undefined } : custody;
  invalidCustody(scrubbed, identity, null, fallback);
}
function invalidCustody(custody, identity, auth, fallback) {
  if (custody && (custody.status !== 'ok' || (custody.singleHolder !== true && (custody.reason || custody.error))))
    refuse('FLEET_ACCOUNT_CUSTODY_INVALID', `The canonical Codex custody service answered but refused attestation: ${attestationReason(custody, auth)} Repair the service's stated condition before retrying.`, 'ATTESTATION_REFUSED');
  refuse('FLEET_ACCOUNT_CUSTODY_INVALID', fallback, 'ATTESTATION_INVALID');
}
const PROVIDER_KEYS = Object.freeze({ codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'], claude: ['ANTHROPIC_API_KEY'],
  grok: ['XAI_API_KEY', 'GROK_API_KEY'], gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] });
// Providers whose account checks this runtime still performs itself. Every other
// subscription provider is supported only when the configured account service
// declares it in opaqueLaunch.providers: that service then owns credential custody,
// identity, expiry and eligibility, and returns only the launch home. This runtime
// reads no credential file for those providers.
const BUILTIN_ACCOUNT_PROVIDERS = Object.freeze(['claude', 'codex']);
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const OPAQUE_MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
function opaqueProviders(service) {
  const launch = service?.opaqueLaunch;
  if (!launch || typeof launch.verify !== 'function' || !Array.isArray(launch.providers)) return [];
  return launch.providers.filter(provider => typeof provider === 'string' && PROVIDER_ID.test(provider)
    && !BUILTIN_ACCOUNT_PROVIDERS.includes(provider));
}
// A private account service may also own credential custody for the built-in
// providers (credentialCustody version 1). It then reads every credential and
// identity file itself and returns only derived facts: whether the access file
// is private, the access mode, the workspace id and a content fingerprint. This
// runtime then opens no credential file and holds no token, and the service
// decides which providers are eligible at all (built-in or opaque).
function custodyProviders(service) {
  const custody = service?.credentialCustody;
  if (!custody || custody.version !== 1 || !Array.isArray(custody.providers)) return [];
  return custody.providers.filter(provider => BUILTIN_ACCOUNT_PROVIDERS.includes(provider)
    && (provider !== 'codex' || (typeof custody.codex === 'function' && typeof custody.codexUsage === 'function'))
    && (provider !== 'claude' || typeof custody.claude === 'function'));
}
const serviceDecidesProviders = service => service?.credentialCustody?.version === 1;
const FINGERPRINT = /^[a-f0-9]{64}$/;
// Reasons an account service may attach to a declared diagnostic (never free text).
const SERVICE_REASONS = new Set(['NOT_FOUND', 'READ_DENIED', 'PATH_INVALID', 'INVALID_JSON', 'ACCOUNT_SERVICE_VERDICT']);
function custodyVerdictError(error) {
  const code = typeof error?.code === 'string' && /^FLEET_ACCOUNT_[A-Z_]{1,64}$/.test(error.code) ? error.code : null;
  const message = typeof error?.publicMessage === 'string' && /^[\x20-\x7e]{1,512}$/.test(error.publicMessage) ? error.publicMessage : null;
  // Only the service's declared diagnostic is public; never an exception message.
  const reason = typeof error?.reason === 'string' && SERVICE_REASONS.has(error.reason) ? error.reason : 'ACCOUNT_SERVICE_VERDICT';
  if (code && message) refuse(code, message, reason);
  refuse('FLEET_ACCOUNT_UNVERIFIED', 'The account service could not verify this account. No credential details were retained.', 'ACCOUNT_VERIFICATION_FAILED');
}
function invalidFacts() {
  refuse('FLEET_ACCOUNT_UNVERIFIED', 'The account service returned incomplete credential facts. No worker was started.', 'ACCOUNT_VERDICT_INVALID');
}
function checkedCodexFacts(facts) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts) || typeof facts.privateOwnedFile !== 'boolean') invalidFacts();
  if (!facts.privateOwnedFile) return { privateOwnedFile: false };
  if (typeof facts.apiKeyOnly !== 'boolean' || typeof facts.chatgptAccessOnly !== 'boolean'
      || !(facts.workspaceId === null || typeof facts.workspaceId === 'string')
      || typeof facts.fingerprint !== 'string' || !FINGERPRINT.test(facts.fingerprint)) invalidFacts();
  return { privateOwnedFile: true, apiKeyOnly: facts.apiKeyOnly, chatgptAccessOnly: facts.chatgptAccessOnly,
    workspaceId: facts.workspaceId, fingerprint: facts.fingerprint };
}
function checkedClaudeFacts(facts) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts) || typeof facts.accessOnly !== 'boolean'
      || typeof facts.hasAccess !== 'boolean' || !Number.isFinite(facts.expiresAt) || typeof facts.identityPresent !== 'boolean'
      || !(typeof facts.hasExtraUsageEnabled === 'boolean' || facts.hasExtraUsageEnabled === null)) invalidFacts();
  return { accessOnly: facts.accessOnly, hasAccess: facts.hasAccess, expiresAt: facts.expiresAt,
    identityPresent: facts.identityPresent, hasExtraUsageEnabled: facts.hasExtraUsageEnabled };
}
// The provider's own profile variable from its active agent descriptor (bundled or host-installed, e.g. GROK_HOME, TELOGINS_AGY_HOME).
function profileVariable(provider, env) {
  const agent = require('./agents/registry').activeRegistry(env).get(provider);
  const variable = agent?.register?.profile?.env;
  return typeof variable === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(variable) ? variable : null;
}
function configuredKey(provider, env) {
  return PROVIDER_KEYS[provider]?.find(name => typeof env[name] === 'string' && env[name].trim());
}
function checkedRoute(route) {
  if (route?.provider === 'codex' && route.authentication === 'api-key' && route.keySource === 'account-home') {
    const selected = checkedRoute({ provider: route.provider, account: route.account });
    return { ...selected, authentication: 'api-key', keySource: 'account-home', ...(route.model ? { model: route.model } : {}) };
  }
  if (route?.authentication === 'api-key' && Object.hasOwn(PROVIDER_KEYS, route.provider))
    return { provider: route.provider, authentication: 'api-key', ...(route.model ? { model: route.model } : {}) };
  if (typeof route?.provider !== 'string' || !PROVIDER_ID.test(route.provider))
    refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', 'Select a qualified subscription account through the existing account service.');
  if (typeof route.account !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(route.account))
    refuse('FLEET_ACCOUNT_UNKNOWN', 'The account id is invalid or contains path components. Next: select a registered id using letters, digits, underscores or hyphens.', 'ACCOUNT_ID_INVALID');
  if (route.provider === 'codex' && route.admission === 'ordinary-work') {
    if (typeof route.model !== 'string' || !route.model.trim()) refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Choose an explicit currently advertised model for ordinary work.');
    if (route.effort !== undefined && (typeof route.effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(route.effort)))
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Choose an explicit supported reasoning effort from the current account catalog.');
    return { provider: route.provider, account: route.account, admission: 'ordinary-work', model: route.model,
      ...(route.effort !== undefined ? { effort: route.effort } : {}) };
  }
  if (!BUILTIN_ACCOUNT_PROVIDERS.includes(route.provider)) {
    // Syntax only; whether the provider is supported is the account service's decision.
    if (route.model !== undefined && (typeof route.model !== 'string' || !OPAQUE_MODEL.test(route.model)))
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Choose an explicit model id from the presented account list.');
    return { provider: route.provider, account: route.account, ...(route.model !== undefined ? { model: route.model } : {}) };
  }
  return { provider: route.provider, account: route.account };
}
function accountCatalogFingerprint(catalog) {
  if (!catalog || catalog.source !== 'authenticated-provider' || catalog.complete !== true
      || catalog.refreshRequested === true || !Array.isArray(catalog.models)) return null;
  const models = catalog.models.map(model => {
    if (!model || typeof model.id !== 'string' || typeof model.model !== 'string' || typeof model.hidden !== 'boolean') return null;
    const efforts = Array.isArray(model.efforts)
      ? model.efforts.map(effort => typeof effort === 'string' ? effort : effort?.id)
      : null;
    if (efforts?.some(effort => typeof effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort))) return null;
    const defaultEffort = typeof model.defaultEffort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(model.defaultEffort)
      && (!efforts || efforts.includes(model.defaultEffort)) ? model.defaultEffort : null;
    if (model.defaultEffort != null && model.defaultEffort !== defaultEffort) return null;
    return { id: model.id, model: model.model, hidden: model.hidden, efforts, defaultEffort };
  });
  if (models.some(model => model === null)) return null;
  return require('node:crypto').createHash('sha256').update(JSON.stringify(models)).digest('hex');
}
function bindAccountRoute(document, node) {
  if (node.accountRouteProvider === node.provider) return;
  // Pre-existing conversations keep the original inherited home. No transcript
  // moves, new thread, account failover, or change to an already-running CLI.
  const chosen = node.threadId ? null : document.fleetControl?.accountDefaults?.[node.provider];
  node.accountRoute = chosen ? checkedRoute(chosen) : null;
  if (node.accountRoute?.admission === 'ordinary-work') node.accountWorkEvidence ||= { completionStatus: 'not-observed' };
  node.accountRouteProvider = node.provider;
}
// Select once for a new native conversation. A bound route is immutable even
// when startup fails; existing inherited conversations never move accounts.
async function bindAccountRouteForLaunch(document, node, service, assertCurrent = () => {}) {
  if (node.accountRouteProvider === node.provider || node.threadId || !service?.selectForLaunch) {
    assertCurrent();
    bindAccountRoute(document, node);
    if (node.accountRoute && service?.prepareOutcomeRecorder) {
      await service.prepareOutcomeRecorder();
      assertCurrent();
    }
    return;
  }
  // A provider-default seat (spawn tier "<agent>", model '') names no model. The
  // request omits it, so the resolver chooses from the presented list, and a
  // model the route names becomes this worker's model once every check passes.
  const providerDefault = node.model === '';
  const identity = { provider: node.provider, ...(providerDefault ? {} : { model: node.model }), effort: node.effort, nodeId: node.nodeId };
  const selected = await service.selectForLaunch(identity);
  assertCurrent();
  if (node.accountRouteProvider === node.provider || node.threadId) return;
  if (selected?.provider !== node.provider || selected?.authentication === 'api-key')
    refuse('FLEET_ACCOUNT_ROUTE_INVALID', 'The launch resolver must select a subscription account for the requested provider.');
  const route = checkedRoute(selected);
  const model = providerDefault && typeof route.model === 'string' && route.model ? route.model : node.model;
  if (route.provider === 'codex' && (route.admission !== 'ordinary-work' || route.model !== model))
    refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'The launch resolver must preserve the exact requested Codex model.');
  if (!BUILTIN_ACCOUNT_PROVIDERS.includes(route.provider) && route.model !== undefined && model && route.model !== model)
    refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'The launch resolver must preserve the requested model.');
  node.model = model;
  node.accountRoute = route;
  node.accountRouteProvider = node.provider;
  if (route.admission === 'ordinary-work') node.accountWorkEvidence ||= { completionStatus: 'not-observed' };
}

function recordAccountCompletion(node, event, at) {
  if (!node.accountRoute || !node.accountAdmission || (node.accountRoute?.admission !== 'ordinary-work' && !node.accountAdmission.creditSpend)
      || node.accountAdmission.model !== (node.accountRoute.model || node.model) || node.accountAdmission.account !== node.accountRoute.account || event.threadId !== node.threadId || !event.turnId) return;
  const previous = node.accountWorkEvidence || { completionStatus: 'not-observed' };
  const success = ['completed', 'success', 'end_turn'].includes(event.status);
  const attempt = { status: success ? 'succeeded' : event.status === 'failed' ? 'failed' : 'not-confirmed',
    model: node.accountRoute.model, account: node.accountRoute.account, workspaceId: node.accountAdmission.workspaceId, threadId: event.threadId, turnId: event.turnId, at };
  const admitted = node.accountAdmission.creditSpend;
  if (admitted) {
    const observed = event.creditSpend;
    const matching = observed?.creditAuthority === admitted.creditAuthority && observed.account === admitted.account && observed.workspaceId === admitted.workspaceId;
    attempt.creditSpend = { ...admitted,
      balanceAtCompletion: matching ? creditBalance(observed.balanceAtCompletion) : null,
      completionStatus: matching && creditBalance(observed.balanceAtCompletion) !== null ? 'observed' : 'unavailable',
      ...(matching && Number.isFinite(Date.parse(observed.completionObservedAt)) ? { completionObservedAt: observed.completionObservedAt } : {}) };
  }
  node.accountWorkEvidence = { ...previous, lastAttempt: attempt,
    ...(attempt.creditSpend ? { creditSpend: attempt.creditSpend } : {}),
    ...(success ? { completionStatus: 'succeeded', lastSuccess: attempt } : {}) };
}

async function loadExistingService(file) {
  if (!file || !path.isAbsolute(file)) refuse('FLEET_ACCOUNT_SERVICE_UNAVAILABLE', 'Set TOOLSENABLED_ACCOUNT_SERVICE_MODULE to an explicit account-service module on this host.');
  const { accountService } = await import(pathToFileURL(file).href);
  if (!accountService || typeof accountService !== 'object' || accountService.catalogAdmission !== 'catalog-admission-v1')
    refuse('FLEET_ACCOUNT_SERVICE_UNAVAILABLE', 'The configured module must export an accountService with catalog-admission-v1 support.');
  return accountService;
}
function createAccountService({ env = process.env, loadService = loadExistingService, fetchImpl = globalThis.fetch, now = Date.now, readCustody = readCodexCustody, readCatalog = readCodexCatalog } = {}) {
  // Do not load private integration code unless the lead actually selects it.
  async function resolve(route, requestedModel, catalogOnly = false) {
    // A retained account choice wins over inherited provider keys. Only an
    // explicit key route, or a key with no selected account, uses env auth.
    if ((route?.authentication === 'api-key' && route.keySource !== 'account-home')
        || (!route?.account && configuredKey(route?.provider, env))) {
      const selected = checkedRoute({ ...route, authentication: 'api-key', keySource: undefined });
      if (!configuredKey(selected.provider, env))
        refuse('FLEET_ACCOUNT_AUTH_UNAVAILABLE', 'The selected API-key route needs its provider key configured in the launch environment.');
      return { route: selected, apiKey: true };
    }
    const selected = checkedRoute(route);
    const builtin = BUILTIN_ACCOUNT_PROVIDERS.includes(selected.provider);
    let service;
    try { service = await loadService(env.TOOLSENABLED_ACCOUNT_SERVICE_MODULE); }
    catch {
      if (!builtin) refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', 'No configured account service supports this provider. No account was selected and no inherited fallback was launched.');
      refuse('FLEET_ACCOUNT_SERVICE_UNAVAILABLE', 'Configure a readable existing account-home service with TOOLSENABLED_ACCOUNT_SERVICE_MODULE; no account was selected.');
    }
    if (!builtin && !opaqueProviders(service).includes(selected.provider))
      refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', 'The configured account service does not support this provider. No account was selected and no inherited fallback was launched.');
    const owned = custodyProviders(service);
    if (serviceDecidesProviders(service) && !owned.includes(selected.provider) && !opaqueProviders(service).includes(selected.provider))
      refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', 'The configured account service does not support this provider. No account was selected and no inherited fallback was launched.');
    const credentials = owned.includes(selected.provider) ? service.credentialCustody : null;
    if ([...(service.overrides || []).filter(name => !Object.values(PROVIDER_KEYS).flat().includes(name)), ...(selected.provider === 'codex' ? ['CODEX_ACCESS_TOKEN', 'CODEX_AUTH_TOKEN', 'CODEX_SQLITE_HOME'] : [])].some(name => Boolean(env[name]))) refuse('FLEET_ACCOUNT_AUTH_OVERRIDE', 'Remove inherited authentication or endpoint overrides before selecting an account; Fleet will not override them.');
    if (!builtin) return await opaqueRoute(selected, service, requestedModel);
    const identities = service.EXPECTED_IDENTITIES?.[selected.provider] || {};
    const expected = Object.hasOwn(identities, selected.account) && identities[selected.account];
    if (!expected) refuse('FLEET_ACCOUNT_UNKNOWN', 'This account id is not registered with the account-home service.');
    let root;
    try { root = env.TOOLSENABLED_ACCOUNTS_ROOT || service.resolveAccountsRoot(); }
    catch (error) {
      if (selected.provider !== 'codex') throw error;
      refuse('FLEET_ACCOUNT_HOME_INVALID', 'The Codex accounts root could not be resolved; set TOOLSENABLED_ACCOUNTS_ROOT or repair the configured accounts-root resolver before retrying.', 'ACCOUNTS_ROOT_MISSING');
    }
    if (typeof root !== 'string' || !path.isAbsolute(root)) refuse('FLEET_ACCOUNT_HOME_INVALID', 'Set TOOLSENABLED_ACCOUNTS_ROOT or repair the account-home service to resolve an absolute existing accounts root.', 'ACCOUNTS_ROOT_MISSING');
    if (selected.provider === 'codex') {
      try { if (!(await fs.stat(root)).isDirectory()) throw Error('Not a directory'); }
      catch { refuse('FLEET_ACCOUNT_HOME_INVALID', 'The Codex accounts root is missing or unreadable; provision it through the account service and set TOOLSENABLED_ACCOUNTS_ROOT to the existing accounts directory.', 'ACCOUNTS_ROOT_MISSING'); }
    }
    const home = path.join(root, selected.provider, selected.account);
    try {
      // Refuse aliases and unexpected custody instead of following a folder to
      // a refresher or another account. Read values only in memory, never logs.
      let realHome;
      try { realHome = await fs.realpath(home); }
      catch (error) { await classifyAccountHomeResolutionFailure(root, home, error); }
      if (realHome !== undefined && realHome !== home)
        refuse('FLEET_ACCOUNT_HOME_INVALID', 'The selected home crosses a link. Next: provision a verified canonical account home.', 'ACCOUNT_HOME_ALIAS');
      if (selected.provider === 'codex') return await codexRoute(selected, home, expected, service, requestedModel, catalogOnly, credentials);
      let accessExpiresAt, identityPresent, extraUsageEnabled;
      // Fleet opens no credential or identity file; the custody service reports facts only.
      if (!credentials) refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', `Account-home routes for ${selected.provider} need an account service that owns credential custody (credentialCustody v1). Fleet reads no credential files; launch without an account route to use the CLI's own login.`);
      {
      // The private service reads the credential and identity files; this runtime receives facts only.
      let reported;
      try { reported = await credentials.claude(selected.account, Object.freeze({ home, env })); }
      catch (error) { custodyVerdictError(error); }
      const facts = checkedClaudeFacts(reported);
      if (!facts.accessOnly) refuse('FLEET_ACCOUNT_CUSTODY_INVALID', 'The selected home is not access-only; use the existing single-holder delivery service.');
      if (!facts.hasAccess || facts.expiresAt <= now())
        refuse('FLEET_ACCOUNT_EXPIRED', 'The selected home needs current access from the existing login service; Fleet will not refresh or fall back.');
      accessExpiresAt = facts.expiresAt; identityPresent = facts.identityPresent; extraUsageEnabled = facts.hasExtraUsageEnabled;
      }
      if (await service.accountEmail('claude', home) !== expected.toLowerCase() || !identityPresent)
        refuse('FLEET_ACCOUNT_IDENTITY_INVALID', 'The selected account identity is missing or mismatched; repair it through the existing account-home service.');
      // Probe for reporting only. Unreadable or exhausted usage never changes
      // admission; identity and access were independently checked above.
      let report, observed = null;
      try { report = await service.probeClaudeAccount(selected.account, root, { allowanceExhausted: () => false,
        fetchImpl: async (url, options) => {
          if (url !== service.usageUrl) throw Error('Unexpected usage endpoint');
          const response = await fetchImpl(url, options);
          if (response.ok) observed = await response.clone().json();
          return response;
        } }); }
      catch { /* The observation below explicitly reports unavailable data. */ }
      if ((report?.account && report.account !== selected.account) || (report?.provider && report.provider !== 'claude'))
        refuse('FLEET_ACCOUNT_IDENTITY_INVALID', 'The usage service reported a different account or provider.');
      const windows = {};
      for (const [name, window] of Object.entries(observed || {})) {
        if (!/^(five_hour|seven_day(?:_.*)?)$/.test(name) || name === 'seven_day_breakdown') continue;
        windows[name] = window && Number.isFinite(window.utilization) && window.utilization >= 0 && window.utilization <= 100
          ? { usedPercent: window.utilization, resetsAt: Number.isFinite(Date.parse(window.resets_at)) ? new Date(window.resets_at).toISOString() : null } : null;
      }
      const usage = { usageKnown: Object.values(windows).some(Boolean), outcome: observed ? 'observed' : 'unavailable', windows,
        fiveHour: windows.five_hour ?? null, sevenDay: windows.seven_day ?? null,
        hasExtraUsageEnabled: extraUsageEnabled,
        extraUsage: observed?.extra_usage ? { isEnabled: typeof observed.extra_usage.is_enabled === 'boolean' ? observed.extra_usage.is_enabled : null,
          monthlyLimit: creditBalance(observed.extra_usage.monthly_limit), usedCredits: creditBalance(observed.extra_usage.used_credits) } : null };
      if (accessExpiresAt <= now()) refuse('FLEET_ACCOUNT_EXPIRED', 'Access expired during validation; refresh through the existing single-holder service before retrying.');
      return { home, usage };
    } catch (error) {
      if (error?.code?.startsWith('FLEET_ACCOUNT_')) throw error;
      accountVerificationFailure(error);
    }
  }
  // Credential access for a Codex home: the custody service reads the access file and returns facts and a
  // content fingerprint only. Fleet holds no token.
  function serviceCodexAccess(custody, account, home) {
    const facts = async () => {
      let reported;
      try { reported = await custody.codex(account, Object.freeze({ home, env })); }
      catch (error) { custodyVerdictError(error); }
      return checkedCodexFacts(reported);
    };
    return {
      facts,
      // Fleet holds no token. The custody service may remove its own credential values from refusal text
      // (optional scrub hook); generic secret patterns always apply afterwards in attestationReason.
      async scrub(text) {
        if (typeof custody.scrub !== 'function') return text;
        try { const out = await custody.scrub(account, Object.freeze({ home, env }), text); return typeof out === 'string' ? out : '[reason withheld]'; }
        catch { return '[reason withheld]'; }
      },
      async fingerprint() { const current = await facts(); return current.privateOwnedFile ? current.fingerprint : null; },
      usage(_service, fetcher) { return custody.codexUsage(account, Object.freeze({ home, env }), fetcher); },
    };
  }
  function codexPlanClass(value) {
    if (typeof value !== 'string') return '';
    const normalized = value.trim().toLowerCase();
    return ['team', 'business', 'self_serve_business', 'self_serve_business_prolite'].includes(normalized)
      ? 'team'
      : normalized;
  }
  async function codexRoute(selected, home, expected, service, requestedModel, catalogOnly, credentials = null) {
    // Fleet opens no credential file; without a custody service an account-home route cannot be verified.
    if (!credentials) refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', `Account-home routes for ${selected.provider} need an account service that owns credential custody (credentialCustody v1). Fleet reads no credential files; launch without an account route to use the CLI's own login.`);
    const access = serviceCodexAccess(credentials, selected.account, home);
    const facts = await access.facts();
    if (!facts.privateOwnedFile)
      refuse('FLEET_ACCOUNT_CUSTODY_INVALID', 'Codex access must be a private owned file in its canonical account home.');
    const before = facts.fingerprint;
    if (facts.apiKeyOnly)
      return { home, apiKey: true, route: checkedRoute({ ...selected, authentication: 'api-key', keySource: 'account-home' }) };
    if (selected.authentication === 'api-key')
      refuse('FLEET_ACCOUNT_AUTH_UNAVAILABLE', 'The selected account-home API-key route no longer contains its configured key; restore that route before retrying.');
    if (!facts.chatgptAccessOnly)
      refuse('FLEET_ACCOUNT_CUSTODY_INVALID', 'Codex launches need a subscription access-only home from the single-holder store.');
    const workspace = facts.workspaceId;
    const identity = await accountIO('Codex identity file', () => service.readIdentity('codex', selected.account, { home, env }));
    let custody;
    try { custody = await readCustody(selected.account, env, service); }
    catch (error) { rethrowCustody(error); }
    // Grants describe provenance; missing or differing spending metadata does
    // not authorize Fleet to prevent the provider from handling the request.
    const granted = creditGrant(identity.creditGrant, { account: selected.account, email: expected, workspaceId: workspace });
    if (typeof workspace !== 'string' || !workspace.trim() || custody?.version !== 1 || custody.status !== 'ok' || custody.singleHolder !== true || custody.account !== selected.account
        || custody.email !== expected.toLowerCase() || custody.workspaceId !== workspace
        || identity.workspaceId !== custody.workspaceId || identity.email?.toLowerCase() !== custody.email
        || !codexPlanClass(custody.planType) || codexPlanClass(identity.planType) !== codexPlanClass(custody.planType) || !Number.isFinite(custody.observedAtMs)
        || Math.abs(now() - custody.observedAtMs) > 30000)
      await refuseCustody(custody, identity, access, 'Current canonical custody, account identity, and plan must all agree; repair the mismatched or stale attestation through the account service before retrying.');
    let usage, creditSpend, observation, selectedWorkspace;
    const readUsage = async (verifiedCustody = custody) => {
      let observed = null, identityError;
      try {
        usage = await access.usage(service, async (url, options) => {
          if (url !== service.codexUsageUrl) throw Error('Unexpected usage endpoint');
          const response = await fetchImpl(url, options);
          if (response.ok) {
            const body = await response.clone().json();
            if ((body.email != null && body.email?.toLowerCase() !== custody.email) || (body.plan_type != null && codexPlanClass(body.plan_type) !== codexPlanClass(custody.planType))) {
              identityError = Object.assign(new Error('Current provider identity or plan differs from canonical custody.'), { code: 'FLEET_ACCOUNT_IDENTITY_INVALID' });
              throw identityError;
            }
            observed = body;
          }
          return response;
        });
      } catch { usage = { outcome: 'unavailable' }; }
      if (identityError) throw identityError;
      const balance = creditBalance(observed?.credits?.balance);
      const credits = observed?.credits ? { hasCredits: typeof observed.credits.has_credits === 'boolean' ? observed.credits.has_credits : null,
        unlimited: typeof observed.credits.unlimited === 'boolean' ? observed.credits.unlimited : null, balance } : null;
      let fiveHour = null, sevenDay = null;
      for (const window of [observed?.rate_limit?.primary_window, observed?.rate_limit?.secondary_window]) {
        if (!window || !Number.isFinite(window.used_percent) || window.used_percent < 0 || window.used_percent > 100
            || !Number.isFinite(window.limit_window_seconds) || window.limit_window_seconds <= 0 || !Number.isFinite(window.reset_at)
            || window.reset_at * 1000 <= now()) continue;
        const reset = new Date(window.reset_at * 1000);
        if (!Number.isFinite(reset.getTime())) continue;
        const measured = { usedPercent: window.used_percent, resetsAt: reset.toISOString() };
        if (window.limit_window_seconds >= 5 * 86400) sevenDay = measured; else fiveHour = measured;
      }
      usage = { outcome: observed ? 'observed' : 'unavailable', usageKnown: !!(fiveHour || sevenDay), fiveHour, sevenDay, credits,
        providerAllowed: typeof observed?.rate_limit?.allowed === 'boolean' ? observed.rate_limit.allowed : null,
        providerLimitReached: typeof observed?.rate_limit?.limit_reached === 'boolean' ? observed.rate_limit.limit_reached : null };
      observation = { account: selected.account, email: custody.email, workspaceId: custody.workspaceId,
        creditAuthority: granted?.creditAuthority ?? null, grantedAt: granted?.grantedAt ?? null,
        creditAuthoritySource: granted ? 'account-identity' : null,
        balanceAtAdmission: balance, admissionObservedAt: new Date(now()).toISOString(),
        observationStatus: observed ? 'observed' : 'unavailable', credits };
      creditSpend ||= observation;
      // Preserve the native catalog's default-profile metadata separately. This
      // proof names the workspace used in the authenticated quota request and
      // joins its response to the canonical custody checked for this route.
      selectedWorkspace = observed?.email?.toLowerCase() === verifiedCustody.email
        && codexPlanClass(observed?.plan_type) === codexPlanClass(verifiedCustody.planType) ? {
          source: 'authenticated-provider-usage', home, account: selected.account,
          workspaceId: workspace, email: verifiedCustody.email, planType: observed.plan_type,
          observedAtMs: now(), custody: { source: 'canonical-single-holder', singleHolder: verifiedCustody.singleHolder,
            account: verifiedCustody.account, workspaceId: verifiedCustody.workspaceId,
            email: verifiedCustody.email, planType: verifiedCustody.planType, observedAtMs: verifiedCustody.observedAtMs },
        } : null;
      return usage;
    };
    await readUsage();
    const ordinary = selected.admission === 'ordinary-work' || catalogOnly;
    if (ordinary && requestedModel !== undefined && requestedModel !== selected.model)
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Worker model differs from the lead-selected ordinary-work model.');
    // The integration's launch authorizer also gates on usage/credit state.
    // Read model/identity policy locally and reuse only its catalog and argument
    // checks, so a usage-read outage cannot be mistaken for an auth failure.
    let policy, model, admission = null;
    try {
      if (ordinary) {
        policy = { email: identity.email, workspaceId: identity.workspaceId, planType: identity.planType };
        model = catalogOnly ? null : selected.model;
        const catalog = await readCatalog(home, launchEnvironment(selected, { home }).env);
        service.checkedCatalog(catalog, identity, home, model, now(), selectedWorkspace);
        admission = { kind: 'ordinary-work', model, catalog, selectedWorkspace, completionStatus: 'not-observed' };
      } else {
        policy = await accountIO('Codex model-policy file', () => service.readModelPolicy('codex', selected.account, { env }));
        model = policy?.defaultModel;
        if (!model || policy.realCallPassed !== true || !['allowedModels', 'verifiedModels', 'advertisedModels'].every(key => Array.isArray(policy[key]) && policy[key].includes(model))) throw Error();
      }
    } catch (error) {
      if (accountFailures.has(error)) throw error;
      refuse('FLEET_ACCOUNT_CODEX_UNVERIFIED', 'Current catalog or model policy could not be verified. Repair its current service record.');
    }
    if (policy.email?.toLowerCase() !== custody.email || policy.workspaceId !== custody.workspaceId || codexPlanClass(policy.planType !== undefined ? policy.planType : identity.planType) !== codexPlanClass(custody.planType))
      refuse('FLEET_ACCOUNT_IDENTITY_INVALID', 'Codex model policy differs from the canonical account identity or plan.');
    const authorized = { model, policy, admission };
    if (requestedModel !== undefined && requestedModel !== authorized.model)
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Requested Codex model differs from the existing account-specific verified model.');
    if (before !== await access.fingerprint())
      refuse('FLEET_ACCOUNT_CHANGED', 'Access changed during verification; retry this pinned route after delivery finishes.');
    if (catalogOnly) return { home, catalog: authorized.admission.catalog };
    const pinned = service.pinCodexArguments(['app-server'], authorized.policy, authorized.admission);
    return { home, usage, codex: { model: authorized.model, workspaceId: custody.workspaceId, args: pinned.args,
      creditSpend: () => ({ ...creditSpend }), creditCompletion: async () => {
        const admitted = { ...creditSpend };
        if (before !== await access.fingerprint()) throw Error('Credit observation unavailable');
        await readUsage();
        return { ...admitted, balanceAtCompletion: observation.balanceAtAdmission,
          completionObservedAt: observation.admissionObservedAt,
          completionStatus: observation.balanceAtAdmission === null ? 'unavailable' : 'observed' };
      }, beforeThread: async adapter => {
        const current = { ...(await adapter.readAccountCatalog()), source: 'authenticated-provider', complete: true, refreshRequested: false, observedAtMs: now(), home };
        let currentCustody;
        try { currentCustody = await readCustody(selected.account, env, service); }
        catch (error) { rethrowCustody(error); }
        if (currentCustody?.singleHolder !== true || currentCustody.status !== 'ok' || currentCustody.account !== selected.account
            || currentCustody.workspaceId !== custody.workspaceId || currentCustody.email !== custody.email || codexPlanClass(currentCustody.planType) !== codexPlanClass(custody.planType)
            || !Number.isFinite(currentCustody.observedAtMs) || Math.abs(now() - currentCustody.observedAtMs) > 30000)
          await refuseCustody(currentCustody, identity, access, 'Current canonical custody changed before thread admission; repair or renew the pinned account attestation through the account service before retrying.');
        await readUsage(currentCustody);
        service.checkedCatalog(current, identity, home, selected.model || authorized.model, now(), selectedWorkspace);
        creditSpend = observation;
        if (before !== await access.fingerprint()) refuse('FLEET_ACCOUNT_CHANGED', 'Access changed before provider thread admission.');
        return { kind: 'ordinary-work', model: selected.model || authorized.model, account: selected.account, workspaceId: custody.workspaceId, catalogObservedAtMs: current.observedAtMs, completionStatus: 'not-observed',
          ...(creditSpend ? { creditSpend: { ...creditSpend } } : {}) };
      },
      requestGate: message => service.guardedCodexRequest({ jsonrpc: '2.0', ...message }, authorized.model) } };
  }
  // The service owns custody, identity and expiry for this provider and returns only
  // the launch home. Fleet checks the verdict's shape and that the home is canonical
  // (no link) without reading any file inside it.
  async function opaqueRoute(selected, service, requestedModel) {
    const variable = profileVariable(selected.provider, env);
    if (!variable) refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', 'This provider has no active account profile variable. No account was selected.');
    if (requestedModel !== undefined && selected.model !== undefined && requestedModel !== selected.model)
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Worker model differs from the selected account route model.');
    let verdict;
    try {
      verdict = await service.opaqueLaunch.verify(Object.freeze({ ...selected }),
        Object.freeze({ env, model: requestedModel ?? selected.model ?? null }));
    } catch (error) {
      const code = typeof error?.code === 'string' && /^FLEET_ACCOUNT_[A-Z_]{1,64}$/.test(error.code) ? error.code : null;
      const message = typeof error?.publicMessage === 'string' && /^[\x20-\x7e]{1,512}$/.test(error.publicMessage) ? error.publicMessage : null;
      // Only the service's declared diagnostic is public; never an exception message.
      if (code && message) refuse(code, message, 'ACCOUNT_SERVICE_VERDICT');
      refuse('FLEET_ACCOUNT_UNVERIFIED', 'The account service could not verify this account. No credential details were retained.', 'ACCOUNT_VERIFICATION_FAILED');
    }
    const home = verdict?.env && typeof verdict.env === 'object' && !Array.isArray(verdict.env) ? verdict.env[variable] : undefined;
    if (verdict?.ok !== true || verdict.provider !== selected.provider || verdict.account !== selected.account
        || Object.keys(verdict.env || {}).length !== 1 || typeof home !== 'string' || !path.isAbsolute(home) || path.resolve(home) !== home)
      refuse('FLEET_ACCOUNT_UNVERIFIED', 'The account service returned an incomplete launch verdict. No worker was started.', 'ACCOUNT_VERDICT_INVALID');
    let real;
    try { real = await fs.realpath(home); }
    catch (error) { accountVerificationFailure(error); }
    if (real !== home) refuse('FLEET_ACCOUNT_HOME_INVALID', 'The selected home crosses a link. Next: provision a verified canonical account home.', 'ACCOUNT_HOME_ALIAS');
    const reported = verdict.usage && typeof verdict.usage === 'object' ? verdict.usage : {};
    const usage = { outcome: reported.outcome === 'observed' ? 'observed' : 'unavailable', usageKnown: reported.usageKnown === true,
      ...(typeof reported.note === 'string' && /^[\x20-\x7e]{1,200}$/.test(reported.note) ? { note: reported.note } : {}) };
    return { home, homeVariable: variable, usage };
  }
  function launchEnvironment(route, resolved) {
    const launchEnv = { ...env }, withheldEnv = [];
    if (resolved.home) {
      // Account-home key routes also keep their selected file credentials;
      // inherited environment keys must not replace that explicit identity.
      for (const name of PROVIDER_KEYS[route.provider] || []) {
        if (Object.hasOwn(launchEnv, name)) withheldEnv.push(name);
        delete launchEnv[name];
      }
      launchEnv[resolved.homeVariable || (route.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR')] = resolved.home;
    }
    return { env: launchEnv, withheldEnv };
  }
  async function launch(route, { model } = {}) {
    const resolved = await resolve(route, model);
    if (!resolved.apiKey && route.provider === 'codex' && !model)
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Specify the account-specific verified Codex model explicitly.');
    return { ...launchEnvironment(route, resolved), codex: resolved.codex, usage: resolved.usage };
  }
  let resolverPromise;
  let loadedResolver;
  let outcomeResolverUnavailable = false;
  const resolverFile = env.TOOLSENABLED_ACCOUNT_ROUTE_MODULE;
  const prepareOutcomeRecorder = resolverFile ? async () => {
    try {
      if (!path.isAbsolute(resolverFile)) throw Error();
      resolverPromise ||= import(pathToFileURL(resolverFile).href); loadedResolver = await resolverPromise;
      outcomeResolverUnavailable = false;
      return { status: 'ready' };
    } catch { outcomeResolverUnavailable = true; return { status: 'unavailable' }; }
  } : null;
  const selectForLaunch = resolverFile ? async request => {
    if (!path.isAbsolute(resolverFile)) refuse('FLEET_ACCOUNT_RESOLVER_INVALID', 'Configure an absolute native account resolver module path.');
    let selected;
    try {
      resolverPromise ||= import(pathToFileURL(resolverFile).href);
      const resolver = await resolverPromise;
      loadedResolver = resolver;
      if (typeof resolver.selectForLaunch !== 'function') throw Error();
      selected = await resolver.selectForLaunch(Object.freeze({ ...request }), { env });
    } catch (error) {
      if (error?.code === 'FLEET_ACCOUNT_PROVIDER_UNSUPPORTED') {
        // Only this declared diagnostic is public; never expose exception.message.
        const message = typeof error.publicMessage === 'string' && /^[\x20-\x7e]{1,512}$/.test(error.publicMessage)
          ? error.publicMessage : 'The configured account resolver does not support the requested provider. No inherited fallback was launched.';
        refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', message, 'UNSUPPORTED_PROVIDER');
      }
      refuse('FLEET_ACCOUNT_RESOLVER_UNAVAILABLE', 'The configured account resolver could not select a verified eligible subscription account. No inherited fallback was launched.');
    }
    if (selected?.provider !== request.provider || selected?.authentication === 'api-key')
      refuse('FLEET_ACCOUNT_ROUTE_INVALID', 'The account resolver returned a mismatched or non-subscription route.');
    const route = checkedRoute(selected);
    // A request without a model (provider default) takes the resolver's presented choice.
    const requestedModel = request.model === undefined ? route.model : request.model;
    if (request.provider === 'codex' && (route.admission !== 'ordinary-work' || route.model !== requestedModel))
      refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'The account resolver must preserve the requested model.');
    const validated = await resolve(route, requestedModel);
    return validated.route || route;
  } : null;
  // Synchronous optional outcome port. It is ready after native launch selection;
  // an inherited/manual binding never loads or acquires a new account implicitly.
  const recordOutcome = resolverFile ? outcome => {
    if (outcomeResolverUnavailable) return { status: 'unavailable' };
    if (!loadedResolver || typeof loadedResolver.recordOutcome !== 'function') return { status: 'unsupported' };
    const result = loadedResolver.recordOutcome(Object.freeze({ ...outcome,
      route: Object.freeze({ ...outcome.route }) }), { env });
    if (!result || typeof result.then === 'function' || !['recorded','ignored','unsupported'].includes(result.status))
      refuse('FLEET_ACCOUNT_OUTCOME_INVALID', 'The account resolver outcome port must return a synchronous acknowledgement.');
    return result;
  } : null;
  // Host policy is explicit and lazy: a generic installation with no account
  // integration keeps native inherited authentication. A configured service
  // may require a retained route before any native launch or resume.
  const requiresExplicitRoute = async () => {
    if (!env.TOOLSENABLED_ACCOUNT_SERVICE_MODULE) return false;
    try {
      const service = await loadService(env.TOOLSENABLED_ACCOUNT_SERVICE_MODULE);
      return service.requiresExplicitRoute === true;
    } catch {
      refuse('FLEET_ACCOUNT_SERVICE_UNAVAILABLE', 'The configured account-service launch policy could not be read; no inherited fallback was launched.');
    }
  };
  return Object.freeze({ requiresExplicitRoute, ...(selectForLaunch ? { selectForLaunch } : {}), ...(recordOutcome ? { recordOutcome, prepareOutcomeRecorder } : {}), catalog: async route => (await resolve(route, undefined, true)).catalog, validate: async (route, model) => { const resolved = await resolve(route, model); return resolved.route || checkedRoute(route); },
    environment: async route => { const resolved = await resolve(route); return launchEnvironment(route, resolved).env; }, launch });
}

async function readCodexCatalog(home, env) {
  const registry = require('./agents/registry');
  const known = registry.activeRegistry(env); registry.assertWorkerAvailable(known, 'codex');
  const agent = known.get('codex');
  if (agent.worker.driver !== 'app-server') refuse('FLEET_ACCOUNT_CATALOG_INVALID', 'Codex catalog needs its native app-server driver.');
  return require('./agent-engine/codex-process').inspectCodexAccountCatalog({ command: agent.command, provider: 'codex', env: { ...env, TOOLSENABLED_WORKER_ID: 'fleet-account-catalog-read' }, cwd: home });
}

// The host supplies custody evidence. Fleet validates its identity, freshness,
// and single-holder claim at selection and immediately before native admission.
// Host transport, credential locations, and refresh mechanisms stay outside.
async function readCodexCustody(account, env, service) {
  try {
    service ||= await loadExistingService(env.TOOLSENABLED_ACCOUNT_SERVICE_MODULE);
    if (typeof service.readCustody !== 'function')
      custodyUnavailable('CUSTODY_SERVICE_MISSING', 'The configured account service does not provide custody evidence.');
    return await service.readCustody(account, { env });
  } catch (error) { rethrowCustody(error); }
}
module.exports = { createAccountService, bindAccountRoute, bindAccountRouteForLaunch, recordAccountCompletion, readCodexCustody, accountCatalogFingerprint, creditGrant, creditBalance, creditCompletionEvents };
