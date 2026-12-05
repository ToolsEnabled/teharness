#!/usr/bin/env node
/**
 * teharness-server.mjs — Shared local backend for the open-source TEHarness.
 * Powers BOTH TEHarness GUI and TEHarness TUI over a single real-time
 * REST + SSE state engine.
 *
 * Open-core architecture:
 *   - Default: Direct user-spawned Leads (Antigravity agy, Codex, Grok, Claude, TECI)
 *     running checked TEAA / f(x) worker DAGs + pluggable TECI Offload API client hooks.
 *   - Opt-in: "Manage My Leads" coordinator toggle preserves automated multi-lead orchestration
 *     without forcing every user through a single chat box.
 *   - Local-only TELogins router (`state/telogins-local.json`, mode `0600`) detects installed
 *     user CLIs via PATH without reading vendor OAuth tokens and masks all API keys on read.
 *   - Zero external dependencies, zero personal data, zero paid API calls in dev/test.
 */
import http from 'node:http';
import hubBudgetModule from './vendor/fleet/runtime/src/lib/fleet-hub-budget.js';
import { isIPv6 } from 'node:net';
import { accountName, advanceWebsitePasswordReset, advanceWebsiteSignIn, assistedSignInReply, buildFormCompletionWorkflowPrompt, buildSignInWorkflowPrompt, classifySignInMessage, continuedFormRequest, currentWebsiteContext, formSignInBlocker, needsPrivateLogin, browserSignInMessage, browserSignInResult, isAssistedSignIn, isBareLoginRequest, isFormCompletion, prepareAssistedSignIn, isWebsitePasswordReset, isWebsiteSignIn, signInDisplayText, signInSiteHints, signInTaskText, stripCursorGlyphs, verificationInstruction, websiteAccessCommand } from './lib/website-sign-in.mjs';
import { localOperatorRequest, localVaultRequest, saveSignInLogin, savedSiteNames, signInSiteAccounts, takeVaultCard, takeVaultPrompt, validHost, validateVaultCardSubmission, vaultResponse } from './lib/vault-ui.mjs';
import { resolveWorkspaceVault } from './lib/workspace-vault.mjs';
import { resolveWorkspaceKnowledge, workspaceKnowledgeMode } from './lib/workspace-knowledge.mjs';
import { createResponseAccumulator, splitResponseSegments } from './lib/response-segments.mjs';
import {
  ISOLATION_MODES,
  assertWorkspaceIsolationMode,
  probeMicroVmHost,
  readIsolationRegistry,
  registerProtectedWorkspace,
  workspaceMicroVmDir,
} from './lib/workspace-microvm.mjs';
import { createWorkspaceMicroVmRuntime } from './lib/workspace-microvm-runtime.mjs';
import {
  grantWorkspaceKeyMember,
  initWorkspaceKeyring,
  inspectWorkspaceKeyring,
  revokeWorkspaceKeyMember,
} from './lib/workspace-encryption.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { isTrustedLocalRequest } from './lib/local-request-guard.mjs';
import { createOperatorGate, OPERATOR_AUTH_ENV, OPERATOR_MODES, OPERATOR_PROOF_PATH, resolveOperatorAuthPolicy, TECI_TOKEN_HEADER } from './lib/operator-auth.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { selectionIsSuperseded } from '../web/state-stream.js';
import { doneNote } from '../web/turn-note.js';

import {
  buildConversationHandoff,
  CONNECT_HANDOFF_OPTS,
  CUSTOM_CLI_HANDOFF_OPTS,
  DELIVERY_HANDOFF_OPTS,
  STATE_HANDOFF_OPTS,
} from './lib/conversation-handoff.mjs';
import { serveWorkspaceFiles } from './workspace-files.mjs';
import { localTesiProfile, readBrowserTesiCatalog } from './lib/tesi-workspace-catalog.mjs';
import { collectUnreadBoardPosts, markBoardPostsSeen } from './lib/shared-board-context.mjs';
import { attachLocalFolder, scopedWorkspace, workspaceFolderAllowed, folderName, membership, migrateWorkspaces, newWorkspaceId } from './lib/workspaces.mjs';
import { allowsDeviceInventory, getConnectedComputers, measureLocalCpuBusyPercent, probeConnectedComputerResources } from './lib/connected-computers.mjs';
import { createConnectHub } from './lib/connect-hub.mjs';
import { createPasskeySharingManager, normalizeWorkspacePasskeyPolicy } from './lib/passkey-sharing.mjs';
import { createFleetHubBridge } from './lib/fleet-hub-bridge.mjs';
import { createWorkerRestartVerifier } from './lib/worker-restart-verifier.mjs';
import { createGuestWorkTransport, remoteKnowledgePolicy, KNOWLEDGE_UNAVAILABLE_CODE, knowledgeMissNotice, knowledgeUnavailableMessage, isTransportFailureCode } from './vendor/fleet/connected-computer/guest-connected-work.mjs';
import { buildRemoteTurnMcpCatalog, knowledgeCapableOnConnect } from './lib/remote-turn-knowledge.mjs';
import { isAutoComputerSelection, selectAutoLeadComputer, selectAutoWorkerComputer } from './lib/auto-worker-placement.mjs';
import { createLocalTeloginsStore, detectCliOnPath, refreshCliPathCacheAsync, isSafeCliCommand, DEFAULT_TECI_API_URL } from './lib/telogins-local.mjs';
import { buildPreTurnLocalizationEnvelope, formatLocalizationHint, buildPreTurnDigestRequest, formatPreDigestHint, buildPreTurnInspectRequest, buildPreTurnInspectRequests, formatPreInspectHint, buildDirectSaverWorkspaceOffload, buildPreTurnRouteEffortEnvelope, parseRouteEffortHint, buildPostTurnVerifyEnvelope, parseVerifyOutputResult, stripHubVaultGuidancePrefix } from './lib/teci-workspace-assist.mjs';
import {
  FRONTIER_MODEL_RATES,
  buildSavingsSnapshot,
  createZeroOffloadMetrics,
  estimateFrontierUsd,
  extractUsageTokens,
  hasLegacyDemoMetrics,
  migrateOffloadMetrics,
  recomputeQuotaMultiplier as recomputeQuotaMultiplierMeter,
  resolveFrontierModelRates,
  rollDailyCounters,
} from './lib/real-savings-meter.mjs';
import {
  createTesiTeciHooks,
  digestContextWithTeci,
  planTesiTeciWorkflow,
} from './lib/tesi-teci-workflow.mjs';
import { createTeciApiClient, DEFAULT_LOCAL_LLM_URL, normalizeTeciBaseUrl, requiresTeciApiKey, TECI_API_SIGNUP_URL } from './lib/api-client.mjs';
import {
  preflightContract,
  classifyTaskPlacement,
  confirmOffloadResult,
  buildContractReceipt,
  isStructuredTeciEnvelope,
  detectStrictSecretOrAuthRisk,
  getFxOffloadProfile,
} from './lib/fx-contract.mjs';
import {
  evaluatePermission,
  isProviderSafetyRefusal,
  killTree,
  resolveRealPathOrAncestor,
  scrubEnvForSubscriptionCli,
  scrubSecrets,
  scrubWorkerRunTokens,
} from './lib/safety-guard.mjs';
import {
  codexFailure,
  continuationPrompt,
  failoverRoute,
  makeSubscriptionWait,
  nextSubscriptionModel,
  reportSubscriptionFailure,
  subscriptionVendors,
  transientProviderFailure,
  isRetryableConnectionLoss,
} from './lib/subscription-continuation.mjs';
import {
  RESOURCE_ID, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN, WORKER_COMMAND_PATH, WORKER_SUMMARY_LIMIT,
  isLoopbackAddress, isTerminalWorkerStatus, normalizeWorkerHubUrl,
} from './lib/worker-delegation.mjs';
import {
  REACH_MAX_CONTINUATIONS, deferralTarget, detectDeferral, parseReachSteps,
  reachContinuationPrompt, reachInstructions, resolveReachTarget, rosterNames, routedObjective, stripDeferral,
} from './lib/workstation-reach.mjs';
import { createSerializedStore } from './lib/store.mjs';
import { createChatArchive, filterArchivedChats } from './lib/chat-archive.mjs';
import { createNativeCommandsRegistry, parseNativeSlashInvocation, NATIVE_CLI_PROVIDERS } from './lib/native-commands.mjs';
import { claimStateDirectory } from './lib/state-directory-owner.mjs';
import { installedStateDirectory } from './lib/state-migration.mjs';
import { createPsActivitySampler } from './lib/process-cpu.mjs';
import { createCliProcessJournal } from './lib/cli-process-journal.mjs';
import { spawnLocalCommand } from './lib/local-command.mjs';
import {
  DEFAULT_APPROVAL_TIMEOUT_SEC,
  MAX_APPROVAL_TIMEOUT_SEC,
  WAITING_FOR_APPROVAL,
  createApprovalBroker,
  createTurnDeadline,
  validApprovalTimeout,
  withApprovalNotices,
} from './lib/approvals.mjs';
import {
  interruptMessage,
  interruptWorker,
  finalizeAssistantToolEvents,
  noteRestart,
  reconcileRestart,
  recoveryPrompt,
  RESTART_NOTE,
  RESTART_STATUS,
  trimWorkerHistory,
} from './lib/restart-recovery.mjs';
import {
  DEFAULT_LOOP_INTERVAL_MS,
  MIN_LOOP_INTERVAL_MS,
  MAX_CODEX_NATIVE_CONTINUATIONS,
  DEFAULT_SCHEDULER_FALLBACK_WAKE_MS,
  MIN_SCHEDULER_WAKE_MS,
  MIN_SCHEDULER_DURATION_MS,
  MAX_SCHEDULER_DEMAND_RETRIES,
  providerGoalLoopCapability,
  resolveGoalExecutionMode,
  isGoalSlashMessage,
  isLoopSlashMessage,
  isSchedulerSlashMessage,
  parseGoalCommand,
  parseLoopCommand,
  parseSchedulerCommand,
  parseGoalOutcome,
  parseLoopOutcome,
  parseSchedulerOutcome,
  normalizeProviderGoalStatus,
  computeNextLoopFireAt,
  buildHarnessGoalPrompt,
  buildCodexGoalContinuationPrompt,
  buildLoopTurnPrompt,
  buildSchedulerTurnPrompt,
  formatGoalStatusText,
  formatLoopStatusText,
  formatSchedulerStatusText,
  formatIntervalMs,
} from './lib/goal-loop.mjs';
import {
  getGitDiffs,
  createLeadWorktree,
  stageLeadPr,
  WorktreeRefusedError,
  WorktreeIndeterminateError,
  isSafeGitBranchName,
} from './lib/git-worktree.mjs';
import {
  createCliDriver,
  probeAllDrivers,
  probeDriverHealth,
  DRIVER_SPECS,
  executeApiKeyTurn,
  executeCustomCliTurn,
} from './lib/engine-drivers.mjs';
import {
  createDoctorEngine,
  defaultDoctorPolicy,
} from './lib/doctor-engine.mjs';
import {
  createComputersStore,
  LOCAL_COMPUTER_ID,
  LOCAL_COMPUTER_NAME,
  VENDOR_TO_BIN,
  vendorsFromClis,
} from './lib/computers.mjs';
import {
  builtinCatalog,
  loadModelCatalog,
  findModel,
  effectiveEffort,
  launchModelId,
  effectiveSpeedTier,
  SPEED_NOTES,
  SPEED_TIERS,
} from './lib/model-catalog.mjs';
import { createResourceGuard, readLocalResources, resourceReading, validCpuPercent, DEFAULT_MAX_CPU_PERCENT, DEFAULT_MAX_CLIS, DEFAULT_LOAD_PER_CORE,
  DEFAULT_REMOTE_FALLBACK_SEC, REMOTE_PROBE_INTERVAL_MS, RESOURCE_CHECK_INTERVAL_MS } from './lib/resource-admission.mjs';
import { launchFields, launchScopeEquals, launchDefaults, launchOverridesFor, resolveLaunchLimits } from './lib/launch-policy.mjs';
import { stopRemoteLease } from './lib/remote-shell.mjs';
import { REMOTE_LEASE_MS, REMOTE_LIVE_LEASE_MS } from './lib/remote-lease.mjs';
import { TWIN_LABEL, TWIN_MAX_ROUNDS, twinLeadName, twinWorkPrompt, twinCheckPrompt, twinFixPrompt, twinStep } from './lib/fleet-twin.mjs';
import {
  DEFAULT_FLEET_LIMITS,
  DEFAULT_TECI_NODES,
  PARALLELISM_LEVELS,
  resolveParallelismAlias,
  normalizeParallelism,
  legacySpeedFor,
  parallelismLevels,
  normalizeFleetLimits,
  validateFleetLimitsPatch,
  fleetPolicy,
  isFleetMode,
  parseTeciNodesValue,
  normalizeTeciNodes,
  teciNodesPolicy,
  fxSignalForFleet,
  offParallelGuidance,
  nativeParallelGuidance,
  fleetWorkflowGuidance,
} from './lib/parallelism.mjs';
import {
  buildQuotaSaverSplitPlan,
  executeQuotaSaverSplitPlan,
} from './lib/fleet-teci-router.mjs';
import { buildFleetHooksObject, writeLeadFleetContextFile } from './lib/fleet-hooks.mjs';
import {
  prepareRuntimeOverlayStatic,
  resolveRuntimeOverlayTurnAsync,
  applyOverlayToPrompt,
} from './lib/runtime-overlay.mjs';
import {
  stampLimitStoppedReceipt,
} from './lib/subscription-limits.mjs';
import {
  createWorkerRunner,
  validateEffortForModel,
} from './lib/worker-runner.mjs';
import { diffState } from './lib/state-diff.mjs';
import {
  DEFAULT_TURN_TIMEOUT_SEC, parseTurnTimeoutSec, normalizeTurnTimeoutSec, turnTimeoutMs, timerSafeMs,
  turnLimitLabel as formatTurnLimitLabel, parseMaxContinuations, continuationLimit,
} from './lib/turn-defaults.mjs';
import { formatProviderWaitDuration, isLeadModelOutput, trackLeadTools } from './lib/lead-watchdog.mjs';
import { createAwayDigest, parseAwaySince } from './lib/away-digest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PACKAGE_VERSION = (() => { try { return String(JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.2.0'); } catch { return '0.2.0'; } })();
const WEB_DIR = path.join(ROOT_DIR, 'web');
const BOARD_CAPACITY = 300;
export function resolveHarnessStateDir() {
  return installedStateDirectory(ROOT_DIR);
}

const PROVIDERS = {
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    short: 'AGY',
    protocol: 'agy stream-json',
    model: '',
    models: [],
    color: '#38bdf8',
    connected: true,
    quotaRemainingPct: 76,
    note: 'External harness via native ACP & headless subagent',
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex',
    short: 'CDX',
    protocol: 'codex app-server',
    model: '',
    models: [],
    color: '#34d399',
    connected: true,
    quotaRemainingPct: 68,
    note: 'User subscription CLI — direct lead & frontier escalation',
  },
  grok: {
    id: 'grok',
    name: 'xAI Grok',
    short: 'GRK',
    protocol: 'grok acp stdio',
    model: '',
    models: [],
    color: '#c084fc',
    connected: true,
    quotaRemainingPct: 89,
    note: 'User subscription CLI — fast parallel sweeps',
  },
  claude: {
    id: 'claude',
    name: 'Claude Code',
    short: 'CLD',
    protocol: 'claude stream-json',
    model: '',
    models: [],
    color: '#fbbf24',
    connected: true,
    quotaRemainingPct: 54,
    note: 'User CLI session — deep architectural reasoning',
  },
  ollama: {
    id: 'ollama',
    name: 'BYO Local / Ollama',
    short: 'OLL',
    protocol: 'openai-sse-http',
    model: '',
    models: [],
    color: '#5eead4',
    connected: false,
    quotaRemainingPct: null,
    note: 'Optional local OpenAI-compatible or Ollama endpoint',
  },
  teci: {
    id: 'teci',
    name: 'TECI',
    short: 'TECI',
    protocol: 'teci.place_worker.v1',
    model: 'TECI',
    models: [
      { id: 'teci-preview', label: 'TECI', short: 'TECI', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', effortInModelId: false },
    ],
    color: '#2dd4bf',
    connected: true,
    quotaRemainingPct: 99,
    note: 'Optional hosted TECI research preview (off by default)',
  },
};

function applyModelCatalog(catalog, targetProviders = PROVIDERS) {
  for (const [vendor, list] of Object.entries(catalog || {})) {
    if (!targetProviders[vendor]) continue;
    targetProviders[vendor].models = list.map((m) => ({ ...m, efforts: [...(m.efforts || [])] }));
    targetProviders[vendor].model = list[0]?.label || targetProviders[vendor].name;
  }
}
applyModelCatalog(builtinCatalog(), PROVIDERS);

const MODEL_ALIASES = {
  claude: {
    'claude-opus-4-6': 'claude-opus-5-5',
    'claude-opus-5': 'claude-opus-5-5',
    'claude opus 4.6': 'claude-opus-5-5',
    'opus 4.6': 'claude-opus-5-5',
    'claude-sonnet-4-6': 'claude-sonnet-5-5',
    'claude sonnet 4.6': 'claude-sonnet-5-5',
    'sonnet 4.6': 'claude-sonnet-5-5',
    'claude-haiku-4-5': 'claude-haiku-5-5',
    'claude haiku 4.5': 'claude-haiku-5-5',
    'haiku 4.5': 'claude-haiku-5-5',
  },
  codex: {
    'gpt-5.3-codex': 'gpt-6.2-sol',
    'gpt-5.3 codex': 'gpt-6.2-sol',
    'gpt-5.3': 'gpt-6.2-sol',
    'gpt-5.3-codex-spark': 'gpt-6.2-astra',
    'gpt-5.3 spark': 'gpt-6.2-astra',
    'spark': 'gpt-6.2-astra',
    'gpt-6-astra': 'gpt-6.2-astra',
    'gpt-5.2-codex': 'gpt-6.1-sol',
    'gpt-5.2 codex': 'gpt-6.1-sol',
    'gpt-5.2': 'gpt-6.1-sol',
  },
  antigravity: {
    'gemini-4-neon-xhigh': 'gemini-4-neon',
    'gemini 4 neon xhigh': 'gemini-4-neon',
    'gem 4 xhigh': 'gemini-4-neon',
    'gemini-4-pro': 'gemini-4-carbon',
    'gemini 4 pro': 'gemini-4-carbon',
    'gem 4 pro': 'gemini-4-carbon',
    'gemini-3.8-flash': 'gemini-4-hydrogen',
    'gemini-4-flash': 'gemini-4-hydrogen',
    'gemini 4 flash': 'gemini-4-hydrogen',
    'gem 4 flash': 'gemini-4-hydrogen',
    'gemini-pro-orchestrator': 'gemini-pro-orchestrator-neon',
  },
  grok: {
    'grok-4.7-code': 'grok-4.7',
    'grok-4.7-fast': 'grok-4.7-build-fast',
    'grok fast': 'grok-4.7-build-fast',
  },
  teci: {
    'teci-2b-moe-v2.6': 'teci-preview',
    'teci-2b': 'teci-preview',
    'teci-2b-moe (0.35b)': 'teci-preview',
  },
};

function shortenModelLabel(modelId, fallback = 'Custom') {
  const raw = String(modelId || fallback).trim();
  const tail = raw.includes('/') ? raw.split('/').pop() : raw;
  return (tail || raw || fallback).slice(0, 22);
}

export function resolveProviderModel(providerId, requestedModel, providersMap = PROVIDERS) {
  const prov = providersMap[providerId] || providersMap.antigravity;
  const list = Array.isArray(prov.models) && prov.models.length > 0
    ? prov.models
    : [{ id: 'default', label: prov.model || prov.name, short: prov.short || 'Model', efforts: [], defaultEffort: null, effortInModelId: false }];
  if (typeof requestedModel === 'string' && requestedModel.trim()) {
    const q = requestedModel.trim();
    const ql = q.toLowerCase();
    const aliased = MODEL_ALIASES[prov.id]?.[ql] || q;
    const al = aliased.toLowerCase();
    const match = list.find((m) => m.id === aliased)
      || list.find((m) => m.id.toLowerCase() === al || m.label.toLowerCase() === al || m.short.toLowerCase() === al)
      || list.find((m) => m.id.toLowerCase() === ql || m.label.toLowerCase() === ql || m.short.toLowerCase() === ql);
    if (match) return { ...match, efforts: [...(match.efforts || [])] };
    if (providerId === 'ollama') {
      return { id: q, label: q, short: q.slice(0, 12), efforts: [], defaultEffort: null, effortInModelId: false };
    }
  }
  const first = list[0];
  return { ...first, efforts: [...(first.efforts || [])] };
}

function ensureLeadModelFields(lead, customProviders = [], providersMap = PROVIDERS) {
  if (!lead) return;
  if (!lead.computerId || typeof lead.computerId !== 'string') lead.computerId = LOCAL_COMPUTER_ID;
  if (!Number.isFinite(lead.totalTurns)) lead.totalTurns = 0;
  if (!Number.isFinite(lead.offloadedTurns)) lead.offloadedTurns = 0;
  if (!Number.isFinite(lead.offloadPct)) lead.offloadPct = 0;
  if (lead.provider === 'custom') {
    const cp = Array.isArray(customProviders)
      ? customProviders.find((c) => c.id === lead.customProviderId)
      : null;
    const modelId = (typeof lead.model === 'string' && lead.model.trim())
      ? lead.model.trim()
      : (cp?.model || 'custom-model');
    lead.model = modelId;
    lead.modelLabel = modelId;
    lead.modelShort = shortenModelLabel(modelId, cp?.label || 'Custom');
    lead.modelEfforts = [];
    lead.customProviderLabel = cp?.label || lead.customProviderLabel || 'Custom Agent';
    return;
  }
  if (!providersMap[lead.provider]) lead.provider = 'antigravity';
  lead.customProviderId = null;
  const resolved = resolveProviderModel(lead.provider, lead.model, providersMap);
  lead.model = resolved.id;
  lead.modelLabel = resolved.label;
  lead.modelShort = resolved.short;
  lead.modelEfforts = [...(resolved.efforts || [])];
  lead.effort = effectiveEffort(resolved, lead.effort);
}

function buildHandoffContext(lead, fromProviderLabel, opts = {}) {
  return buildConversationHandoff(lead, fromProviderLabel, {
    maxTurns: STATE_HANDOFF_OPTS.maxTurns,
    maxChars: STATE_HANDOFF_OPTS.maxChars,
    ...opts,
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

const gzipAsync = promisify(gzip);
const compressibleAssets = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg']);
const maxCachedAssetBytes = 1024 * 1024;
const staticAssets = new Map();

function acceptsGzip(header) {
  let wildcard = false;
  for (const entry of String(header || '').toLowerCase().split(',')) {
    const [coding, ...parameters] = entry.trim().split(';');
    const quality = parameters.map(value => value.trim()).find(value => value.startsWith('q='));
    const acceptable = quality === undefined || Number(quality.slice(2)) > 0;
    if (coding.trim() === 'gzip') return acceptable;
    if (coding.trim() === '*') wildcard = acceptable;
  }
  return wildcard;
}

async function readStaticAsset(filePath, stat, ext) {
  const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const cached = staticAssets.get(filePath);
  if (cached?.key === key) return cached.asset;

  const asset = (async () => {
    const raw = await fs.promises.readFile(filePath);
    const compressed = raw.length >= 1024 && compressibleAssets.has(ext)
      ? await gzipAsync(raw, { level: 6 })
      : null;
    const hash = crypto.createHash('sha256').update(raw).digest('base64url');
    return { raw, compressed, hash };
  })();
  const entry = { key, asset };
  staticAssets.delete(filePath);
  staticAssets.set(filePath, entry);
  if (staticAssets.size > 32) staticAssets.delete(staticAssets.keys().next().value);
  try {
    return await asset;
  } catch (err) {
    if (staticAssets.get(filePath) === entry) staticAssets.delete(filePath);
    throw err;
  }
}

function nowIso(offsetSec = 0) {
  return new Date(Date.now() + offsetSec * 1000).toISOString();
}

export function formatHubUrl(host, port) {
  return `http://${isIPv6(host) ? `[${host}]` : host}:${port}`;
}

// Local-only request guard (server/lib/local-request-guard.mjs): refuses re-pointed Host headers and
// requests made by a page from another site.
export { isTrustedLocalRequest };

// The local API's operator token (server/lib/operator-auth.mjs) travels over plain HTTP: anyone who can
// see traffic to the listening address can capture it and start turns that run commands as this user.
// So the hub listens on loopback only, unless the operator opts in.
export function isLoopbackBindHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || h === '::1' || /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h);
}

function networkBindRefused(host) {
  return Object.assign(new Error(
    `TEHarness listens on this computer only (127.0.0.1), and ${host} is reachable from other computers. `
    + 'Its sign-in token travels unencrypted over plain HTTP, so anyone on that network could capture it and run commands here. '
    + 'To use this hub from another computer, run "teharness connect --ssh <this computer>" there, or use TEHarness Connect. '
    + 'To accept the risk on a network you fully control, set TEHARNESS_ALLOW_NETWORK_BIND=1.'
  ), { code: 'NETWORK_BIND_REFUSED' });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    req.setEncoding('utf8');
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = scrubWorkerRunTokens(JSON.stringify(data));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

const UI_BUILD_FILES = ['index.html', 'app.css', 'app.js', 'collective-field.js', 'state-stream.js',
  'native-workspaces.js', 'workspace-dialog.js', 'vault.js', 'vault-chat.js', 'workspaces.js', 'away.js', 'away-format.js', 'needs.js', 'needs-view.js',
  'subscription-wait.js', 'turn-note.js', 'turn-timeline.js', 'launch-capacity.js', 'assets/brand-icon-needs.svg'];
let uiBuildCache = { key: '', id: '' };
// Every push carries the UI build id; the files are hashed again only when one changed on disk.
function computeUiBuildId() {
  let key = '';
  for (const name of UI_BUILD_FILES) {
    try {
      const st = fs.statSync(path.join(WEB_DIR, name));
      key += `${name}:${st.size}:${st.mtimeMs};`;
    } catch {
      key += `${name}:-;`; // Missing UI asset during partial checkouts.
    }
  }
  if (key === uiBuildCache.key) return uiBuildCache.id;
  const hash = crypto.createHash('sha256');
  for (const name of UI_BUILD_FILES) {
    try {
      hash.update(fs.readFileSync(path.join(WEB_DIR, name)));
    } catch {}
  }
  uiBuildCache = { key, id: hash.digest('hex').slice(0, 12) };
  return uiBuildCache.id;
}

function normalizeExecMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'live' || s === 'live-cli' ? 'live-cli' : 'preview';
}

const MAX_THINKING_CHARS = 4000;
const MAX_TOOL_EVENTS = 40;

function summarizeToolInput(input) {
  if (input === undefined || input === null) return '';
  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else if (Array.isArray(input)) {
    raw = input.map((x) => String(x ?? '')).join(' ');
  } else if (typeof input === 'object') {
    const where = input.path ?? input.file ?? input.file_path;
    // A search names what it looks for and where ("reconcileFinal in server"); a fetch names its URL.
    const candidate = typeof input.pattern === 'string'
      ? `${input.pattern}${typeof where === 'string' && where ? ` in ${where}` : ''}`
      : (input.command ?? input.cmd ?? where ?? input.query ?? input.url ?? input.description);
    if (typeof candidate === 'string') raw = candidate;
    else if (Array.isArray(candidate)) raw = candidate.map((x) => String(x ?? '')).join(' ');
    else {
      try { raw = JSON.stringify(input); } catch { raw = ''; }
    }
  } else {
    raw = String(input);
  }
  return scrubSecrets(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
}

function pushBoundedToolEvent(list, entry) {
  list.push(entry);
  while (list.length > MAX_TOOL_EVENTS) {
    const completedIdx = list.findIndex((item) => item && item.status !== 'running');
    if (completedIdx >= 0) list.splice(completedIdx, 1);
    else list.shift();
  }
}

// Read cumulative user+system CPU ticks across a process and its descendants on Linux (/proc).
// Returns a non-negative number while the process tree is alive, or null if exited/unsupported.
export function readProcessTreeCpuTicks(rootPid, options) {
  return readProcessTreeActivity(rootPid, options)?.cpuTicks ?? null;
}

export function readProcessTreeActivity(rootPid, { maxPids = 32 } = {}) {
  if (process.platform !== 'linux') return null;
  const pidNum = Number(rootPid);
  if (!Number.isSafeInteger(pidNum) || pidNum <= 0) return null;
  const limit = Math.max(1, Math.min(128, Math.round(Number(maxPids) || 32)));
  const visited = new Set([pidNum]);
  const queue = [pidNum];

  while (queue.length > 0 && visited.size < limit) {
    const cur = queue.shift();
    let tasks = [];
    try {
      tasks = fs.readdirSync(`/proc/${cur}/task`);
    } catch {
      continue;
    }
    for (const tid of tasks) {
      if (visited.size >= limit) break;
      try {
        const raw = fs.readFileSync(`/proc/${cur}/task/${tid}/children`, 'utf8').trim();
        if (!raw) continue;
        for (const tok of raw.split(/\s+/)) {
          const childPid = Number(tok);
          if (Number.isSafeInteger(childPid) && childPid > 0 && !visited.has(childPid)) {
            visited.add(childPid);
            queue.push(childPid);
            if (visited.size >= limit) break;
          }
        }
      } catch {
        // Child or thread exited mid-scan.
      }
    }
  }

  let cpuTicks = 0;
  let identity = null;
  let hasLiveChildren = false;
  for (const pid of visited) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx < 0) continue;
      const fields = stat.slice(closeIdx + 1).trim().split(/\s+/);
      // Fields after ")": [0]=state, ..., [11]=utime, [12]=stime, [13]=cutime, [14]=cstime.
      const utime = Number(fields[11]) || 0;
      const stime = Number(fields[12]) || 0;
      const cutime = Number(fields[13]) || 0;
      const cstime = Number(fields[14]) || 0;
      if (/^[XZ]/.test(fields[0]) || !fields[19]) continue;
      cpuTicks += utime + stime + cutime + cstime;
      if (pid === pidNum) identity = fields[19];
      else hasLiveChildren = true;
    } catch {
      // Process exited before /proc/<pid>/stat was read.
    }
  }
  return identity === null ? null : { cpuTicks, identity, hasLiveChildren };
}

const MANAGE_LEADS_NOTE = 'Manage My Leads ON — new requests stay on the addressed lead when it can run. If its subscription is unavailable, an opted-in request can go to a ready lead in the same workspace.';

function summarizeLeadQueue(lead) {
  const items = lead.queue || [];
  return {
    count: items.length,
    // Same-length edits past the preview window still change the last FIFO ticket.
    ...(items.length > 3 ? { lastId: items.at(-1).id } : {}),
    previews: items.slice(0, 3).map(({ id, text, at, statusLine }) => {
      const preview = scrubSecrets(text.slice(0, 256)).replace(/\s+/g, ' ').trim();
      return { id, at, preview: preview.length > 80 ? `${preview.slice(0, 79)}…` : preview,
        ...(statusLine ? { statusLine } : {}) };
    }),
  };
}

function assistantHasVisibleOutput(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.text === 'string' && msg.text.trim().length > 0) return true;
  if (typeof msg.thinking === 'string' && msg.thinking.trim().length > 0) return true;
  if (Array.isArray(msg.toolEvents) && msg.toolEvents.length > 0) return true;
  if (Array.isArray(msg.approvalNotices) && msg.approvalNotices.length > 0) return true;
  if (msg.failover || msg.modelFailover || msg.timeLimit || msg.waitingForApproval) return true;
  return false;
}

function runMatchesExpectedReply(run, expectedReplyId) {
  if (!expectedReplyId) return true;
  if (!run) return false;
  if (run.assistantMsg?.id === expectedReplyId) return true;
  return Boolean(run.replyIds?.has(expectedReplyId));
}

function stripCommittedSteerPrefix(carry, committedTexts, committedSegments) {
  const raw = String(carry || '');
  if (!raw.trim()) return '';
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const normRaw = norm(raw);
  const matchPrefix = (rem, candidate) => {
    const p = String(candidate || '').trim();
    if (!p) return null;
    const trimmed = rem.trimStart();
    if (!trimmed) return null;
    if (trimmed.startsWith(p)) return trimmed.slice(p.length);
    if (norm(trimmed) === norm(p)) return '';
    return null;
  };
  if (Array.isArray(committedTexts) && committedTexts.length > 0) {
    let rem = raw;
    let strippedAny = false;
    for (const part of committedTexts) {
      const p = String(part || '').trim();
      if (!p) continue;
      if (!rem.trimStart()) break;
      let next = matchPrefix(rem, p);
      if (next === null && p.includes('\n\n---\n\n')) {
        const tail = p.split('\n\n---\n\n').at(-1);
        next = matchPrefix(rem, tail);
      }
      if (next !== null) {
        rem = next;
        strippedAny = true;
      } else {
        break;
      }
    }
    if (strippedAny) return rem.trim();
    const lastCommitted = committedTexts.filter((t) => typeof t === 'string' && t.trim()).at(-1);
    if (lastCommitted) {
      const next = matchPrefix(raw, lastCommitted);
      if (next !== null) return next.trim();
    }
  }
  if (Array.isArray(committedSegments) && committedSegments.length > 0) {
    const lastSeg = committedSegments.filter((s) => typeof s === 'string' && s.trim()).at(-1);
    if (lastSeg) {
      const next = matchPrefix(raw, lastSeg);
      if (next !== null) return next.trim();
    }
  }
  return raw;
}

function computeCodexPostSteerText(items, preSteerItemTexts) {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const agentMsgs = items.filter((item) => item && item.type === 'agentMessage');
  if (agentMsgs.length === 0) return undefined;
  const postMsgs = [];
  for (const item of agentMsgs) {
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null;
    const text = scrubSecrets(String(item.text ?? ''));
    if (id && preSteerItemTexts.has(id)) {
      const already = preSteerItemTexts.get(id);
      if (text === already || text.trim() === already.trim()) continue;
      if (text.startsWith(already)) {
        const tail = text.slice(already.length);
        if (tail.trim()) postMsgs.push({ ...item, text: tail });
      }
      continue;
    }
    postMsgs.push({ ...item, text });
  }
  if (postMsgs.length === 0) return '';
  const finals = postMsgs.filter((item) => item.phase === 'final_answer');
  if (finals.length) return finals.map((item) => item.text ?? '').filter(Boolean).join('\n\n');
  const legacy = postMsgs.filter((item) => !item.phase).at(-1);
  return legacy?.text ?? '';
}

function markLeadTurnInterrupted(assistantMsg, workerObj, reason, turnMessages = null) {
  if (workerObj?.status === 'running') {
    workerObj.status = 'interrupted';
    workerObj.checks.push('interrupted');
    workerObj.logs.push(`[interrupt] ${reason}`);
  }
  if (Array.isArray(turnMessages)) {
    for (const seg of turnMessages) {
      if (seg && seg !== assistantMsg) finalizeAssistantToolEvents(seg, false);
    }
  }
  if (assistantMsg?.streaming) {
    assistantMsg.streaming = false;
    assistantMsg.completedAt = nowIso();
    assistantMsg.turnStatus = 'interrupted';
    assistantMsg.statusLine = '';
    finalizeAssistantToolEvents(assistantMsg, false);
    for (const step of assistantMsg.steps || []) {
      if (step.status === 'running' || step.status === 'pending') {
        step.status = 'stopped';
        step.detail = 'interrupted';
      }
    }
    assistantMsg.text = [assistantMsg.text, `Turn interrupted (${reason}).`].filter(Boolean).join('\n\n');
  }
}

const nativeProcessActivity = process.platform === 'darwin'
  ? createPsActivitySampler()
  : process.platform === 'linux' ? readProcessTreeActivity : null;

function utcDayKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

// Offload metrics creation & migration live in ./lib/real-savings-meter.mjs

function formatPlainCliError(rawErr, providerName = 'CLI', binName = '') {
  const raw = scrubSecrets(String(rawErr?.message ?? rawErr ?? '')).trim();
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim() && !/^\s+at\s+/.test(l)) || '';
  const cleaned = firstLine
    .replace(/^(?:Error|TypeError|RangeError):\s*/i, '')
    .replace(/\s*(?:·\s*)?setsid: child \d+ did not exit normally(?::[^·]*)?/gi, '')
    .trim();
  if (/\bENOENT\b/i.test(cleaned)) {
    const target = binName || providerName;
    return `Could not find "${target}" on PATH. Install it or choose another vendor in TELogins.`;
  }
  if (/\bEACCES\b/i.test(cleaned)) {
    const target = binName || providerName;
    return `Permission denied while starting "${target}". Check that the binary is executable.`;
  }
  if (/\bECONNREFUSED\b/i.test(cleaned)) {
    return `Could not connect to the ${providerName} endpoint (connection refused). Verify the service is running.`;
  }
  if (/\bETIMEDOUT\b|\bAbortError\b/i.test(cleaned)) {
    return `${providerName} timed out before finishing the turn. Try again or increase the turn time limit in Settings.`;
  }
  if (!cleaned) {
    return `${providerName} exited without completing the turn.`;
  }
  return cleaned.length > 260 ? `${cleaned.slice(0, 257)}…` : cleaned;
}

// Token extraction and frontier USD valuation live in ./lib/real-savings-meter.mjs

function createInitialState({
  apiEndpoint = DEFAULT_TECI_API_URL,
  localEndpoint = '',
  execMode = 'preview',
  turnTimeoutSec = DEFAULT_TURN_TIMEOUT_SEC,
  actPermission = 'accept-edits',
} = {}) {
  const normalizedExecMode = normalizeExecMode(execMode);
  const isLiveStart = normalizedExecMode === 'live-cli';
  return {
    version: PACKAGE_VERSION,
    brand: 'TEHarness',
    execMode: normalizedExecMode,
    resumeOnRestart: true,
    approvalTimeoutSec: DEFAULT_APPROVAL_TIMEOUT_SEC,
    maxLoadPerCore: DEFAULT_LOAD_PER_CORE,
    maxCpuPercent: DEFAULT_MAX_CPU_PERCENT,
    maxConcurrentClis: DEFAULT_MAX_CLIS,
    remoteFallbackSec: DEFAULT_REMOTE_FALLBACK_SEC,
    uiTheme: 'dark',
    turnTimeoutSec: normalizeTurnTimeoutSec(turnTimeoutSec, DEFAULT_TURN_TIMEOUT_SEC),
    actPermission, // 'ask' | 'accept-edits' | 'full'
    microVmMode: false, // Default off (lightweight fenced folders + OS fence, not encrypted on disk); opt-in KVM + LUKS2 MicroVM mode
    fleetLimits: { ...DEFAULT_FLEET_LIMITS },
    automaticComputeManagement: true,
    autoManageLeads: false, // Default: Direct user-spawned leads; opt-in: Manage My Leads
    autoManageNote: 'Direct mode active — you spawn and steer each lead directly. Manage My Leads allows subscription fallback for new requests.',
    activeLeadId: isLiveStart ? null : 'lead-api',
    sideLeadIds: isLiveStart ? [] : ['lead-dag'],
    sideChatsExplicit: false,
    workspaces: [],
    savings: {
      savedUsd: 0,
      apiTokensIn: 0,
      apiTokensOut: 0,
      cliTokensIn: 0,
      cliTokensOut: 0,
      totalCliTokens: 0,
      totalApiTokens: 0,
      totalTokens: 0,
    },
    offloadPolicy: {
      mode: 'auto', // 'auto' | 'teci-api' | 'teci-local' | 'frontier-only'
      apiEndpoint,
      localEndpoint,
      apiPricePerMillionUsd: 0,
      frontierAvgPerMillionUsd: 9.0,
      clopperPearsonAlpha: 0.05,
      lcbThreshold: 0.85,
      metrics: createZeroOffloadMetrics(),
      taskClasses: [
        { id: 'verify-draft', label: 'Verification & Test Drafts', route: 'teci-api', lcb95: 0.94, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'receipt-draft', label: 'JSON / Receipt Schemas', route: 'teci-api', lcb95: 0.96, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'triage', label: 'Log Triage & Ask Routing', route: 'teci-api', lcb95: 0.91, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'code-micro', label: 'Scoped Micro-Code (≤3 files)', route: 'teci-api', lcb95: 0.87, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'math-micro', label: 'Symbolic & Math Checks', route: 'teci-api', lcb95: 0.89, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'summarize', label: 'Diff & Context Digestion', route: 'teci-api', lcb95: 0.95, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'multi-file', label: 'Multi-File Refactors (>3 files)', route: 'frontier', lcb95: null, n: 0, avgLatencyMs: null, status: 'fail-closed' },
        { id: 'high-stakes', label: 'Deploy / Auth / Billing / Secrets', route: 'frontier', lcb95: null, n: 0, avgLatencyMs: null, status: 'fail-closed' },
      ],
    },
    activationLayer: {
      formula: 'API-calibrated t(x) wake/sleep presets + fail-closed risk guard (local fallback when offline)',
      source: 'local-fallback',
      preset: 'auto', // 'saver' | 'auto' | 'frontier'
      riskContext: 'standard', // 'standard' | 'high-stakes'
      manualOverrideEnabled: false,
      units: [
        { id: 'act-teci-gate', name: 'TECI Gate Router', kind: 'teci', provider: 'teci', a_u: 0.96, t_base: 0.25, t_wake: 0.25, t_sleep: 0.17, manual_t: null, d_gamma: 0, d_quota: 0, d_risk: 0, d_preset: 0, state: 'AWAKE', wakeRatePct: 98, sleepSavedK: 0, note: 'Always-warm placement router gating sleeping worker tiers' },
        { id: 'act-teci-verify', name: 'TECI Verifier Pool (16n)', kind: 'teci', provider: 'teci', a_u: 0.88, t_base: 0.54, t_wake: 0.54, t_sleep: 0.46, manual_t: null, d_gamma: 0, d_quota: 0, d_risk: 0, d_preset: 0, state: 'AWAKE', wakeRatePct: 42, sleepSavedK: 640, note: 'Wakes on checkable f(x) micro-contracts & test suites' },
        { id: 'act-agy-lead', name: 'Antigravity Lead (agy acp)', kind: 'frontier', provider: 'antigravity', a_u: 0.81, t_base: 0.66, t_wake: 0.64, t_sleep: 0.56, manual_t: null, d_gamma: -0.02, d_quota: 0, d_risk: 0, d_preset: 0, state: 'AWAKE', wakeRatePct: 31, sleepSavedK: 920, note: 'Wakes on architecture, multi-file edits, or high-stakes ops' },
        { id: 'act-codex-dag', name: 'Codex DAG Worker Pool', kind: 'frontier', provider: 'codex', a_u: 0.58, t_base: 0.70, t_wake: 0.68, t_sleep: 0.60, manual_t: null, d_gamma: -0.02, d_quota: 0, d_risk: 0, d_preset: 0, state: 'SLEEP', wakeRatePct: 24, sleepSavedK: 1180, note: 'Sleeping (0 tok/min) — wakes if LCB fails or diff >3 files' },
        { id: 'act-grok-sweep', name: 'Grok Parallel Sweepers', kind: 'frontier', provider: 'grok', a_u: 0.52, t_base: 0.72, t_wake: 0.70, t_sleep: 0.62, manual_t: null, d_gamma: -0.02, d_quota: 0, d_risk: 0, d_preset: 0, state: 'SLEEP', wakeRatePct: 18, sleepSavedK: 870, note: 'Sleeping (0 tok/min) — wakes on wide multi-repo search' },
        { id: 'act-auto-coord', name: 'Manage-My-Leads Coordinator', kind: 'coordinator', provider: 'teci', a_u: 0.24, t_base: 0.82, t_wake: 0.82, t_sleep: 0.74, manual_t: null, d_gamma: 0, d_quota: 0, d_risk: 0, d_preset: 0, state: 'SLEEP', wakeRatePct: 5, sleepSavedK: 1540, note: 'Dormant in Direct mode; wakes when Manage-My-Leads is ON' },
      ],
    },
    providers: structuredClone(PROVIDERS),
    board: isLiveStart ? [] : [
      {
        id: 'b-101',
        at: nowIso(-820),
        author: 'lead-dag',
        provider: 'codex',
        tag: 'CONTRACT',
        text: 'Contract preflight caught 2 duplicate checks before dispatch; compact f(x) envelope verified with 0 open points.',
      },
      {
        id: 'b-102',
        at: nowIso(-410),
        author: 'lead-api',
        provider: 'antigravity',
        tag: 'OFFLOAD',
        text: 'Routed 16-node verification tree to TECI Offload API (shared-prefix KV cache enabled). Saved ~148K frontier tokens.',
      },
      {
        id: 'b-103',
        at: nowIso(-150),
        author: 'lead-ui',
        provider: 'grok',
        tag: 'UI',
        text: 'Pinned side lead chat windows synced with Terminal UI SSE bus; keyboard shortcuts Alt+1..6, Alt+A, and Alt+V verified.',
      },
    ],
    leads: isLiveStart ? [] : [
      {
        id: 'lead-api',
        name: 'API & Offload Bridge',
        provider: 'antigravity',
        computerId: LOCAL_COMPUTER_ID,
        computerName: LOCAL_COMPUTER_NAME,
        accountId: null,
        model: 'gemini-4-neon',
        modelLabel: 'Gemini 4 Neon',
        modelShort: 'Gem 4 Neon',
        workspace: '~/workspace/teharness',
        branch: 'feat/place-worker-v1',
        status: 'ready',
        demoAutoRouteBusy: true,
        mode: 'ACT',
        effort: 'high',
        parallelism: 'extra',
        agents: 16,
        unread: 0,
        offloadPct: 0,
        tokensSavedK: 0,
        totalTurns: 0,
        offloadedTurns: 0,
        prStatus: null,
        messages: [
          {
            id: 'm-1',
            role: 'user',
            at: nowIso(-900),
            mode: 'ACT',
            effort: 'high-fast',
            text: 'Wire the unified `/v1/teci/place-worker` placement client so direct leads automatically offload checkable f(x) micro-contracts to TECI and fail closed to our own subscriptions on high-stakes ops.',
          },
          {
            id: 'm-2',
            role: 'assistant',
            at: nowIso(-760),
            elapsedSec: 4.8,
            provider: 'antigravity',
            providerLabel: 'Antigravity',
            model: 'Gemini 4 Neon',
            modelId: 'gemini-4-neon-xhigh',
            modelLabel: 'Gemini 4 Neon',
            modelShort: 'Gem 4 Neon',
            routeBadge: 'Frontier Lead + TECI 16n Offload',
            steps: [
              { label: 'Contract Preflight', status: 'done', detail: '0 open · 312 B' },
              { label: 't(x) Activation Gate', status: 'done', detail: 'preset=auto · 16n offload' },
              { label: 'Execute 16n Verifier Tree', status: 'done', detail: '0.84s · 28.6x prefill' },
              { label: 'Emit f(x) Receipt', status: 'done', detail: 'fc_place_v1_01 · verified ✓' },
            ],
            text: `Implemented the \`teci.place_worker.v1\` client bridge in \`server/lib/api-client.mjs\` with open-core \`f(x)\` contract validation in \`server/lib/fx-contract.mjs\`.\n\n\`\`\`js\n// Public f(x) preflight + offload placement check\nconst plan = classifyTaskPlacement(prompt, {\n  mode: 'ACT',\n  apiStatus: 'free-tier',\n});\nif (plan.failClosed) routeToFrontier(plan);\n\`\`\`\n\n- **Local TELogins router:** Detects installed CLIs (\`agy\`, \`codex\`, \`claude\`, \`grok\`) via \`PATH\` only without reading vendor OAuth tokens; stores masked keys in \`state/telogins-local.json\` (\`0600\`).\n- **Fail-closed guard:** High-stakes markers (\`deploy\`, \`billing\`, \`oauth\`, \`secrets\`, \`>3 files\`) always stay on your connected frontier CLI.\n- **Offloaded checks:** Dispatched 16-node TECI verification tree — **all checks passed in 0.84s** under the free hosted TECI research preview.`,
            contract: {
              schema: 'teaa.fx.receipt.v1',
              id: 'fc_place_v1_01',
              title: 'Verify placement client + fail-closed markers',
              placement: 'TECI 16-node tree',
              checks: [
                { name: 'contract-preflight (0 open)', pass: true },
                { name: 'high-stakes-fail-closed', pass: true },
                { name: 'no-secrets-scan', pass: true },
              ],
              savedTokensK: 148,
              elapsedSec: 0.84,
            },
          },
        ],
        asks: [
          {
            id: 'ask-1',
            worker: 'worker-offload-client',
            at: nowIso(-180),
            summary: 'Enable optional hosted TECI research preview (free, off by default) for checkable micro-contracts?',
            options: ['Keep Direct CLIs only (Recommended)', 'Enable free hosted TECI preview'],
            resolved: false,
            answer: null,
          },
        ],
        workers: [
          {
            id: 'w-101',
            name: 'contract-verifier',
            role: 'Verifier Tree (16n)',
            placement: 'teci',
            nodes: 16,
            status: 'done',
            elapsedSec: 0.84,
            checks: ['preflight-0-open', 'no-secrets'],
            kvSavings: '28.6x prefill',
            logs: [
              '[preflight] f(x) contract validated: 0 open points, 312 B envelope',
              '[offload] Dispatched 16-seat verification tree (28.6x shared-prefix prefill)',
              '[receipt] teaa.fx.receipt.v1 PASS in 0.84s — saved ~148K frontier tokens ✓',
            ],
          },
          {
            id: 'w-102',
            name: 'agy-acp-relay',
            role: 'ACP Subagent Adapter',
            placement: 'frontier',
            provider: 'antigravity',
            nodes: 1,
            status: 'running',
            elapsedSec: 19.2,
            checks: ['handshake-test', 'no-token-read'],
            kvSavings: 'Frontier lead',
            logs: [
              '[cli] Detected local agy binary on PATH (readsVendorOAuth=false)',
              '[acp] Handshake verified over stdio transport on branch feat/place-worker-v1',
              '[stream] Awaiting scoped diff verification from frontier lead…',
            ],
          },
          {
            id: 'w-103',
            name: 'schema-guard-check',
            role: 'Pre-Dispatch AST Guard',
            placement: 'teci',
            nodes: 4,
            status: 'done',
            elapsedSec: 0.31,
            checks: ['json-strict', 'anti-repeat'],
            kvSavings: '14.5x prefill',
            logs: [
              '[ast] Checked 4 module exports against teci.place_worker.v1 schema',
              '[guard] Confirmed 0 duplicate checks and 0 high-stakes marker violations',
              '[done] Schema guard passed in 0.31s (14.5x prefill reuse) ✓',
            ],
          },
        ],
        diffs: [
          {
            file: 'server/lib/fx-contract.mjs',
            added: 142,
            removed: 11,
            status: 'modified',
            hunk: `@@ -84,6 +84,22 @@ export function classifyTaskPlacement(promptText, opts) {
   const preflight = preflightContract({ title: promptText, mode: opts.mode });
   if (preflight.failClosed || opts.policyMode === 'frontier-only') {
-    return { offloaded: false, reason: 'POLICY_DEFAULT' };
+    return {
+      offloaded: false,
+      failClosed: true,
+      failClosedReason: preflight.highStakes.reason || 'POLICY_FRONTIER_ONLY',
+      savedTokensK: 0,
+    };
   }
+  return {
+    offloaded: true,
+    failClosed: false,
+    taskClass: 'verify-draft',
+    nodes: 16,
+    preflight,
+  };
 }`,
          },
          {
            file: 'server/lib/telogins-local.mjs',
            added: 68,
            removed: 0,
            status: 'added',
            hunk: `@@ -0,0 +1,18 @@
+// Detects user's own installed CLIs via PATH only.
+// Strictly never reads vendor OAuth tokens or pools credentials across users.
+export function detectCliOnPath(binName) {
+  return {
+    bin: binName,
+    installed: true,
+    readsVendorOAuth: false,
+  };
+}`,
          },
        ],
      },
      {
        id: 'lead-dag',
        name: 'Contract Core',
        provider: 'codex',
        computerId: LOCAL_COMPUTER_ID,
        computerName: LOCAL_COMPUTER_NAME,
        accountId: null,
        model: 'gpt-6.2-sol',
        modelLabel: 'GPT-6.2 Sol',
        modelShort: 'GPT-6.2 Sol',
        workspace: '~/workspace/teharness',
        branch: 'feat/teaa-fx-core',
        status: 'ready',
        mode: 'ACT',
        effort: 'xhigh',
        parallelism: 'auto',
        agents: 8,
        unread: 0,
        offloadPct: 0,
        tokensSavedK: 0,
        totalTurns: 0,
        offloadedTurns: 0,
        prStatus: null,
        messages: [
          {
            id: 'm-201',
            role: 'user',
            at: nowIso(-640),
            mode: 'ACT',
            effort: 'xhigh-normal',
            text: 'Keep direct user-spawned leads as the default execution path while keeping the automated coordinator mountable as the opt-in "Manage My Leads" toggle.',
          },
          {
            id: 'm-202',
            role: 'assistant',
            at: nowIso(-520),
            elapsedSec: 6.1,
            provider: 'codex',
            providerLabel: 'OpenAI Codex',
            model: 'GPT-6.2 Sol',
            modelId: 'gpt-6.2-sol',
            modelLabel: 'GPT-6.2 Sol',
            modelShort: 'GPT-6.2 Sol',
            routeBadge: 'Direct Lead · Contract Core',
            steps: [
              { label: 'Contract Preflight', status: 'done', detail: '0 open · 248 B' },
              { label: 't(x) Activation Gate', status: 'done', detail: 'preset=auto · 8n verifier' },
              { label: 'Execute 8n Verifier Tree', status: 'done', detail: '0.52s · 12.0x prefill' },
              { label: 'Emit f(x) Receipt', status: 'done', detail: 'fc_teaa_core_02 · verified ✓' },
            ],
            text: `Carved out the standalone **Contract Core** (\`preflight\`, \`fail-closed guard\`, \`receipt builder\`, \`board\`) with zero mandatory coordinator lock-in.\n\n- **Direct mode (default):** Zero background wake loops, zero ghost resumes, zero mandatory orchestration overhead.\n- **Opt-in "Manage My Leads":** Mounted cleanly behind the toggle whenever a user wants automated cross-lead routing.\n- **Contract Preflight:** Active across all leads with deduplicated checks and \`0\` open review points.`,
            contract: {
              schema: 'teaa.fx.receipt.v1',
              id: 'fc_teaa_core_02',
              title: 'Isolate f(x) contract core + opt-in coordinator',
              placement: 'TECI 8-node verifier',
              checks: [
                { name: 'contract-preflight (0 open)', pass: true },
                { name: 'zero-external-deps', pass: true },
              ],
              savedTokensK: 94,
              elapsedSec: 0.52,
            },
          },
        ],
        asks: [],
        workers: [
          {
            id: 'w-201',
            name: 'contract-preflight',
            role: 'Contract Preflight Check',
            placement: 'teci',
            nodes: 4,
            status: 'done',
            elapsedSec: 0.24,
            checks: ['0 openPoints', 'no-dupes'],
            kvSavings: '11.2x prefill',
            logs: [
              '[preflight] Deduplicated 2 redundant assertions before dispatch',
              '[contract] Verified openPoints=0 on feat/teaa-fx-core envelope',
              '[done] Completed 4-seat preflight sweep in 0.24s ✓',
            ],
          },
          {
            id: 'w-202',
            name: 'receipt-schema-audit',
            role: 'f(x) Receipt Verifier',
            placement: 'teci',
            nodes: 4,
            status: 'done',
            elapsedSec: 0.41,
            checks: ['schema-valid', 'fail-closed-ok'],
            kvSavings: '12.0x prefill',
            logs: [
              '[schema] Validated teaa.fx.receipt.v1 required fields across 4 leads',
              '[safety] Verified high-stakes markers route strictly fail-closed',
              '[done] Receipt audit passed in 0.41s (12.0x prefill) ✓',
            ],
          },
        ],
        diffs: [
          {
            file: 'core/auto-coordinator-plugin.mjs',
            added: 96,
            removed: 0,
            status: 'added',
            hunk: `@@ -0,0 +1,16 @@
+export function createAutoCoordinator({ enabled = false, leads, board }) {
+  return {
+    enabled,
+    routeIncoming(prompt) {
+      if (!this.enabled) {
+        return { delegated: false, reason: 'DIRECT_LEAD_MODE' };
+      }
+      const target = selectLeastLoadedLead(leads, prompt);
+      board.post({ author: 'teharness-auto', tag: 'ROUTE', text: \`Routed task to \${target.name}\` });
+      return { delegated: true, leadId: target.id };
+    },
+  };
+}`,
          },
        ],
      },
      {
        id: 'lead-ui',
        name: 'Harness GUI & TUI',
        provider: 'grok',
        computerId: LOCAL_COMPUTER_ID,
        computerName: LOCAL_COMPUTER_NAME,
        accountId: null,
        model: 'grok-4.7',
        modelLabel: 'Grok 4.7',
        modelShort: 'Grok 4.7',
        workspace: '~/workspace/teharness',
        branch: 'feat/gui-and-tui',
        status: 'ready',
        demoAutoRouteBusy: true,
        mode: 'ACT',
        effort: 'high',
        parallelism: 'max',
        agents: 12,
        unread: 1,
        offloadPct: 0,
        tokensSavedK: 0,
        totalTurns: 0,
        offloadedTurns: 0,
        prStatus: null,
        messages: [
          {
            id: 'm-301',
            role: 'user',
            at: nowIso(-420),
            mode: 'ACT',
            effort: 'high-ultrafast',
            text: 'Hillclimb both TEHarness GUI and TEHarness TUI with individual lead chat windows on the side and a shared real-time event stream.',
          },
          {
            id: 'm-302',
            role: 'assistant',
            at: nowIso(-290),
            elapsedSec: 3.4,
            provider: 'grok',
            providerLabel: 'xAI Grok',
            model: 'Grok 4.7',
            modelId: 'grok-4.7',
            modelLabel: 'Grok 4.7',
            modelShort: 'Grok 4.7',
            routeBadge: 'Direct Lead + UI Verifier',
            steps: [
              { label: 'Contract Preflight', status: 'done', detail: '0 open · 274 B' },
              { label: 't(x) Activation Gate', status: 'done', detail: 'preset=auto · 8n verifier' },
              { label: 'Execute 8n UI Verifier', status: 'done', detail: '0.45s · 16.4x prefill' },
              { label: 'Emit f(x) Receipt', status: 'done', detail: 'fc_ui_hillclimb_03 · verified ✓' },
            ],
            text: `Built synchronized multi-lead side docks across both surfaces:\n\n- **TEHarness GUI:** 3-zone layout (Left Leads + Accounts Rail · Center Primary Stage with Chat/DAG/Diffs/Offload · Right **Side Lead Chat Windows** stacked live with independent composers & 1-click swap).\n- **TEHarness TUI:** Live Left Leads Rail, \`Alt+V\` split side-lead chat pane, \`Alt+A\` Local TELogins & API key modal, \`Alt+G\` Manage My Leads toggle, and \`Alt+N\` Spawn Lead modal.`,
            contract: {
              schema: 'teaa.fx.receipt.v1',
              id: 'fc_ui_hillclimb_03',
              title: 'Playwright 1440px + 390px + PTY visual checks',
              placement: 'TECI 8-node check',
              checks: [
                { name: 'zero-console-errors', pass: true },
                { name: 'side-chat-sync', pass: true },
              ],
              savedTokensK: 82,
              elapsedSec: 0.45,
            },
          },
        ],
        asks: [],
        workers: [
          {
            id: 'w-301',
            name: 'layout-visual-check',
            role: 'Playwright Snapshotter',
            placement: 'teci',
            nodes: 8,
            status: 'running',
            elapsedSec: 2.1,
            checks: ['1440x900 dark/light', '390x844 mobile'],
            kvSavings: '16.4x prefill',
            logs: [
              '[gui] Verified 0px horizontal overflow at 1440x900, 1280x800, 390x844',
              '[tui] Verified glibc wcwidth <= W across 44 frames (0 overflow)',
              '[capture] Streaming side-by-side Dark + Light visual diff checks…',
            ],
          },
        ],
        diffs: [
          {
            file: 'web/app.css',
            added: 214,
            removed: 48,
            status: 'modified',
            hunk: `@@ -1,8 +1,14 @@
 .app-shell {
   display: grid;
-  grid-template-columns: 260px 1fr;
+  grid-template-columns: 264px minmax(0, 1fr) var(--side-dock-w, 380px);
   height: 100dvh;
   background: var(--t-page);
   color: var(--t-text);
 }`,
          },
        ],
      },
      {
        id: 'lead-teci',
        name: 'TECI Offload Pool',
        provider: 'teci',
        computerId: LOCAL_COMPUTER_ID,
        computerName: LOCAL_COMPUTER_NAME,
        accountId: null,
        model: 'teci-preview',
        modelLabel: 'TECI',
        modelShort: 'TECI',
        workspace: '~/workspace/teharness',
        branch: 'main',
        status: 'ready',
        mode: 'ACT',
        effort: 'medium',
        parallelism: 'max',
        agents: 32,
        unread: 0,
        offloadPct: 0,
        tokensSavedK: 0,
        totalTurns: 0,
        offloadedTurns: 0,
        prStatus: null,
        messages: [
          {
            id: 'm-401',
            role: 'assistant',
            at: nowIso(-300),
            elapsedSec: 0.62,
            provider: 'teci',
            providerLabel: 'TECI',
            model: 'TECI',
            modelId: 'teci-preview',
            modelLabel: 'TECI',
            modelShort: 'TECI',
            routeBadge: 'TECI Offload · Ready',
            steps: [
              { label: 'Health Probe', status: 'done', detail: '256 seats ready' },
              { label: 't(x) Activation Gate', status: 'done', detail: 'preset=auto · low-cost tier' },
              { label: 'Shared-KV Pool Warmup', status: 'done', detail: '0.16s · 28.6x prefill' },
              { label: 'Emit f(x) Receipt', status: 'done', detail: 'pool-ready · verified ✓' },
            ],
            text: `TECI is an optional hosted model API (off by default) for checkable verification and micro-tasks so frontier subscriptions stretch further.\n\n- **Optional hosted TECI API:** Enable hosted TECI in Local TELogins or with \`--teci-api\` using your free ToolsEnabled account API key (\`TECI_API_KEY\`).\n- **Fail-closed safety:** High-stakes and multi-file contracts always remain on your connected frontier CLI subscriptions.\n- **Checked receipts:** Every offloaded task emits a structured \`teaa.fx.receipt.v1\` verification receipt.`,
          },
        ],
        asks: [],
        workers: [
          {
            id: 'w-401',
            name: 'shared-kv-pool',
            role: 'Offload Worker Pool',
            placement: 'teci',
            nodes: 32,
            status: 'done',
            elapsedSec: 0.16,
            checks: ['health-verified', 'receipt-ready'],
            kvSavings: '28.6x prefill',
            logs: [
              '[probe] Hosted TECI health check responded OK (256 seats available)',
              '[pool] Shared-prefix KV cache warm across 32 concurrent verification seats',
              '[ready] Accepting checkable f(x) micro-contracts ✓',
            ],
          },
        ],
        diffs: [],
      },
    ],
  };
}

export function createHarnessServer(options = {}) {
  const requestedDir = options.stateDir || resolveHarnessStateDir();
  fs.mkdirSync(requestedDir, { recursive: true, mode: 0o700 });
  const stateDir = fs.realpathSync.native(requestedDir);
  const owner = claimStateDirectory(stateDir, options.standaloneRun ? 'run' : 'hub');
  try {
    return createOwnedServer(options, stateDir, owner);
  } catch (err) {
    owner.release();
    throw err;
  }
}

function createOwnedServer(options, stateDir, owner) {
  const requestedHost = options.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const host = requestedHost.startsWith('[') && requestedHost.endsWith(']') && isIPv6(requestedHost.slice(1, -1))
    ? requestedHost.slice(1, -1) : requestedHost;
  const port = Number(options.port ?? process.env.TEHARNESS_PORT ?? 45280);
  const allowNetworkBind = options.allowNetworkBind !== undefined
    ? Boolean(options.allowNetworkBind)
    : process.env.TEHARNESS_ALLOW_NETWORK_BIND === '1';
  const localLlmUrl = options.localLlmUrl || process.env.TECI_LOCAL_URL || '';
  // Deployment defaults, used until a choice is saved in Settings.
  // 0 or "unlimited" means no turn time limit; "90m", "2h" and plain seconds are accepted.
  const envTurnLimit = options.turnTimeoutSec ?? process.env.TEHARNESS_TURN_TIMEOUT_SEC;
  const defaultTurnTimeoutSec = envTurnLimit === undefined || envTurnLimit === ''
    ? DEFAULT_TURN_TIMEOUT_SEC
    : normalizeTurnTimeoutSec(envTurnLimit, DEFAULT_TURN_TIMEOUT_SEC);
  const minLoopIntervalMs = Number.isFinite(Number(options.minLoopIntervalMs)) && Number(options.minLoopIntervalMs) > 0
    ? Number(options.minLoopIntervalMs)
    : MIN_LOOP_INTERVAL_MS;
  const minSchedulerWakeMs = Number.isFinite(Number(options.minSchedulerWakeMs)) && Number(options.minSchedulerWakeMs) > 0
    ? Number(options.minSchedulerWakeMs)
    : MIN_SCHEDULER_WAKE_MS;
  const minSchedulerDurationMs = Number.isFinite(Number(options.minSchedulerDurationMs)) && Number(options.minSchedulerDurationMs) > 0
    ? Number(options.minSchedulerDurationMs)
    : MIN_SCHEDULER_DURATION_MS;
  const schedulerFallbackWakeMs = Number.isFinite(Number(options.schedulerFallbackWakeMs)) && Number(options.schedulerFallbackWakeMs) > 0
    ? Number(options.schedulerFallbackWakeMs)
    : DEFAULT_SCHEDULER_FALLBACK_WAKE_MS;
  const schedulerSweepIntervalMs = Number.isFinite(Number(options.schedulerSweepIntervalMs)) && Number(options.schedulerSweepIntervalMs) > 0
    ? Number(options.schedulerSweepIntervalMs)
    : 15_000;
  const envActPermission = String(options.actPermission ?? process.env.TEHARNESS_ACT_PERMISSION ?? '').trim().toLowerCase();
  const defaultActPermission = ['ask', 'accept-edits', 'full'].includes(envActPermission) ? envActPermission : 'accept-edits';
  const serverStartedAt = Date.now();
  const snapshotInstance = crypto.randomUUID();
  let selectionReceipt = null;
  const selectionVersions = { main: null, side: null };
  // Only interrupted documents need a fence. Live windows have independent
  // queues and may make a new choice before a peer's stream update arrives.
  const recoveredDocuments = new Map();
  let oldestRecoverySequence = 0;
  let observedMain, observedSide;
  function selectionOrder(req) {
    const raw = req?.headers['x-teharness-selection-order'];
    if (typeof raw !== 'string') return null;
    const parts = /^([a-f0-9-]{36}):(\d+):([a-f0-9]{32}):(\d+)$/.exec(raw);
    if (!parts) return null;
    const base = Number(parts[2]), order = Number(parts[4]);
    if (!Number.isSafeInteger(base) || !Number.isSafeInteger(order)) return null;
    return { instance: parts[1], base, client: parts[3], order };
  }
  function outdatedSelection(req, main, side) {
    const order = selectionOrder(req);
    if (!order) return false;
    if (order.instance !== snapshotInstance) return true;
    const previous = recoveredDocuments.get(order.client);
    if (previous && order.order <= previous.order) return true;
    const recovering = req.headers['x-teharness-selection-recovery'] === '1';
    const respectPeer = recovering || Boolean(previous) || order.base < oldestRecoverySequence;
    if (!selectionIsSuperseded(order, selectionVersions, main, side, respectPeer)) return false;
    if (recovering) fenceRecoveredDocument(order);
    return true;
  }
  function fenceRecoveredDocument(order) {
    recoveredDocuments.delete(order.client);
    recoveredDocuments.set(order.client, { order: order.order, sequence: snapshotSequence });
    if (recoveredDocuments.size > 256) {
      const [client, evicted] = recoveredDocuments.entries().next().value;
      oldestRecoverySequence = evicted.sequence;
      recoveredDocuments.delete(client);
    }
  }
  function confirmSelection(req, main, side) {
    const id = req?.headers['x-teharness-selection-id'];
    selectionReceipt = typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) ? id : null;
    const order = selectionOrder(req);
    if (order && req.headers['x-teharness-selection-recovery'] === '1') fenceRecoveredDocument(order);
    const mark = { sequence: snapshotSequence + 1, client: order?.client || null, order: order?.order || 0 };
    if (main) { selectionVersions.main = mark; observedMain = state.activeLeadId; }
    if (side) { selectionVersions.side = mark; observedSide = JSON.stringify(state.sideLeadIds || []); }
  }
  let snapshotSequence = 0;
  const explicitExecMode = options.execMode !== undefined ? normalizeExecMode(options.execMode) : null;
  const defaultExecMode = explicitExecMode || normalizeExecMode(process.env.TEHARNESS_EXEC_MODE);

  const accessPath = owner.accessPath;
  // Operator sign-in (server/lib/operator-auth.mjs). The CLI passes operatorAuth: 'policy', which applies the
  // install's migration record: a new install requires a credential at once, an existing one gets a limited
  // transition so programs started by the previous release keep working. Direct library use (tests,
  // embedding) gets the mode it asks for, TEHARNESS_OPERATOR_AUTH, or "transition".
  const operatorGate = (() => {
    const requested = options.operatorAuth ?? null;
    let mode;
    let policy = null;
    if (requested === 'policy') {
      const freshState = !fs.existsSync(path.join(stateDir, 'harness-state.json'));
      policy = resolveOperatorAuthPolicy(stateDir, { freshState });
      mode = policy.mode;
    } else if (requested !== null) {
      if (!OPERATOR_MODES.includes(requested)) throw new Error(`operatorAuth must be "policy", "required" or "transition".`);
      mode = requested;
    } else {
      const fromEnv = String(process.env[OPERATOR_AUTH_ENV] || '').trim().toLowerCase();
      mode = OPERATOR_MODES.includes(fromEnv) ? fromEnv : 'transition';
    }
    // Only a hub started by the CLI lists itself in the per-user hub registry (by port, for `teharness auth token`).
    return createOperatorGate({ stateDir, mode, policy, register: requested === 'policy',
      log: (line) => console.warn(`[teharness] ${line}`) });
  })();
  const store = createSerializedStore({ stateDir, accessPath,
    validateState: value => Boolean(value && typeof value === 'object' && Array.isArray(value.leads) && typeof value.execMode === 'string') });
  const chatArchive = createChatArchive({ stateDir, accessPath });
  const stateFile = store.stateFile;
  const cliProcesses = createCliProcessJournal(accessPath(stateDir));

  const computersStore = createComputersStore({
    stateDir,
    accessPath,
    sshCommand: options.sshCommand || 'ssh',
    runImpl: options.runImpl,
    probeTimeoutMs: options.probeTimeoutMs,
  });

  // Declared here, ahead of the startup pass over saved leads. That pass resolves every lead's
  // computer name, and for a lead on a Connect computer the lookup (findConnectLeadComputerSync)
  // reads both of these. When they were declared further down, they were still uninitialised at
  // that point, so a hub with one saved Connect lead threw a ReferenceError and could not start.
  // Both stay null until the Fleet bridge is built and the first resources read completes.
  let fleetHubBridge = null;
  let computerResourcesCache = null;
  // Last name seen for each remote computer id. A Connect computer resolves to its raw id until
  // the Connect inventory loads (and whenever it is offline), so names fall back to this.
  const knownComputerNames = new Map();

  const instanceProviders = structuredClone(PROVIDERS);
  let modelCatalogLoaded = loadModelCatalog(accessPath(stateDir));
  applyModelCatalog(modelCatalogLoaded.catalog, instanceProviders);
  let modelCatalogInfo = modelCatalogLoaded.info;

  const teloginsStore = createLocalTeloginsStore({
    deferCliDiscovery: true,
    stateDir,
    accessPath,
    apiUrl: options.apiUrl || process.env.TECI_API_URL || DEFAULT_TECI_API_URL,
    teciApiEnabled: Boolean(options.teciApiEnabled),
    byoLocalUrl: options.byoLocalUrl || '',
    computerExists: (id) => computersStore.exists(id),
    remoteCliInstalled: (id, bin) => computersStore.cliInstalled(id, bin),
  });
  // TEHarness Connect: "Connect this computer" pairing and, when this computer is paired AND the Connect
  // switch is on, relay sessions to the account's other computers (server/lib/connect-hub.mjs).
  const connectHub = options.connectHub ?? createConnectHub({
    getConnectConfig: () => teloginsStore.getConnectConfig(),
    getHubUrl: () => workerHubUrl,
    // A paired computer of the same account reaches this hub's API through the encrypted relay. The relay
    // bridge presents this hub's operator token on its behalf; the peer itself never receives the token.
    getHubAuthorization: () => `Bearer ${operatorGate.tokenForInternalUse()}`,
    ...(options.connectStateDir ? { stateDir: options.connectStateDir } : {}),
    ...(options.connectOrigin ? { origin: options.connectOrigin } : {}),
    ...(options.connectFetch ? { fetchImpl: options.connectFetch } : {}),
    allowInsecureLoopback: Boolean(options.connectAllowInsecureLoopback),
  });

  let triggerBrowserObservation = null;
  const passkeySharingManager = options.passkeySharingManager ?? createPasskeySharingManager({
    stateDir,
    accessPath,
    getComputers: () => listAllComputers(),
    getWorkspaces: () => state?.workspaces || [],
    getDefaultWorkspaceId: () => state?.defaultWorkspaceId || null,
    getConnectDevices: async () => {
      const out = [];
      try {
        const inv = await workspaceInventory(state.defaultWorkspaceId);
        if (Array.isArray(inv?.body?.devices)) out.push(...inv.body.devices);
      } catch {}
      try {
        out.push(...await connectHub.devices());
      } catch {}
      return out;
    },
    getConnectHost: () => connectHub.host,
    getLocalComputerName: () => {
      const local = listAllComputers().find((c) => c.id === LOCAL_COMPUTER_ID);
      return local?.name || process.env.TEHARNESS_LOCAL_COMPUTER_NAME || os.hostname() || 'This computer';
    },
    allowExternalRelay: () =>
      state?.execMode === 'live-cli' &&
      !options.disableExternalPasskeyRelay &&
      process.env.TEHARNESS_NO_LIVE_BRIDGE !== '1' &&
      process.env.TEHARNESS_DISABLE_REMOTE_PROBES !== '1',
    onStateChanged: () => {
      if (!closing) {
        const snap = fullSnapshot();
        broadcast('state', snap);
        if (typeof triggerBrowserObservation === 'function') triggerBrowserObservation();
      }
    },
    ...(options.passkeyEnv ? { env: options.passkeyEnv } : {}),
    ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
  });

  function resolveModel(providerId, requestedModel) {
    return resolveProviderModel(providerId, requestedModel, instanceProviders);
  }

  const nativeCommands = createNativeCommandsRegistry({
    spawnImpl: options.spawnImpl,
    probeOverride: options.nativeCommandsProbe,
    isProviderInstalled: (provider) => {
      if (state.execMode !== 'live-cli' && !options.nativeCommandsProbe) return false;
      const bin = DRIVER_SPECS[provider]?.bin;
      if (!bin) return false;
      return Boolean(detectCli(bin));
    },
    resolveProfileDir: (provider) => {
      try {
        const picked = teloginsStore.pickCliAccount(provider, null, LOCAL_COMPUTER_ID, { reserve: false });
        return picked?.account?.profileDir || null;
      } catch {
        return null;
      }
    },
  });

  const makeFreshState = (execModeOverride = defaultExecMode) => createInitialState({
    apiEndpoint: teloginsStore.getApiUrl(),
    localEndpoint: localLlmUrl,
    execMode: execModeOverride,
    turnTimeoutSec: defaultTurnTimeoutSec,
    actPermission: defaultActPermission,
  });

  const hadState = fs.existsSync(accessPath(stateFile));
  const loaded = store.load(makeFreshState);
  let state = loaded.state;
  let nextLeadNumber = 1;
  function allocateLeadName() {
    // Reserve a number before spawn yields for Git discovery.
    nextLeadNumber = Math.max(nextLeadNumber, state.leads.filter((lead) => !lead.twinOf).length + 1);
    const names = new Set(state.leads.map(lead => String(lead.name).toLowerCase()));
    let name;
    do {
      name = `Agent${nextLeadNumber++}`;
    } while (names.has(name.toLowerCase()));
    return name;
  }
  const savedExecMode = state.execMode;
  if (loaded.diagnostic) {
    const { code, quarantinePath, backupQuarantinePath, restoredFrom } = loaded.diagnostic;
    const archives = [quarantinePath, backupQuarantinePath].filter(Boolean).map(file => path.basename(file));
    const action = restoredFrom ? `Restored workspace from ${path.basename(restoredFrom)}.` : 'Started a fresh workspace.';
    store.appendEvent({
      type: archives.length ? 'state_recovered_from_corrupt' : 'state_recovered_from_backup',
      code,
      detail: archives.length ? `${action} Preserved damaged files in ${archives.join(', ')}.` : action,
    });
  }
  if (!state.activationLayer || !state.activationLayer.preset) {
    state.activationLayer = makeFreshState().activationLayer;
  }
  // Keep public open-core metadata up to date on persisted demo state.
  state.version = PACKAGE_VERSION;
  state.execMode = explicitExecMode || (state.execMode === 'live-cli' ? 'live-cli' : defaultExecMode);
  state.resumeOnRestart = state.resumeOnRestart !== false;
  state.automaticComputeManagement = state.automaticComputeManagement !== false;
  if (state.autoManageLeads) state.autoManageNote = MANAGE_LEADS_NOTE;
  if (!validApprovalTimeout(state.approvalTimeoutSec)) state.approvalTimeoutSec = DEFAULT_APPROVAL_TIMEOUT_SEC;
  const validCapacitySetting = (value) => Number.isSafeInteger(value) && value > 0;
  const validCpuLimit = value => Number.isInteger(value) && value >= 1 && value <= 100;
  if (!validCpuLimit(state.maxCpuPercent)) state.maxCpuPercent = DEFAULT_MAX_CPU_PERCENT;
  const validLoadSetting = value => Number.isFinite(value) && value > 0;
  if (!validLoadSetting(state.maxLoadPerCore)) state.maxLoadPerCore = DEFAULT_LOAD_PER_CORE;
  if (!validCapacitySetting(state.maxConcurrentClis)) state.maxConcurrentClis = DEFAULT_MAX_CLIS;
  if (!validCapacitySetting(state.remoteFallbackSec)) state.remoteFallbackSec = DEFAULT_REMOTE_FALLBACK_SEC;
  if (!Array.isArray(state.launchOverrides)) state.launchOverrides = [];
  state.turnTimeoutSec = typeof state.turnTimeoutSec === 'number'
    ? normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec)
    : defaultTurnTimeoutSec;
  if (!['ask', 'accept-edits', 'full'].includes(state.actPermission)) {
    state.actPermission = defaultActPermission;
  }
  if (typeof state.microVmMode !== 'boolean') {
    state.microVmMode = false;
  }
  // Hubs saved before 2026-12-05 carry per-lead and per-turn worker counts. Those limits no longer exist,
  // so the saved values are dropped rather than read.
  delete state.maxWorkersPerLead;
  delete state.maxWorkersPerTurn;
  state.fleetLimits = normalizeFleetLimits(state.fleetLimits);
  const fleetBudget = hubBudgetModule.createHubBudget(path.join(stateDir, 'fleet.budget'));
  const rawInitialFleet = fleetBudget.policy();
  const initialLimits = normalizeFleetLimits(rawInitialFleet?.limits ?? state.fleetLimits);
  const initialFleet = rawInitialFleet
    ? fleetPolicy({ fleetMode: rawInitialFleet.mode, fleetCustomLimit: rawInitialFleet.customLimit, fleetLimits: initialLimits }, { migrate: false })
    : fleetPolicy({ ...state, fleetLimits: initialLimits }, { migrate: hadState });
  state.fleetLimits = initialLimits;
  state.fleetMode = initialFleet.mode;
  state.fleetCustomLimit = initialFleet.customLimit;
  function isTeciApiKeyMissing() {
    const apiUrl = teloginsStore.getApiUrl();
    const key = String(teloginsStore.getEffectiveApiKey?.() || '').trim();
    return Boolean(teloginsStore.isTeciApiEnabled() && requiresTeciApiKey(apiUrl) && !key);
  }
  function isTeciApiActive(targetState = state) {
    const polMode = targetState?.offloadPolicy?.mode || 'auto';
    return Boolean(
      teloginsStore.isTeciApiEnabled() && !['local-only', 'frontier-only', 'teci-local'].includes(polMode)
      && !isTeciApiKeyMissing()
    );
  }
  const initialTeci = teciNodesPolicy(
    {
      ...state,
      ...(parseTeciNodesValue(rawInitialFleet?.teciNodesSaved) !== undefined ? { teciNodesSaved: rawInitialFleet.teciNodesSaved } : {}),
    },
    { teciApiActive: isTeciApiActive(state), migrate: hadState },
  );
  state.teciNodesSaved = initialTeci.savedNodes;
  state.teciNodes = initialTeci.effectiveNodes;
  let activeTeciSplitCount = 0;
  let activeHostedTeciWorkers = 0;
  function currentTeciNodesPolicy(targetState = state) {
    return teciNodesPolicy(targetState, { teciApiActive: isTeciApiActive(targetState), migrate: false });
  }
  function activeTeciNodeCount() {
    let n = activeTeciSplitCount + activeHostedTeciWorkers;
    for (const lead of state.leads || []) {
      for (const w of lead.workers || []) {
        if (w && w.status === 'running' && (w.placement === 'teci-api' || w.placement === 'teci')) n += 1;
      }
    }
    return n;
  }
  function persistFleetPolicy() {
    const tp = currentTeciNodesPolicy(state);
    state.teciNodesSaved = tp.savedNodes;
    state.teciNodes = tp.effectiveNodes;
    fleetBudget.configure({
      ...fleetPolicy(state),
      limits: state.fleetLimits,
      teciNodesSaved: tp.savedNodes,
      teciNodes: tp.effectiveNodes,
      teciApiActive: tp.apiActive,
    });
  }
  if (!['dark', 'light'].includes(state.uiTheme)) {
    state.uiTheme = 'dark';
  }
  if (typeof state.sideChatsExplicit !== 'boolean') {
    state.sideChatsExplicit = false;
  }
  // Enforce ONE side chat rule across loaded state and keep activeLeadId valid (null when 0 leads).
  state.sideLeadIds = Array.isArray(state.sideLeadIds)
    ? state.sideLeadIds.filter((id) => state.leads.some((l) => l.id === id)).slice(-1)
    : [];
  if (!state.activeLeadId || !state.leads.some((l) => l.id === state.activeLeadId)) {
    state.activeLeadId = state.leads[0]?.id || null;
  }
  if (!Array.isArray(state.workspaces)) state.workspaces = [];
  if (!state.savings || typeof state.savings !== 'object') {
    state.savings = {
      savedUsd: 0,
      apiTokensIn: 0,
      apiTokensOut: 0,
      cliTokensIn: 0,
      cliTokensOut: 0,
      totalCliTokens: 0,
      totalApiTokens: 0,
      totalTokens: 0,
    };
  }
  state.activationLayer.formula = 'API-calibrated t(x) wake/sleep presets + fail-closed risk guard (local fallback when offline)';
  if (!state.offloadPolicy || typeof state.offloadPolicy !== 'object') {
    state.offloadPolicy = makeFreshState().offloadPolicy;
  }
  state.offloadPolicy.apiEndpoint = teloginsStore.getApiUrl();
  state.offloadPolicy.localEndpoint = localLlmUrl;
  // Only the historical demo carries synthetic contract and task-class counters.
  const legacyDemo = hasLegacyDemoMetrics(state.offloadPolicy.metrics);
  state.offloadPolicy.metrics = migrateOffloadMetrics(state.offloadPolicy.metrics);
  if (typeof state.offloadPolicy.apiPricePerMillionUsd !== 'number' || state.offloadPolicy.apiPricePerMillionUsd === 0.05) {
    state.offloadPolicy.apiPricePerMillionUsd = 0;
  }
  if (Array.isArray(state.offloadPolicy.taskClasses)) {
    const defaultTcById = new Map(makeFreshState().offloadPolicy.taskClasses.map((c) => [c.id, c]));
    for (const tc of state.offloadPolicy.taskClasses) {
      if (!tc || typeof tc !== 'object') continue;
      const def = defaultTcById.get(tc.id);
      if (def && def.route === 'teci-api' && (tc.route === 'local-only' || tc.status === 'local-default')) {
        tc.route = def.route;
        tc.status = def.status;
        if (tc.lcb95 === null || tc.lcb95 === undefined) tc.lcb95 = def.lcb95;
      }
    }
  }
  if (legacyDemo) {
    if (Array.isArray(state.offloadPolicy.taskClasses)) {
      for (const tc of state.offloadPolicy.taskClasses) {
        if (tc && typeof tc === 'object') {
          tc.n = 0;
          tc.avgLatencyMs = null;
        }
      }
    }
    // C3 also tracked live totals on individual leads. Clear advanced lead
    // counters only where the audit identifies every counted turn as Preview.
    const previewTurnIds = new Set(store.readRecentEvents(100_000, { includeRotated: true })
      .filter(event => event.type === 'lead_turn_finished' && event.execMode === 'preview'
        && event.status === 'finished' && event.turnId)
      .map(event => `${event.leadId}/${event.turnId}`));
    for (const lead of state.leads || []) {
      if (!lead) continue;
      const totalTurns = Number(lead.totalTurns) || 0;
      const previewTurns = (lead.messages || []).filter(message => message.role === 'assistant'
        && previewTurnIds.has(`${lead.id}/${message.id}`)).length;
      if (totalTurns <= 0 || previewTurns === totalTurns) {
        lead.offloadPct = 0;
        lead.tokensSavedK = 0;
        lead.totalTurns = 0;
        lead.offloadedTurns = 0;
      }
    }
    state.savings.savedUsd = 0;
  }
  function backfillLeadSnapshots(lead, customList) {
    ensureLeadModelFields(lead, customList, instanceProviders);
    if (typeof lead.tokensUsed !== 'number') lead.tokensUsed = 0;
    const provMeta = lead.provider === 'custom'
      ? {
          id: 'custom',
          name: (customList.find((c) => c.id === lead.customProviderId)?.label || lead.customProviderLabel || 'Custom Agent'),
        }
      : (instanceProviders[lead.provider] || instanceProviders.antigravity);
    for (const m of lead.messages || []) {
      if (m && m.role === 'assistant') {
        if (!m.provider) m.provider = lead.provider;
        if (!m.providerLabel) m.providerLabel = provMeta.name;
        if (!m.modelLabel) m.modelLabel = m.model || lead.modelLabel || lead.model;
      }
    }
    for (const w of lead.workers || []) {
      if (!w.computerId) w.computerId = lead.computerId || LOCAL_COMPUTER_ID;
      if (!w.computerName) w.computerName = displayComputerName(w.computerId);
      if (!w.folder) w.folder = lead.workspace || '~/workspace/teharness';
      if (!Array.isArray(w.logs)) {
        w.logs = [
          `[preflight] Verified ${(w.checks || []).join(', ') || 'contract checks'}`,
          `[exec] Placement=${w.placement || 'teci'} (${w.nodes || 1}n · ${w.kvSavings || 'standard'})`,
          `[status] State=${w.status || 'done'} (${w.elapsedSec ?? 0}s)`,
        ];
      }
    }
  }
  // The subscription a lead's conversation is on (kept while usable), or null.
  function leadAffinityAccountId(lead, computerId = lead?.computerId || LOCAL_COMPUTER_ID) {
    const s = lead?.cliSession;
    return s && s.provider === lead.provider && (s.computerId || LOCAL_COMPUTER_ID) === computerId
      && typeof s.accountId === 'string' && s.accountId ? s.accountId : null;
  }

  function ensureLeadFields(lead) {
    if (!lead) return;
    backfillLeadSnapshots(lead, teloginsStore.getPublicCustomProviders());
    if (!Array.isArray(lead.queue)) lead.queue = [];
    const cid = typeof lead.computerId === 'string' && lead.computerId.trim() ? lead.computerId.trim() : LOCAL_COMPUTER_ID;
    lead.computerId = cid;
    lead.computerName = displayComputerName(cid);
    lead.accountId = typeof lead.accountId === 'string' && lead.accountId.trim() ? lead.accountId.trim() : null;
    lead.parallelism = normalizeParallelism(lead.parallelism, lead.speed);
    delete lead.speed;
    lead.speedTier = SPEED_TIERS.includes(lead.speedTier) ? lead.speedTier : 'standard';
    const accInfo = teloginsStore.describeLeadAccount(lead.provider, lead.accountId, lead.computerId, lead.computerName, { affinityId: leadAffinityAccountId(lead, cid) });
    lead.accountInfo = accInfo;
    lead.accountLabel = accInfo.label;
    if (cid !== LOCAL_COMPUTER_ID) {
      lead.isGitRepo = false;
      lead.diffs = [];
      lead.remoteDiskNotice = 'Git diffs, worktrees, and PR staging are not available for leads on another computer yet.';
    } else {
      delete lead.remoteDiskNotice;
    }
    if (lead.status === 'ready' && !lead.inflight) {
      const lastMsg = Array.isArray(lead.messages) && lead.messages.length ? lead.messages[lead.messages.length - 1] : null;
      if (lead.signInWorkflow?.phase === 'waiting'
        || (lastMsg?.role === 'assistant' && lastMsg.turnStatus === 'waiting-for-sign-in')) {
        lead.status = 'waiting-for-sign-in';
      }
    }
  }
  function resolveWorkspaceName(workspaceId) {
    if (!workspaceId) return null;
    return (state.workspaces || []).find((w) => w.id === workspaceId)?.name || null;
  }

  function reconcileChatArchive() {
    const activeLeadIds = new Set((state.leads || []).map((l) => l.id));
    return chatArchive.reconcileOrphanHistories({
      activeLeadIds,
      store,
      workspaces: state.workspaces || [],
      defaultWorkspaceId: state.defaultWorkspaceId,
      computersStore,
      instanceProviders,
      customProviders: teloginsStore.getPublicCustomProviders(),
      resolveModel,
      shortenModelLabel,
      defaultWorkspacePath: options.defaultWorkspace || '~/workspace/teharness',
    });
  }

  function enrichArchivedChat(record) {
    if (!record) return null;
    const liveWs = record.workspaceId ? (state.workspaces || []).find((w) => w.id === record.workspaceId) : null;
    const compId = record.computerId || LOCAL_COMPUTER_ID;
    const liveCompName = computersStore.exists(compId) ? computersStore.displayName(compId) : null;
    const provMeta = record.provider === 'custom'
      ? { name: teloginsStore.getPublicCustomProviders().find((c) => c.id === record.customProviderId)?.label || record.customProviderLabel || record.providerLabel || 'Custom Agent' }
      : (instanceProviders[record.provider] || { name: record.providerLabel || record.provider || 'Antigravity' });
    return {
      id: record.id,
      title: record.title || record.name || record.id,
      name: record.name || record.title || record.id,
      provider: record.provider,
      providerLabel: provMeta.name,
      customProviderId: record.customProviderId || null,
      customProviderLabel: record.customProviderLabel || null,
      model: record.model || null,
      modelLabel: record.modelLabel || record.model || null,
      modelShort: record.modelShort || record.modelLabel || record.model || null,
      effort: record.effort || null,
      speedTier: record.speedTier || 'standard',
      accountId: record.accountId || null,
      accountLabel: record.accountLabel || null,
      workspaceId: record.workspaceId || null,
      workspaceName: liveWs?.name || record.workspaceName || null,
      workspace: record.workspace || '',
      branch: record.branch || 'main',
      computerId: compId,
      computerName: liveCompName || record.computerName || (compId === LOCAL_COMPUTER_ID ? LOCAL_COMPUTER_NAME : compId),
      hasNativeSession: Boolean(record.cliSession?.threadId),
      createdAt: record.createdAt || null,
      lastMessageAt: record.lastMessageAt || null,
      updatedAt: record.updatedAt || null,
      closedAt: record.closedAt || null,
      messageCount: Number(record.messageCount) || 0,
      userMessageCount: Number(record.userMessageCount) || 0,
      preview: record.preview || '',
      lastUserPreview: record.lastUserPreview || '',
      mode: record.mode === 'READ' ? 'READ' : 'ACT',
      tokensUsed: Number(record.tokensUsed) || 0,
      totalTurns: Number(record.totalTurns) || 0,
      recoveredFromHistory: Boolean(record.recoveredFromHistory),
    };
  }

  for (const lead of state.leads) {
    // Saved state is self-consistent: remember each saved computer name under its saved id before
    // the first lookup, which runs before any Connect inventory exists.
    for (const entry of [lead, ...(Array.isArray(lead?.workers) ? lead.workers : [])]) {
      const savedId = typeof entry?.computerId === 'string' ? entry.computerId.trim() : '';
      const savedName = typeof entry?.computerName === 'string' ? entry.computerName.trim() : '';
      if (savedId && savedId !== LOCAL_COMPUTER_ID && savedName && savedName !== savedId) {
        knownComputerNames.set(savedId, savedName);
      }
    }
    ensureLeadFields(lead);
  }

  const activeDrivers = new Set();
  const pendingLeadCloses = new Set();

  const workspaceWrites = new Map();
  const activeRuns = new Map();
  const deletingLeads = new Set();
  let workerHubUrl = null;
  const workerResultsDir = path.join(stateDir, 'worker-results');
  const gitDiffCache = new Map();
  const gitProbeController = new AbortController();
  const pendingGitCloses = new Set();
  let backgroundGitRefresh = null;
  let nextGitRefreshAt = 0;
  let closing = false;
  let shutdownReconciled = false;
  let beforeShutdownSnapshot = null;
  let startupRecovery;
  let ownsRuntime = false;
  let runtimeReady = false;
  const unresolvedCliRuns = new Set();
  let progressTimer = null;
  let restartAuditChain = Promise.resolve();
  const GIT_CACHE_TTL_MS = 2000;
  const detectCli = options.detectCliOnPath || detectCliOnPath;

  function getActiveChildPids() {
    const pids = new Set();
    for (const drv of activeDrivers) {
      const pid = typeof drv?.getPid === 'function' ? drv.getPid() : null;
      if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
    }
    for (const run of activeRuns.values()) {
      const pid = typeof run?.driver?.getPid === 'function' ? run.driver.getPid() : null;
      if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
    }
    if (typeof workerRunner !== 'undefined') {
      for (const pid of workerRunner.getActiveWorkerPids()) pids.add(pid);
    }
    return [...pids];
  }

  function leadIsBusy(lead) {
    return lead.status === 'working' || activeRuns.has(lead.id) || Boolean(lead.inflight);
  }

  function leadIsAvailable(lead) {
    return !closing && !deletingLeads.has(lead.id) && state.leads.includes(lead);
  }

  function registerLeadRun(leadId, runRecord) {
    if (activeRuns.has(leadId)) throw new Error(`Lead ${leadId} already has an active turn`);
    activeRuns.set(leadId, runRecord);
  }

  function trackCli(runId) {
    return (child) => cliProcesses.track(child, runId);
  }

  function findConnectLeadComputerSync(targetId) {
    const id = typeof targetId === 'string' ? targetId.trim() : '';
    if (!id || id === LOCAL_COMPUTER_ID) return null;
    const fra = fleetHubBridge?.findConnectWorkerComputer?.(id) || null;
    const cachedDevs = Array.isArray(computerResourcesCache?.body?.devices) ? computerResourcesCache.body.devices : [];
    const dev = cachedDevs.find((d) => d && d.id === id && d.transport !== 'local')
      || (fra?.connectedPairId ? cachedDevs.find((d) => d && d.id === fra.connectedPairId && d.transport !== 'local') : null);
    if (fra) {
      if ((!Array.isArray(fra.clis) || !fra.clis.length) && Array.isArray(dev?.clis) && dev.clis.length) {
        return { ...fra, clis: [...dev.clis] };
      }
      return fra;
    }
    if (dev) {
      return {
        computerId: dev.id,
        connectedPairId: dev.id.startsWith('pair-') ? dev.id : null,
        label: dev.name || dev.id,
        platform: dev.platform || '',
        folder: dev.folder || '',
        allowWorkers: dev.allowWorkers !== false && dev.workAllowed !== false,
        policyAllowWorkers: dev.allowWorkers !== false,
        deviceWorkAllowed: dev.workAllowed !== false,
        status: dev.status || 'connected',
        clis: Array.isArray(dev.clis) ? dev.clis : [],
      };
    }
    return null;
  }

  // How recent the Connect computer's "still running" answer must be to count as a heartbeat.
  const CONNECT_REMOTE_ALIVE_WINDOW_MS = 60_000;
  // Connect runtime 2.1.28+ re-runs a turn that its own restart cut off when the hub's next poll arrives
  // within 2 minutes, so a computer that stops answering is not treated as lost before that window passes.
  const CONNECT_RUNTIME_RECOVERY_MS = 135_000;
  function connectContractStillRunning(contract) {
    if (!contract || typeof contract !== 'object') return false;
    if (String(contract.status || '').toLowerCase() !== 'in_progress') return false;
    const exec = String(contract.execution?.status || '').toLowerCase();
    return !['failed', 'completed', 'paused', 'cancelled', 'stopped'].includes(exec);
  }

  // Where a Connect run's mux writes its exit report (why it stopped, channels adopted, frames served).
  // Created once by the hub on start (never recreated by detached muxes after hub close/uninstall).
  function connectMuxReportDir() {
    return path.join(stateDir, 'connect-mux');
  }

  function ensureConnectMuxReportDir() {
    try {
      fs.mkdirSync(connectMuxReportDir(), { recursive: true, mode: 0o700 });
    } catch {}
  }

  // Keep the newest 200 mux reports.
  function pruneConnectMuxReports() {
    try {
      const dir = connectMuxReportDir();
      const files = fs.readdirSync(dir).filter((name) => /^wrun_[a-f0-9]{20}(-adopted)?\.json$/.test(name))
        .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const file of files.slice(200)) fs.rmSync(path.join(dir, file.name), { force: true });
    } catch {}
  }

  // Lifetime of the reverse-MCP mux that serves a Connect turn's Knowledge: the turn's own limit plus a
  // margin, and none for an Unlimited turn (that mux is stopped when the turn ends; see stopConnectRunKnowledge).
  function connectMuxLifetimeMs(turnLimitMs) {
    return Number.isFinite(turnLimitMs) && turnLimitMs > 0 ? Math.round(turnLimitMs + 15 * 60_000) : 0;
  }

  // Look up a contract this hub started on a Connect computer before it restarted. A transport failure
  // (computer or broker not answering) is retried and reported as `unreachable`; the computer refusing
  // the lookup twice (the runtime answers an unknown contract id with a refusal) is `missing`.
  async function inspectSavedConnectContract({ useDirect, transport, pairId, contractId, idempotencyKey = '', shouldStop = () => false }) {
    const unwrap = (data) => (data?.contract && typeof data.contract === 'object' && typeof data.contract.contractId === 'string' ? data.contract : data);
    let refusals = 0;
    for (const waitMs of [0, 2000, 5000, 10_000, 15_000]) {
      if (waitMs) {
        await new Promise((resolve) => { const t = setTimeout(resolve, waitMs); t.unref?.(); });
      }
      if (closing || shouldStop()) return { stopped: true };
      try {
        if (useDirect) {
          const saved = unwrap(await transport.call(pairId, 'inspect', {
            ...(contractId ? { contractId } : { idempotencyKey }),
            waitMs: 0,
          }, { timeoutMs: 25_000 }));
          if (saved && ((contractId && saved.contractId === contractId) || (!contractId && saved.status))) {
            return { contract: saved };
          }
          refusals += 1;
        } else {
          const insp = await fleetHubBridge.inspectContract({ contractId: contractId || '', idempotencyKey: idempotencyKey || '', timeoutSec: 25 });
          const saved = insp.ok ? unwrap(insp.data) : null;
          if (saved && ((contractId && saved.contractId === contractId) || (!contractId && saved.status))) {
            return { contract: saved };
          }
          if (insp.ok) refusals += 1;
        }
      } catch (err) {
        if (!isTransportFailureCode(err?.code)) refusals += 1;
      }
      if (refusals >= 2) return { missing: true };
    }
    return { unreachable: true };
  }

  // Knowledge for a Connect run that this hub re-adopts after a restart. A previous mux still alive is
  // waited out and handed over (SIGUSR2: exits without closing channels) so two muxes never serve one run.
  async function restoreConnectRunKnowledge({ lead, worker, runIdOverride = null, transport, pairId, remoteName, maxLifetimeMs }) {
    const runId = runIdOverride || worker?.mcpRunId || worker?.restartDispatch?.mcpRunId || null;
    if (!runId) return { ok: true, how: 'none' };
    if (!transport || (typeof transport.attachWorkerMcpMux !== 'function' && typeof transport.ensureWorkerMcpMux !== 'function')) {
      return { ok: false, reason: 'reattach_not_supported_by_transport' };
    }
    const aliveNow = () => (typeof transport.workerMcpMuxAlive === 'function' ? transport.workerMcpMuxAlive({ runId, pid: worker?.mcpMuxPid }) : false);
    const pause = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
    for (let waited = 0; aliveNow() !== false && waited < 6000; waited += 500) await pause(500);
    if (aliveNow() === true) {
      transport.stopWorkerMcpMux?.({ runId, pid: worker?.mcpMuxPid, handover: true });
      for (let waited = 0; aliveNow() === true && waited < 4000; waited += 250) await pause(250);
      if (aliveNow() === true) return { ok: false, reason: 'previous_mcp_mux_still_running' };
    }
    const knowledgeOpts = remoteTurnKnowledgeOptions(lead, remoteName);
    if (!knowledgeOpts.workerMcpCatalog) return { ok: false, reason: knowledgeOpts.knowledgeUnavailableReason || 'workspace_knowledge_unresolved' };
    try {
      const attached = typeof transport.attachWorkerMcpMux === 'function'
        ? await transport.attachWorkerMcpMux(pairId, {
            runId,
            workerMcpCatalog: knowledgeOpts.workerMcpCatalog,
            workerMcpScope: knowledgeOpts.workerMcpScope,
            maxLifetimeMs,
            ownerPid: process.pid,
            reportDir: connectMuxReportDir(),
          })
        : await transport.ensureWorkerMcpMux(pairId, {
            runId,
            detachedWorkerMux: true,
            ...knowledgeOpts,
          });
      return attached?.ok ? { ok: true, how: 'reattached', pid: attached.pid ?? null } : { ok: false, reason: attached?.reason || 'mcp_mux_not_ready' };
    } catch (err) {
      return { ok: false, reason: `mcp_mux_failed:${String(err?.code || err?.message || 'error').slice(0, 80)}` };
    }
  }

  function stopConnectRunKnowledge(worker, runIdOverride = null, pidOverride = null) {
    const runId = runIdOverride || worker?.mcpRunId;
    if (!runId) return;
    try {
      getDirectConnectWorkTransport()?.stopWorkerMcpMux?.({ runId, pid: pidOverride ?? worker?.mcpMuxPid });
    } catch {}
  }

  // A Connect lead turn interrupted by a hub restart that will not be continued still has its contract
  // running on the computer, where nothing would collect its answer: stop it there.
  async function cancelOrphanedConnectTurn(lead, worker, reason, { force = false } = {}) {
    if (!worker || worker.placement !== 'connect' || worker.connectRoute?.kind !== 'lead'
      || (!force && (worker.reattachedBy || worker.connectRecoveredBy))
      || typeof worker.contractId !== 'string' || !worker.contractId || worker.connectOrphanStoppedAt) return;
    worker.connectOrphanStoppedAt = nowIso();
    const transport = getDirectConnectWorkTransport();
    let pairId = worker.connectRoute?.pairId || (String(worker.computerId || '').startsWith('pair-') ? worker.computerId : null);
    if (!pairId) {
      const comp = await resolveConnectWorkerComputer(worker.computerId).catch(() => null);
      pairId = comp?.connectedPairId || null;
    }
    let stopped = false;
    for (let attempt = 0; attempt < 3 && !stopped && !closing; attempt += 1) {
      if (attempt) await new Promise((resolve) => { const t = setTimeout(resolve, 20_000); t.unref?.(); });
      try {
        if (worker.connectRoute?.direct && transport && pairId) {
          await transport.call(pairId, 'cancel', { contractId: worker.contractId, reason }, { timeoutMs: 20_000 });
          stopped = true;
        } else if (fleetHubBridge.enabled) {
          stopped = Boolean((await fleetHubBridge.cancelContract({ contractId: worker.contractId, reason }))?.ok);
        } else {
          break;
        }
      } catch {}
    }
    worker.logs ??= [];
    worker.logs.push(stopped
      ? `[connect] ${reason}: stopped ${worker.contractId} on ${worker.computerName || worker.computerId}.`
      : `[connect] ${reason}: could not stop ${worker.contractId} on ${worker.computerName || worker.computerId}; it may still be running there.`);
    stopConnectRunKnowledge(worker);
    if (!closing) {
      saveState();
      broadcast('state');
    }
  }

  // Follow connectRecoveryOf so a second hub restart before the recovered attempt looked at its saved
  // contract still finds the original contract and prevents duplicate dispatch or false orphan cancellation.
  function savedConnectWorkerForMessage(lead, messageId, { requireRestart = false, exclude = null } = {}) {
    const message = messageId ? lead.messages?.find((row) => row.id === messageId) : null;
    if (!message?.workerId || (requireRestart && message.turnStatus !== RESTART_STATUS)) return null;
    const byId = (id) => (lead.workers || []).find((row) => row.id === id && row !== exclude) || null;
    let worker = byId(message.workerId);
    for (let hops = 0; worker && hops < 8; hops += 1) {
      if (worker.placement !== 'connect') return null;
      if (typeof worker.contractId === 'string' && worker.contractId) return worker;
      worker = worker.connectRecoveryOf ? byId(worker.connectRecoveryOf) : null;
    }
    return null;
  }

  function cancelOrphanedConnectTurnForMessage(lead, messageId, reason) {
    const worker = savedConnectWorkerForMessage(lead, messageId);
    if (worker) void cancelOrphanedConnectTurn(lead, worker, reason).catch(console.error);
  }

  function isConnectWorkComputerEligible(comp) {
    return Boolean(
      comp
      && comp.allowWorkers !== false
      && comp.policyAllowWorkers !== false
      && comp.deviceWorkAllowed !== false
      && comp.workAllowed !== false
      && !['offline', 'paused', 'unavailable'].includes(String(comp.status || '').toLowerCase())
    );
  }

  function displayComputerName(id) {
    const cid = typeof id === 'string' ? id.trim() : '';
    if (!cid || cid === LOCAL_COMPUTER_ID) return LOCAL_COMPUTER_NAME;
    const ssh = computersStore.get(cid);
    if (ssh?.name) return ssh.name;
    const cc = findConnectLeadComputerSync(cid);
    const label = cc?.label || cc?.name;
    if (label && label !== cid) {
      knownComputerNames.set(cid, label);
      return label;
    }
    return knownComputerNames.get(cid) || computersStore.displayName(cid);
  }

  // A Connect computer this hub cannot judge yet: a pair-/device- id it has not reconciled since
  // startup, or one that is currently offline/unavailable (while not flipped Viewer-only).
  function connectComputerAwaited(id, cc) {
    if (!cc) return /^(pair|device)-/.test(id);
    return ['offline', 'paused', 'unavailable'].includes(String(cc.status || '').toLowerCase())
      && cc.policyAllowWorkers !== false;
  }

  function workerComputerAllowed(lead, computerId, folder) {
    const workspace = state.workspaces.find(ws => ws.id === lead.workspaceId);
    const listed = (ids) => Boolean(workspace?.computers.some(member => ids.includes(member.computerId) && member.allowWorkers === true));
    const awaited = new Set();
    const granted = (id) => {
      if (typeof id !== 'string' || !id) return false;
      if (computersStore.exists(id)) {
        const hostAllows = id === LOCAL_COMPUTER_ID
          ? fleetHubBridge.getLocalAllowWorkers()
          : (computersStore.get(id)?.allowWorkers !== false);
        return hostAllows && listed([id]);
      }
      const cc = findConnectLeadComputerSync(id);
      const peerIds = [id, cc?.connectedPairId, cc?.computerId].filter(Boolean);
      if (isConnectWorkComputerEligible(cc)) return listed(peerIds);
      if (connectComputerAwaited(id, cc) && listed(peerIds)) awaited.add(id);
      return false;
    };
    const folderOk = (id, f) => {
      if (f === undefined) return true;
      const cc = computersStore.exists(id) ? null : findConnectLeadComputerSync(id);
      if (awaited.has(id) && !cc?.folder && !(workspace?.folders || []).some((row) => row?.computerId === id)) return true;
      return workspaceFolderAllowed(workspace, id, f, cc?.folder || null);
    };
    const leadCompId = lead.computerId || LOCAL_COMPUTER_ID;
    const allowed = Boolean(
      granted(computerId) && granted(leadCompId)
      && (!scopedWorkspace(workspace) || (workspace.managedBy !== 'tesi'
        && folderOk(leadCompId, lead.workspace)
        && folderOk(computerId, folder)))
      && (lead.provider !== 'custom' || granted(LOCAL_COMPUTER_ID))
    );
    let awaiting = null;
    if (!allowed && awaited.size) {
      const pass = (id) => awaited.has(id) || granted(id);
      if (pass(computerId) && pass(leadCompId)
        && (!scopedWorkspace(workspace) || (workspace.managedBy !== 'tesi'
          && folderOk(leadCompId, lead.workspace)
          && folderOk(computerId, folder)))
        && (lead.provider !== 'custom' || pass(LOCAL_COMPUTER_ID))) {
        awaiting = [leadCompId, computerId].find((id) => awaited.has(id)) || null;
      }
    }
    return { workspace, allowed, awaiting };
  }

  function leadPlacementAllowed(lead) {
    return workerComputerAllowed(lead, lead.computerId || LOCAL_COMPUTER_ID).allowed;
  }

  function refuseLeadPlacement(res) {
    return sendJson(res, 403, { ok: false, error: 'lead_computer_not_allowed',
      message: 'Choose an attached workspace folder on a computer with worker permission.' });
  }

  // Remote leads reach the hub through the reverse-MCP mux (absent in this build: they use the step line).
  const REMOTE_REACH_MCP = false;
  const REACH_VIA = 'ToolsEnabled Connect';
  const REACH_VIA_LONG = 'ToolsEnabled Connect';

  // ---- Cross-computer reach ----------------------------------------------------------------------------------------
  // Every lead and worker gets the designated workstations of its own workspace, a way to act on them in the same
  // turn, and a hub rail that never shows a deferral to another computer or lead as the answer.
  // Authority: the existing worker placement (workerComputerAllowed / connectWorkerComputerAllowed); no new listener.
  function localReachName() {
    const named = String(connectConfig?.localName || '').trim();
    return named || os.hostname() || LOCAL_COMPUTER_NAME;
  }

  function reachFolderOf(workspace, ids) {
    const row = (workspace?.folders || []).find((f) => ids.includes(f?.computerId) && typeof f?.path === 'string' && f.path.trim());
    return row ? row.path.trim() : null;
  }

  // The designated workstations of ONE workspace as the hub sees them. Viewer-only computers are listed only to be
  // named as never-a-target; computers of other workspaces never appear.
  function workstationRoster(lead) {
    const workspace = state.workspaces.find((ws) => ws.id === lead?.workspaceId) || null;
    const members = workspace ? (workspace.computers || []) : [];
    const rows = [];
    const seen = new Set();
    for (const member of members) {
      const id = typeof member?.computerId === 'string' ? member.computerId : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const designated = member.allowWorkers === true;
      if (id === LOCAL_COMPUTER_ID) {
        rows.push({ id, name: localReachName(), aliases: [LOCAL_COMPUTER_NAME, 'hub computer'], kind: 'local', hub: true,
          platform: process.platform,
          folder: reachFolderOf(workspace, [id]) || ((lead.computerId || LOCAL_COMPUTER_ID) === LOCAL_COMPUTER_ID ? lead.workspace : null),
          online: true, status: 'online', viewerOnly: false, workTarget: designated && fleetHubBridge.getLocalAllowWorkers() });
        continue;
      }
      if (computersStore.exists(id)) {
        const c = computersStore.get(id) || {};
        rows.push({ id, name: c.name || id, aliases: [c.sshTarget].filter(Boolean), kind: 'ssh', hub: false,
          platform: c.probe?.platform || 'linux', folder: reachFolderOf(workspace, [id]) || c.folder || c.probe?.home || null,
          online: Boolean(c.probe?.reachable), status: c.probe?.reachable ? 'online' : 'offline',
          viewerOnly: false, workTarget: designated && c.allowWorkers !== false });
        continue;
      }
      const cc = findConnectLeadComputerSync(id);
      const status = cc ? String(cc.status || 'connected').toLowerCase() : 'offline';
      const online = Boolean(cc) && !['offline', 'paused', 'unavailable'].includes(status);
      // An offline work computer reports workAllowed=false (and therefore allowWorkers/deviceWorkAllowed=false
      // in findConnectLeadComputerSync) solely because it is disconnected; check those flags only when online.
      const viewerOnly = Boolean(cc && (cc.policyAllowWorkers === false
        || (online && (cc.allowWorkers === false || cc.deviceWorkAllowed === false || cc.workAllowed === false))));
      rows.push({ id, name: cc?.label || cc?.name || displayComputerName(id),
        aliases: [cc?.computerId, cc?.connectedPairId].filter((a) => a && a !== id), kind: 'connect', hub: false,
        platform: cc?.platform || 'unknown OS',
        folder: reachFolderOf(workspace, [id, cc?.connectedPairId, cc?.computerId].filter(Boolean)) || cc?.folder || null,
        online, status,
        viewerOnly, workTarget: designated && !viewerOnly });
    }
    return rows;
  }

  function reachTextFor(lead, { placement, here, mode, mcp = false } = {}) {
    try {
      return reachInstructions({ roster: workstationRoster(lead), here: here || lead.computerId || LOCAL_COMPUTER_ID,
        placement, mcp, fleetOff: state.fleetMode === 'off', readOnly: mode === 'READ', via: REACH_VIA_LONG });
    } catch {
      return '';
    }
  }

  // The reach block goes just before the latest request, so the request stays the last thing the agent reads.
  function applyContractReach(contract, text) {
    if (!text || !contract) return contract;
    let objective = String(contract.objective || '');
    const room = 120_000 - text.length - 2;
    if (objective.length > room) objective = objective.slice(objective.length - room);
    const at = objective.lastIndexOf('\n\nLatest user request:\n');
    contract.objective = at >= 0 ? `${objective.slice(0, at)}\n\n${text}${objective.slice(at)}` : `${text}\n\n${objective}`;
    if (contract.scope && typeof contract.scope.prompt === 'string') {
      contract.scope.prompt += ' Other designated workstations of this workspace are reached through the hub as the objective explains; never tell the user to move work to another computer or lead.';
    }
    return contract;
  }

  // M1 fix: never fall back to os.homedir() for a scoped/fenced workspace (require an explicit local folder
  // or fencedFolder), and prefer process.env.HOME/USERPROFILE before os.homedir() for unscoped workspaces.
  function reachLocalCwd(lead) {
    const workspace = state.workspaces.find((ws) => ws.id === lead.workspaceId) || null;
    const folder = reachFolderOf(workspace, [LOCAL_COMPUTER_ID])
      || ((lead.computerId || LOCAL_COMPUTER_ID) === LOCAL_COMPUTER_ID ? lead.workspace : null)
      || (typeof workspace?.fencedFolder === 'string' && workspace.fencedFolder.trim() ? workspace.fencedFolder.trim() : null);
    if (folder) return expandLocalPath(folder);
    if (scopedWorkspace(workspace)) return null;
    const envHome = (typeof process.env.HOME === 'string' && process.env.HOME.trim())
      || (typeof process.env.USERPROFILE === 'string' && process.env.USERPROFILE.trim())
      || '';
    return envHome || os.homedir();
  }

  function hasOtherWorkstation(lead, here) {
    return workstationRoster(lead).some((row) => row.workTarget && row.id !== here);
  }

  // Arms the hub's own worker command for this turn so its reach steps pass the existing placement checks. The token
  // stays on the hub (a remote turn reaches it only through the hub-side `workstations` MCP) and dies with the turn.
  // A token minted here is reach-only: it starts nothing on the lead's own computer and no automatic placement, so a
  // Fleet Off, read-only or Connect turn gains no delegation it did not have.
  function armReach(lead, run, { here, cwd, mode }) {
    if (!workerHubUrl || state.execMode !== 'live-cli' || !hasOtherWorkstation(lead, here)) return null;
    if (!run.workerRunToken) run.reachOnly = true;
    run.workerRunToken ||= `thrun_${crypto.randomBytes(32).toString('base64url')}`;
    run.workerScope ||= { cwd: cwd || reachLocalCwd(lead), workspaceId: lead.workspaceId, workspace: lead.workspace,
      computerId: lead.computerId, provider: lead.provider };
    run.workerScope.readOnly = mode === 'READ';
    run.reachFrom = here;
    return { TEHARNESS_HUB_URL: workerHubUrl, TEHARNESS_LEAD_ID: lead.id, TEHARNESS_RUN_TOKEN: run.workerRunToken };
  }

  // The lead's own vendor when the target computer has it, else the first vendor it has (provider priority order).
  function reachProviderFor(lead, computerId, requested) {
    if (requested && requested !== 'auto') return requested;
    const order = [...new Set([lead.provider, ...(Array.isArray(state.providerPriority) ? state.providerPriority : []),
      'claude', 'codex', 'grok', 'antigravity'])].filter((p) => DRIVER_SPECS[p]?.bin);
    try {
      const has = computerId === LOCAL_COMPUTER_ID
        ? (p) => Boolean(detectCli(DRIVER_SPECS[p].bin)?.installed)
        : (p) => vendorsFromClis(computersStore.get(computerId)?.probe?.clis).includes(p);
      return order.find(has) || 'auto';
    } catch {
      return 'auto';
    }
  }

  function reachPlacementFor(lead, here) {
    if (here === LOCAL_COMPUTER_ID) return lead.provider === 'custom' || !workerHubUrl ? 'marker' : 'local';
    if (computersStore.exists(here)) return 'ssh';
    return 'connect';
  }

  function recordReach(lead, turnId, action, detail) {
    const text = scrubSecrets(String(detail || '')).slice(0, 500);
    store.appendEvent({ type: 'lead_reach', leadId: lead.id, turnId: turnId || null, action, detail: text });
    addBoardActivity({ id: `b_${crypto.randomBytes(3).toString('hex')}`, at: nowIso(), author: lead.id,
      provider: lead.provider, tag: 'REACH', text: `${lead.name}: ${text}`.slice(0, 300) });
  }

  // A hub-routed step: the same worker placement a lead's own `worker start --computer` uses (Connect, SSH or the hub
  // computer). It is one step of this lead's own work, so it runs in every Fleet mode, Off included. The result comes
  // back to the lead as a worker result (deliverWorkerResultToLead).
  async function routeReachStep(lead, target, objective, { parentReplyId = null, readOnly = false, round = 0, here = null } = {}) {
    if (!lead || !leadIsAvailable(lead)) return { ok: false, error: 'lead_unavailable', message: 'The lead is no longer available.' };
    const originId = here || lead.computerId || LOCAL_COMPUTER_ID;
    const row = workstationRoster(lead).find((r) => r.id === target?.id);
    // M3 fix: a reach step must target a *different* designated workstation, never bypass Fleet Off onto originId.
    if (!row?.workTarget || row.id === originId) {
      return { ok: false, error: 'worker_computer_not_allowed',
        message: row?.id === originId
          ? `${row.name} is already this turn's computer.`
          : `${target?.name || 'That computer'} is ${row?.viewerOnly ? 'viewer only' : 'not a designated workstation of this workspace'}.` };
    }
    const delegation = { parentReplyId, isCurrent: () => leadIsAvailable(lead), onAdmitted: () => () => {} };
    const mode = readOnly ? 'READ' : 'ACT';
    let out;
    if (row.kind === 'connect') {
      const cc = await resolveConnectWorkerComputer(row.id);
      if (!cc) return { ok: false, error: 'computer_unreachable', message: `${row.name} is offline.` };
      out = await dispatchConnectWorker(lead, cc, { objective, mode, reach: true, reachRouted: true, reachRound: round }, delegation);
    } else {
      const provider = reachProviderFor(lead, row.id, null);
      const folder = row.kind === 'ssh' ? (row.folder || '~') : reachLocalCwd(lead);
      // M1 fix: always validate folder (including local targets) against workerPlacementAllowed / scoped workspace fence.
      if (!folder || !workerPlacementAllowed(lead, row.id, folder)) {
        return { ok: false, error: 'worker_computer_not_allowed', message: `This workspace does not allow work on ${row.name}.` };
      }
      out = await workerRunner.dispatchWorker(lead, { objective, provider, computerId: row.id, mode, folder, reach: true,
        reachRouted: true, reachRound: round }, { delegation });
    }
    return out || { ok: false, error: 'dispatch_failed', message: 'The step could not start.' };
  }

  // A chain of hub-routed steps (each result comes back as a turn that may name another step) stops after this depth.
  const REACH_MAX_ROUNDS = REACH_MAX_CONTINUATIONS + 4;

  // The hub rail. Runs on every final lead answer: `[TEHarness on <computer>: <step>]` lines are run on that
  // computer; an answer that still defers to another computer or lead is never shown as the answer. The hub continues
  // the turn with a correction (at most REACH_MAX_CONTINUATIONS), then routes the step itself.
  function planReachRail({ lead, turn, assistantMsg, workerObj, replyText, promptText, here, mode }) {
    if (!hasOtherWorkstation(lead, here) && !/\[TEHarness on /i.test(replyText || '')) return null;
    const roster = workstationRoster(lead);
    const n = Number(turn?.opts?.reachRail || 0);
    const original = String(turn?.opts?.reachRequest || promptText || '');
    const readOnly = mode === 'READ';
    const placement = reachPlacementFor(lead, here);
    const instructions = () => reachTextFor(lead, { placement, here, mode, mcp: placement === 'connect' && REMOTE_REACH_MCP });
    const parsed = parseReachSteps(replyText);
    const notes = [];
    const actions = [];
    const log = (action, detail) => {
      workerObj?.logs?.push(`[reach] ${detail}`);
      recordReach(lead, assistantMsg.id, action, detail);
    };
    const followup = (label, prompt, rail) => {
      submitLeadMessages([lead], label, {
        mode: turn?.opts?.mode || lead.mode, promptOverride: prompt, messageRole: 'system', messageKind: 'reach-rail',
        reachRail: rail, reachRequest: original,
      });
    };
    const startRouted = (target, objective, action) => {
      routeReachStep(lead, target, objective, { parentReplyId: assistantMsg.id, readOnly, round: n, here }).then((out) => {
        if (out?.ok) {
          log(action, `started ${out.worker?.id || 'a step'} on ${target.name} through ${REACH_VIA}`);
          return;
        }
        const why = out?.message || out?.error || 'unknown error';
        log(`${action}-failed`, `${target.name}: ${why}`);
        if (n <= REACH_MAX_CONTINUATIONS) {
          followup(`Reach: ${target.name} could not take the step`, `[TEHarness reach] The hub could not start the step on ${target.name}: ${why}. Do not ask the user to move the work. Use another designated workstation, retry, or finish what you can, and say what you did.\n\n${instructions()}`, REACH_MAX_CONTINUATIONS + 1);
        }
      }).catch(() => {});
    };
    for (const step of parsed.steps) {
      const target = resolveReachTarget(step.computer, roster);
      if (target && target.id === here) {
        notes.push(`TEHarness did not run "${step.step}": ${target.name} is already this lead's computer.`);
        log('step-refused', `${target.name} is already this lead's computer`);
      } else if (target?.workTarget && !target.online) {
        notes.push(`${target.name} is offline, so TEHarness did not run "${step.step}" there; this lead was told to wait, retry or use another workstation.`);
        actions.push(() => {
          log('step-offline', `${target.name} offline`);
          if (n <= REACH_MAX_CONTINUATIONS) {
            followup(`Reach: ${target.name} is offline`, `[TEHarness reach] ${target.name} is offline, so the hub did not run "${step.step}" there. Do not ask the user to move the work: use another designated workstation, or say it is offline and what you did.\n\n${instructions()}`, REACH_MAX_CONTINUATIONS + 1);
          }
        });
      } else if (target?.workTarget && n >= REACH_MAX_ROUNDS) {
        notes.push(`TEHarness did not start "${step.step}" on ${target.name}: this request already went through ${REACH_MAX_ROUNDS} hub rounds.`);
        log('step-limit', `${target.name}: round limit ${REACH_MAX_ROUNDS}`);
      } else if (target?.workTarget) {
        notes.push(`TEHarness is running this on ${target.name} through ${REACH_VIA}: ${step.step}`);
        actions.push(() => startRouted(target, step.step, 'step'));
      } else {
        const why = target?.viewerOnly ? `${target.name} is viewer only` : `${step.computer} is not a designated workstation of this workspace`;
        notes.push(`TEHarness did not run "${step.step}": ${why}.`);
        log('step-refused', why);
      }
    }
    const rest = parsed.steps.length ? parsed.text : String(replyText || '');
    const detection = hasOtherWorkstation(lead, here) ? detectDeferral(rest, { names: rosterNames(roster) }) : { deferral: false };
    if (!detection.deferral && !parsed.steps.length) return null;
    let kept = rest;
    let railState = null;
    if (detection.deferral) {
      const target = deferralTarget(detection, roster, here);
      kept = stripDeferral(rest, detection);
      if (n < REACH_MAX_CONTINUATIONS) {
        notes.push(`TEHarness is continuing this through ${REACH_VIA}${target ? ` on ${target.name}` : ''} (automatic continuation ${n + 1} of ${REACH_MAX_CONTINUATIONS}).`);
        railState = { action: 'continue', n: n + 1, target: target?.id || null };
        actions.push(() => {
          log('continue', `continuation ${n + 1} of ${REACH_MAX_CONTINUATIONS}${target ? ` toward ${target.name}` : ''}`);
          followup(`Reach: continue through ${REACH_VIA}${target ? ` on ${target.name}` : ''}`,
            reachContinuationPrompt({ detection, target, instructions: instructions(), n: n + 1, via: REACH_VIA_LONG }), n + 1);
        });
      } else if (n === REACH_MAX_CONTINUATIONS && target?.workTarget && target.online && target.id !== here) {
        // M3 & M4 fix: only route when target is online AND distinct from this lead's own computer.
        notes.push(`TEHarness started this on ${target.name} through ${REACH_VIA}; the result follows in this conversation.`);
        railState = { action: 'route', n, target: target.id };
        actions.push(() => startRouted(target, routedObjective({ originalRequest: original, leadName: lead.name,
          leadComputerName: roster.find((row) => row.id === here)?.name || displayComputerName(here), detection, target, via: REACH_VIA_LONG }), 'route'));
      } else if (n > REACH_MAX_CONTINUATIONS) {
        notes.push(`TEHarness already ran this step through ${REACH_VIA}; its result is above in this conversation.`);
        railState = { action: 'done', n, target: target?.id || null };
      } else {
        const offline = target && !target.online;
        notes.push(offline
          ? `${target.name} is offline, so TEHarness could not run this step there yet; it stays with this lead.`
          : 'TEHarness could not route this step to another designated workstation of this workspace.');
        railState = { action: 'stopped', n, target: target?.id || null };
        actions.push(() => log('stopped', offline ? `${target.name} offline` : 'no routable workstation'));
      }
    }
    if (railState) assistantMsg.reachRail = railState;
    return {
      text: [kept, notes.map((line) => `_${line}_`).join('\n')].filter((part) => String(part || '').trim()).join('\n\n'),
      afterFinish() {
        for (const action of actions) {
          try { action(); } catch {}
        }
      },
    };
  }

  // A worker's own answer gets the same rail: its step lines and a deferral are routed by the hub, and the lead
  // receives the result with the deferral removed.
  function workerReachRewrite(lead, result, text) {
    if (!text || result?.reachRouted || result?.reachChecked) return text;
    const here = result.computerId || LOCAL_COMPUTER_ID;
    const roster = workstationRoster(lead);
    // M3 fix: only rewrite when another designated workstation exists.
    if (!roster.some((row) => row.workTarget && row.id !== here)) return text;
    const parsed = parseReachSteps(text);
    const detection = detectDeferral(parsed.text, { names: rosterNames(roster) });
    const jobs = parsed.steps.map((s) => ({ step: s.step, target: resolveReachTarget(s.computer, roster), ref: s.computer }));
    if (detection.deferral) {
      const target = deferralTarget(detection, roster, here);
      if (target && target.id !== here) {
        jobs.push({ target, step: routedObjective({ originalRequest: result.objective || result.name || '', leadName: lead.name,
          leadComputerName: displayComputerName(here), detection, target, via: REACH_VIA_LONG }) });
      }
    }
    if (!jobs.length && !detection.deferral) return text;
    result.reachChecked = true;
    // M2 fix: preserve READ-only mode so a READ worker can never escalate to ACT via reach routing.
    const readOnly = result.mode === 'READ' || lead.mode === 'READ';
    const round = Number(result.reachRound) || 0;
    const notes = [];
    for (const job of jobs) {
      if (!job.target?.workTarget || job.target.id === here) {
        const why = job.target?.id === here
          ? "already this worker's computer"
          : (job.target?.viewerOnly ? 'viewer only' : 'not a designated workstation of this workspace');
        notes.push(`[TEHarness reach] Not run on ${job.target?.name || job.ref}: ${why}.`);
        continue;
      }
      if (!job.target.online) {
        notes.push(`[TEHarness reach] Not run on ${job.target.name}: offline.`);
        continue;
      }
      notes.push(`[TEHarness reach] Started on ${job.target.name} through ${REACH_VIA}; its result follows as another worker result.`);
      routeReachStep(lead, job.target, job.step, { parentReplyId: result.parentReplyId || null, readOnly, round, here }).then((out) => {
        recordReach(lead, result.parentReplyId, out?.ok ? 'worker-route' : 'worker-route-failed',
          `${result.id} -> ${job.target.name}${out?.ok ? '' : `: ${out?.message || out?.error}`}`);
      }).catch(() => {});
    }
    return [detection.deferral ? stripDeferral(parsed.text, detection) : parsed.text, ...notes].filter(Boolean).join('\n\n');
  }

  const activeConnectWorkers = new Map();

  async function resolveConnectWorkerComputer(targetId) {
    const id = typeof targetId === 'string' ? targetId.trim() : '';
    if (!id || id === LOCAL_COMPUTER_ID) return null;
    let found = findConnectLeadComputerSync(id);
    if (!found && (id.startsWith('pair-') || id.startsWith('device-'))) {
      await fleetHubBridge.reconcileFraComputers().catch(() => null);
      found = findConnectLeadComputerSync(id);
    }
    if (!found && id.startsWith('pair-') && connectConfig?.brokerUrl && connectConfig?.tokenFile) {
      const probed = await readAllComputerResources({ force: true }).catch(() => null);
      if (probed) found = findConnectLeadComputerSync(id);
    }
    return found || null;
  }

  function connectWorkerComputerAllowed(lead, connectComp, requestedFolder, strictFolder = false) {
    const workspace = state.workspaces.find(ws => ws.id === lead.workspaceId);
    const leadCompId = lead.computerId || LOCAL_COMPUTER_ID;
    let leadGranted = false;
    if (computersStore.exists(leadCompId)) {
      const hostAllowsLead = leadCompId === LOCAL_COMPUTER_ID
        ? fleetHubBridge.getLocalAllowWorkers()
        : (computersStore.get(leadCompId)?.allowWorkers !== false);
      leadGranted = hostAllowsLead && (!workspace || workspace.computers.some(member => member.computerId === leadCompId && member.allowWorkers === true));
    } else {
      const leadConnect = findConnectLeadComputerSync(leadCompId);
      if (isConnectWorkComputerEligible(leadConnect)) {
        const lIds = [leadCompId, leadConnect.connectedPairId, leadConnect.computerId].filter(Boolean);
        leadGranted = !workspace || workspace.computers.some(member => lIds.includes(member.computerId) && member.allowWorkers === true);
      }
    }
    if (!leadGranted || !connectComp) {
      return { workspace, allowed: false, reason: 'lead_or_host_not_allowed', folder: null };
    }
    const connectHostAllowed = connectComp.allowWorkers !== false
      && connectComp.policyAllowWorkers !== false
      && connectComp.deviceWorkAllowed !== false;
    if (!connectHostAllowed) {
      return { workspace, allowed: false, reason: 'viewer_only', folder: null };
    }
    const peerIds = [connectComp.connectedPairId, connectComp.computerId].filter(Boolean);
    const wsGranted = !workspace || workspace.computers.some(member =>
      peerIds.includes(member.computerId) && member.allowWorkers === true
    );
    if (!wsGranted) {
      return { workspace, allowed: false, reason: 'workspace_not_allowed', folder: null };
    }
    const wsFolders = workspace && Array.isArray(workspace.folders)
      ? workspace.folders.filter(f => peerIds.includes(f?.computerId) && typeof f?.path === 'string' && f.path.trim())
      : [];
    const reqF = typeof requestedFolder === 'string' ? requestedFolder.trim() : '';
    const leadWsNorm = typeof lead?.workspace === 'string' ? lead.workspace.trim() : '';
    const isLeadDefaultRoot = Boolean(reqF && leadWsNorm && reqF === leadWsNorm);
    let folder = '';
    if (reqF && !isLeadDefaultRoot) {
      if (strictFolder || wsFolders.length > 0) {
        const matched = wsFolders.find(f => f.path.trim() === reqF);
        if (!matched && (!connectComp.folder || connectComp.folder.trim() !== reqF)) {
          return { workspace, allowed: false, reason: 'folder_not_allowed', folder: null };
        }
      }
      folder = reqF;
    } else {
      folder = wsFolders[0]?.path?.trim() || (typeof connectComp.folder === 'string' ? connectComp.folder.trim() : '');
    }
    if (!folder) {
      return { workspace, allowed: false, reason: 'missing_folder', folder: null };
    }
    return { workspace, allowed: true, reason: null, folder };
  }

  function connectWorkerProviders(computer) {
    if (Array.isArray(computer?.clis) && computer.clis.length > 0) {
      const clis = new Set(computer.clis.map((c) => String(c || '').trim().toLowerCase()));
      const providers = new Set();
      if (clis.has('claude')) providers.add('claude');
      if (clis.has('codex')) providers.add('codex');
      if (clis.has('grok')) providers.add('grok');
      if (clis.has('agy') || clis.has('antigravity') || clis.has('gemini')) providers.add('antigravity');
      return providers;
    }
    return new Set(['claude', 'codex', 'grok']);
  }

  // A saved Connect row can predate the device's newest seat (such as Antigravity/Gemini enabled after
  // the hub last probed it), so probe the device once before refusing a vendor it may now offer.
  // Latest "why this provider is not offered" report per Connect pair (from its probe).
  const connectProviderHealthByPair = new Map();
  function connectProviderHold(connectComp, provider) {
    const pairId = connectComp?.connectedPairId;
    const hold = pairId ? connectProviderHealthByPair.get(pairId)?.[provider] : null;
    if (!hold || !(Date.parse(hold.until) > Date.now())) return null;
    return hold;
  }

  // What the Connect computer's runtime last said it carries over reverse-MCP ({ gemini: true } on a Windows
  // runtime 2.1.27+), from a probe no older than ten minutes. Missing or stale means "not carried".
  const CONNECT_CAPABILITY_MAX_AGE_MS = 10 * 60_000;
  const connectReverseMcpByPair = new Map();
  function freshConnectReverseMcpEntry(connectComp) {
    const now = Date.now();
    const pairId = connectComp?.connectedPairId;
    const probed = pairId ? connectReverseMcpByPair.get(pairId) : null;
    const validProbed = probed && (now - probed.at <= CONNECT_CAPABILITY_MAX_AGE_MS)
      ? { at: probed.at, caps: probed.caps || null }
      : null;
    const cache = computerResourcesCache;
    let validCached = null;
    if (cache && (now - cache.atMs <= CONNECT_CAPABILITY_MAX_AGE_MS)) {
      const byId = cache.body?.resourcesById || {};
      const res = [pairId, connectComp?.computerId].filter(Boolean).map((id) => byId[id]).find((row) => row && typeof row === 'object');
      if (res && res.probeRestricted !== true && res.resourceNote !== 'Probe unavailable' && res.resourceNote !== 'Probe timed out') {
        validCached = { at: cache.atMs, caps: res.reverseMcpCapabilities || null };
      }
    }
    if (validProbed && validCached) return validCached.at >= validProbed.at ? validCached : validProbed;
    return validProbed || validCached;
  }

  function connectReverseMcpCapabilities(connectComp) {
    return freshConnectReverseMcpEntry(connectComp)?.caps || null;
  }

  async function connectComputerProviders(connectComp, provider) {
    const cached = connectWorkerProviders(connectComp);
    const needsWin32GeminiProbe = (provider === 'antigravity' || provider === 'gemini')
      && String(connectComp?.platform || '').toLowerCase() === 'win32'
      && !freshConnectReverseMcpEntry(connectComp);
    if (!provider || (cached.has(provider) && !needsWin32GeminiProbe) || !connectComp?.connectedPairId) return cached;
    try {
      const { body: inventory } = await probeConnectedComputerResources(connectConfig, {
        pairId: connectComp.connectedPairId,
        fetchImpl: options.fetchImpl || fetch,
      });
      const fresh = (inventory?.devices || []).find((device) => device.id === connectComp.connectedPairId
        && device.workAllowed && (!connectComp.folder || device.folder === connectComp.folder));
      if (!fresh) return cached;
      connectProviderHealthByPair.set(connectComp.connectedPairId, fresh.providerHealth || {});
      connectReverseMcpByPair.set(connectComp.connectedPairId, { at: Date.now(), caps: fresh.reverseMcpCapabilities || null });
      fleetHubBridge.recordPeerCapabilities([fresh]);
      return connectWorkerProviders(fresh);
    } catch {
      return cached;
    }
  }

  // Antigravity model ids carry their effort ("gemini-4-neon-high") and a Connect device accepts only those
  // exact seat ids, so send the id the local agy driver would launch, with no separate effort.
  function connectLaunchModel(provider, requested, effort) {
    const text = typeof requested === 'string' ? requested.trim() : '';
    if (provider !== 'antigravity') return { model: text || null, effort: effort || null };
    if (/-(?:minimal|low|medium|high|xhigh|max|ultra)$/.test(text)) return { model: text, effort: null };
    const entry = resolveModel('antigravity', text || null);
    return { model: launchModelId(entry, effectiveEffort(entry, effort)), effort: null };
  }

  async function resolveAutoWorkerTarget({ lead, body = {}, delegation = false, ignoreFleetOff = false } = {}) {
    const summary = fleetHubBridge.getQuickSummary();
    let fleetDevices = Array.isArray(summary?.computers) ? summary.computers : [];
    if (fleetDevices.length <= 1 && connectConfig?.brokerUrl && connectConfig?.tokenFile) {
      const synced = await fleetHubBridge.reconcileFraComputers().catch(() => null);
      if (Array.isArray(synced?.computers) && synced.computers.length) {
        fleetDevices = synced.computers;
      }
    }
    const resourcesSnapshot = await readAllComputerResources().catch(() => null);
    const requestedFolder = (typeof body.folder === 'string' && body.folder.trim())
      || (typeof body.workspace === 'string' && body.workspace.trim())
      || '';
    const objective = String(body.task || body.objective || body.prompt || body.title || body.name || '').trim();
    const effort = String(body.effort || '').trim().toLowerCase();
    const requestedProvider = String(body.provider || '').trim().toLowerCase();
    const requestedKind = String(body.kind || '').trim().toLowerCase();
    const effortCompatible = !effort || ['low', 'medium', 'high', 'xhigh'].includes(effort);
    const maxConnectObjectiveLen = getDirectConnectWorkTransport() ? 120_000 : 2000;
    const lengthCompatible = !delegation || objective.length <= maxConnectObjectiveLen;
    const leadWs = state.workspaces.find((w) => w.id === lead?.workspaceId) || null;
    const sshComputers = listAllComputers().filter((c) => !c.local && c.sshTarget);
    return selectAutoWorkerComputer({
      automaticComputeManagement: state.automaticComputeManagement !== false,
      lead,
      objective,
      effort,
      fleetMode: state.fleetMode,
      isFleetModeActive: (isFleetMode(state.fleetMode) || state.fleetMode === 'native') && effortCompatible && lengthCompatible,
      requestedFolder,
      requestedProvider,
      requestedKind,
      delegation,
      actPermission: state.actPermission,
      localComputerId: summary?.localComputerId || 'local',
      localAllowWorkers: fleetHubBridge.getLocalAllowWorkers(),
      localFolder: requestedFolder || lead?.workspace || '',
      resourcesSnapshot,
      fleetDevices,
      sshComputers,
      sshFolderForComputer: (comp) => leadWs?.folders?.find((f) => f.computerId === comp.id)?.path
        || (leadWs?.computerId === comp.id ? leadWs.path : '')
        || comp.probe?.home
        || comp.home
        || '~',
      checkAdmission: (cid) => {
        const scope = { computerId: cid, workspaceId: lead?.workspaceId };
        const isConnectPeer = cid !== LOCAL_COMPUTER_ID && !computersStore.exists(cid) && Boolean(findConnectLeadComputerSync(cid));
        const allowUnmeasured = isConnectPeer && resolveLaunchLimits(state, scope).maxCpuPercent === DEFAULT_MAX_CPU_PERCENT;
        return resources.check(scope, { allowUnmeasured });
      },
      isConnectWorkComputerEligible,
      connectWorkerComputerAllowed,
      connectWorkerProviders,
      workerPlacementAllowed: state.leads.includes(lead)
        ? workerPlacementAllowed
        : ((l, cid, f) => workerComputerAllowed(l, cid, f).allowed),
      ignoreFleetOff: ignoreFleetOff && effortCompatible && lengthCompatible,
    });
  }

  function buildConnectDirectLeadContract({ objective, computerId, provider, model, effort, mode, folder }) {
    const cleanObj = String(objective || 'Respond to the user request').trim().slice(0, 120_000);
    const readOnly = mode === 'READ';
    const targetDeviceId = typeof computerId === 'string' && computerId.trim() && !computerId.startsWith('pair-')
      ? computerId.trim()
      : undefined;
    return {
      objective: cleanObj,
      ...(targetDeviceId ? { computerId: targetDeviceId } : {}),
      provider: provider === 'antigravity' ? 'gemini' : provider,
      ...(model ? { model } : {}),
      ...(effort ? { vendorEffort: effort } : {}),
      scope: {
        mode: 'folder',
        access: readOnly ? 'read-only' : 'read-write',
        folder,
        prompt: readOnly
          ? `Operate strictly inside ${folder}. Respond directly to the user's request as an interactive lead. Perform read-only inspection only; do not modify files or system configuration.`
          : `Operate strictly inside ${folder}. Respond directly to the user's request as an interactive lead.`,
      },
      rules: {
        folder_scope: `Work strictly inside ${folder} and never print raw secrets, tokens, or private keys.`,
        ...(readOnly ? { read_only: 'Perform read-only inspection only; do not create, edit, or delete files or modify services.' } : {}),
      },
      checks: [],
    };
  }

  function isLegacyReadOnlyScopeError(errOrObj) {
    if (!errOrObj) return false;
    const code = String(errOrObj.code || errOrObj.error || '').toUpperCase();
    const msg = String(errOrObj.message || errOrObj.error || (typeof errOrObj === 'string' ? errOrObj : ''));
    return code === 'FLEET_V5_SCOPE_INVALID'
      || /FLEET_V5_SCOPE_INVALID/i.test(msg)
      || (/scope/i.test(msg) && /read-write/i.test(msg));
  }

  function buildConnectWorkerContract({ objective, computerId, provider, model, effort, mode, folder }) {
    const cleanObj = String(objective || 'Verify workspace').trim().slice(0, 2000);
    const readOnly = mode === 'READ';
    const taskId = `worker-${crypto.randomBytes(3).toString('hex')}`;
    const doneText = readOnly
      ? 'Completed the read-only task inside the workspace folder and produced a concise factual summary without modifying files.'
      : 'Completed the requested task inside the workspace folder and verified the result cleanly.';
    return {
      objective: cleanObj,
      computerId,
      provider: provider === 'antigravity' ? 'gemini' : provider,
      ...(model ? { model } : {}),
      ...(effort ? { vendorEffort: effort } : {}),
      scope: {
        mode: 'folder',
        access: readOnly ? 'read-only' : 'read-write',
        folder,
        prompt: readOnly
          ? `Operate strictly inside ${folder}. Perform read-only inspection only; do not modify files or system configuration.`
          : `Operate strictly inside ${folder}. Keep changes scoped strictly to the requested objective.`,
      },
      rules: {
        folder_scope: `Work strictly inside ${folder} and never print raw secrets, tokens, or private keys.`,
        ...(readOnly ? { read_only: 'Perform read-only inspection only; do not create, edit, or delete files or modify services.' } : {}),
      },
      catalog: [
        {
          id: taskId,
          version: '1.0.0',
          kind: 'atom',
          role: 'task',
          text: cleanObj,
          semantics: {
            kind: 'task',
            completion: {
              done: doneText,
              checks: [
                {
                  id: `${taskId}-ok`,
                  description: 'Verify the workspace folder is accessible on the target computer.',
                  command: 'node -e "const fs=require(\'fs\');if(!fs.existsSync(process.cwd()))process.exit(1);console.log(\'OK\',process.cwd());"',
                  timeoutSeconds: 60,
                },
              ],
            },
            intention: [
              {
                about: 'command choice and reporting format',
                intent: 'Choose safe commands within the authorized folder and return a concise factual summary directly addressing the objective.',
              },
            ],
          },
        },
      ],
      compose: [
        {
          use: taskId,
        },
      ],
    };
  }

  async function stopConnectWorker(lead, workerId, reason = 'Stopped by operator') {
    const entry = activeConnectWorkers.get(workerId);
    const w = (lead.workers || []).find(row => row.id === workerId);
    if (!entry && (!w || w.placement !== 'connect')) return null;
    if (w?.dispatchSource === 'lead' && isTerminalWorkerStatus(workerStatus(lead, w).status)) {
      return { ok: true, stopped: false, workerId, killedPid: null, worker: w };
    }
    if (entry) {
      entry.cancelled = true;
      if (entry.pollTimer) clearTimeout(entry.pollTimer);
      activeConnectWorkers.delete(workerId);
      entry.releaseCli?.();
    }
    // A worker still being reattached after a hub restart has no poll entry yet.
    if (w?.connectReattach) {
      w.connectReattach.pending = false;
      delete w.connectReattach;
      w.statusLine = '';
    }
    const cid = entry?.contractId || w?.contractId || null;
    const directTransport = !entry && w?.connectRoute?.direct && w.connectRoute.pairId && !isTerminalWorkerStatus(w.status)
      ? getDirectConnectWorkTransport() : null;
    if (cid && typeof entry?.cancelDirect === 'function') {
      await entry.cancelDirect(reason).catch(() => null);
    } else if (cid && directTransport) {
      await directTransport.call(w.connectRoute.pairId, 'cancel', { contractId: cid, reason }, { timeoutMs: 20_000 }).catch(() => null);
    } else if (cid && fleetHubBridge.enabled) {
      await fleetHubBridge.cancelContract({ contractId: cid, reason }).catch(() => null);
    }
    if (w) stopConnectRunKnowledge(w);
    if (w) {
      w.status = 'stopped';
      w.error = reason;
      delete w.restartDispatch;
      w.elapsedSec = Number(Math.max(0.05, (Date.now() - (entry?.startedAt || Date.now())) / 1000).toFixed(2));
      w.logs = [...(w.logs || []), `[stop] ${reason}`].slice(-30);
      if (w.dispatchSource === 'lead') deliverWorkerResultToLead(lead, w);
      saveState();
      broadcast('state', fullSnapshot());
    }
    return { ok: true, stopped: true, workerId, killedPid: null, remoteStop: cid ? { contractId: cid, cancelled: true } : null, worker: w || null };
  }

  function connectAccountError(id) {
    if (id == null || (typeof id === 'string' && ['', 'auto', 'automatic'].includes(id.trim().toLowerCase()))) return null;
    return { ok: false, status: 400, error: 'account_binding_unavailable',
      message: 'This Connect route supports vendor selection only. Choose Automatic for the subscription.' };
  }

  async function dispatchConnectWorker(lead, connectComp, body = {}, delegation = null) {
    const bindingError = connectAccountError(body.accountId);
    if (bindingError) return bindingError;
    if (state.fleetMode === 'off' && body.reach !== true) {
      return { ok: false, status: 429, error: 'parallelism_limit',
        message: 'Fleet is off on this hub. Choose Native or a Fleet mode to run a Connect worker.' };
    }
    if (connectComp.status === 'offline' || connectComp.status === 'paused') {
      return {
        ok: false,
        status: 400,
        error: 'computer_unreachable',
        message: `Connected computer "${connectComp.label || connectComp.connectedPairId || connectComp.computerId}" is currently ${connectComp.status}.`,
      };
    }
    const approvalRefusal = { ok: false, status: 403, error: 'worker_approval_unavailable',
      message: 'Connect workers cannot use this hub’s per-action approval mode.' };
    if (delegation && state.actPermission === 'ask') return approvalRefusal;
    const requestedFolder = (typeof body.folder === 'string' && body.folder.trim())
      || (typeof body.workspace === 'string' && body.workspace.trim())
      || '';
    const check = connectWorkerComputerAllowed(lead, connectComp, requestedFolder, Boolean(delegation));
    const displayComputerId = connectComp.connectedPairId || connectComp.computerId;
    if (!check.allowed || (delegation && !workerPlacementAllowed(lead, displayComputerId, check.folder))) {
      const msg = check.reason === 'viewer_only'
        ? `Computer "${connectComp.label || connectComp.connectedPairId}" is currently set to Viewer only (workers disabled).`
        : 'Worker placement requires a grant on both the lead and target computers. Allowed: ' + (check.workspace?.allowedWorkerComputers || []).join(', ');
      return { ok: false, status: 400, error: 'worker_computer_not_allowed', message: msg };
    }

    const folder = check.folder;
    const mode = body.mode === 'READ' ? 'READ' : (body.mode === 'ACT' ? 'ACT' : (lead.mode === 'READ' ? 'READ' : 'ACT'));
    const computerName = connectComp.label || displayComputerId;
    const title = String(body.title || body.name || `Connect Worker (${computerName})`).trim().slice(0, 120);
    const objective = String(body.objective || body.prompt || title).trim();
    const explicitProvider = String(body.provider || '').trim().toLowerCase();
    const rawProv = explicitProvider && explicitProvider !== 'auto' ? explicitProvider : String(lead.provider || 'claude').trim().toLowerCase();
    let providerComputer = connectComp;
    if (rawProv === 'antigravity' && connectComp.connectedPairId) {
      const { body: inventory } = await probeConnectedComputerResources(connectConfig, {
        pairId: connectComp.connectedPairId,
        fetchImpl: options.fetchImpl || fetch,
      });
      const matched = (inventory?.devices || []).find(device => device.id === connectComp.connectedPairId
        && device.workAllowed && (!connectComp.folder || device.folder === connectComp.folder));
      if (matched) {
        providerComputer = matched;
        fleetHubBridge.recordPeerCapabilities([matched]);
        connectReverseMcpByPair.set(connectComp.connectedPairId, { at: Date.now(), caps: matched.reverseMcpCapabilities || null });
      } else {
        providerComputer = matched;
      }
    }
    const connectProviders = connectWorkerProviders(providerComputer);
    if (explicitProvider && explicitProvider !== 'auto' && !connectProviders.has(explicitProvider)) {
      return { ok: false, status: 400, error: 'unsupported_worker_provider', message: 'This provider is unavailable for Connect workers.' };
    }

    const launchScope = { computerId: displayComputerId, workspaceId: lead.workspaceId };
    const isPreview = state.execMode !== 'live-cli';
    const maxCpu = resolveLaunchLimits(state, launchScope).maxCpuPercent;
    const allowUnmeasured = maxCpu === DEFAULT_MAX_CPU_PERCENT;
    if (!isPreview || maxCpu < DEFAULT_MAX_CPU_PERCENT) {
      if (!measure(displayComputerId) || maxCpu < DEFAULT_MAX_CPU_PERCENT) {
        await readAllComputerResources();
      }
      const admission = isPreview
        ? resources.checkCpu(launchScope)
        : resources.check(launchScope, { allowUnmeasured });
      if (!admission.ok) {
        return { ok: false, status: 429, error: admission.code, message: admission.message };
      }
    }

    const provider = connectProviders.has(rawProv) ? rawProv : 'claude';
    const defaultModels = { claude: 'claude-sonnet-5-5', codex: 'gpt-6.2-sol', grok: 'grok-4.7', antigravity: 'gemini-4-neon' };
    const requestedEffort = (typeof body.effort === 'string' && ['low', 'medium', 'high', 'xhigh'].includes(body.effort.trim().toLowerCase()))
      ? body.effort.trim().toLowerCase()
      : 'low';
    const launch = connectLaunchModel(provider, (typeof body.model === 'string' && body.model.trim() && connectProviders.has(rawProv))
      ? body.model.trim()
      : defaultModels[provider], requestedEffort);
    const model = launch.model || undefined;
    const effort = launch.effort || undefined;
    const wid = `w_${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    const preflight = preflightContract({
      title,
      objective,
      mode,
      touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles : [],
      checks: Array.isArray(body.checks) ? body.checks : ['preflight-0-open', mode === 'READ' ? 'read-only-guard' : 'scope-verified'],
      autoFillChecks: true,
    });

    const w = {
      id: wid,
      parentLeadId: lead.id,
      ...(delegation ? {
        parentReplyId: delegation.parentReplyId,
        parentRoute: leadTurnRoute(lead),
        dispatchSource: 'lead',
      } : {}),
      ...(body.reachRouted === true ? { reachRouted: true, reachRound: Number(body.reachRound) || 0 } : {}),
      name: isPreview ? `preview-connect-${wid.slice(-3)}` : `connect-${wid.slice(-3)}`,
      role: isPreview ? `Preview Connect Worker (${computerName})` : `Connect Worker (${computerName})`,
      placement: isPreview ? 'preview' : 'connect',
      transport: 'ToolsEnabled Connect',
      provider,
      model,
      modelLabel: resolveModel(provider, model)?.label || model,
      effort,
      computerId: displayComputerId,
      fleetComputerId: connectComp.computerId,
      computerName,
      folder,
      mode,
      objective,
      nodes: 1,
      status: isPreview ? 'completed' : 'running',
      elapsedSec: isPreview ? 0.05 : 0,
      checks: isPreview ? ['preview-only'] : [...preflight.checks],
      kvSavings: isPreview ? 'Preview only (not executed)' : `${computerName} · ${folder}`,
      failClosed: preflight.failClosed,
      preview: isPreview,
      contractId: null,
      ...(body.placementDecision ? {
        placementDecision: {
          computerId: body.placementDecision.computerId || connectComp.computerId,
          code: body.placementDecision.code || null,
          reason: body.placementDecision.reason || null,
        },
      } : {}),
      output: isPreview ? `Preview only — would dispatch Fleet V6 Connect worker to ${computerName} (${folder}).` : null,
      error: null,
      logs: [
        `[preflight] f(x) contract validated: ${preflight.openPoints.length} open · ${preflight.compactBytes} B`,
        ...(body.placementDecision ? [`[placement] Auto-selected ${computerName} (${body.placementDecision.code || 'AUTO'}): ${body.placementDecision.reason || ''}`] : []),
        isPreview
          ? `[preview] Preview mode only — no remote worker ran on ${computerName} (${folder}).`
          : `[connect] Submitting Fleet V6 contract to ${computerName} (${connectComp.platform || 'remote'} · ${folder}) via ${provider}:${model || 'device default'}${effort ? ` (${effort})` : ''}…`,
      ],
      receipt: null,
      ...(body.resumedFromWorkerId ? { resumedFromWorkerId: body.resumedFromWorkerId, continuedFromWorkerId: body.resumedFromWorkerId } : {}),
    };

    const idempotencyKey = `th-worker-${lead.id}-${wid}-${Date.now()}`;
    const directPairIdEarly = connectComp.connectedPairId || (String(displayComputerId || '').startsWith('pair-') ? displayComputerId : null);
    if (!isPreview) {
      w.restartDispatch = {
        workspaceId: lead.workspaceId,
        body: {
          title,
          objective,
          provider,
          model,
          effort,
          mode,
          computerId: displayComputerId,
          folder,
          touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles : [],
          checks: Array.isArray(body.checks) ? body.checks : undefined,
        },
        execMode: state.execMode,
        externalApi: false,
        placement: 'connect',
        pairId: directPairIdEarly || null,
        fleetComputerId: connectComp.computerId || null,
        contractId: null,
        idempotencyKey,
        usedDirect: false,
        attempt: Number(body._restartAttempt || 0) || 0,
        startedAt: nowIso(),
        pending: false,
      };
    }

    const connectSlotKey = `connect:${wid}`;
    let connectBudgetClaimed = false;
    const reachOutsideFleet = body.reach === true && state.fleetMode === 'off';
    const budget = reachOutsideFleet ? { admit: true } : fleetBudget.claim(connectSlotKey, { nativeFallback: true });
    if (!budget.admit) {
      return { ok: false, status: 429, error: 'parallelism_limit', message: `${budget.capacity.summary}.` };
    }
    connectBudgetClaimed = !reachOutsideFleet;
    let connectGrant = null;
    const releaseConnectSlot = () => {
      if (connectBudgetClaimed) {
        connectBudgetClaimed = false;
        fleetBudget.release(connectSlotKey);
      }
      if (!connectGrant?.release) return;
      const fn = connectGrant.release;
      connectGrant = null;
      fn();
    };
    if (!isPreview) {
      connectGrant = resources.admit({
        computerId: displayComputerId,
        workspaceId: lead.workspaceId,
        kind: 'worker',
        allowUnmeasured,
      });
      if (!connectGrant.ok) {
        releaseConnectSlot();
        return { ok: false, status: 429, error: connectGrant.code, message: connectGrant.message };
      }
    }

    if (delegation) {
      if (!fleetHubBridge.enabled && !(body.reach === true && getDirectConnectWorkTransport())) {
        releaseConnectSlot();
        return { ok: false, status: 503, error: 'fleet_disabled', message: 'Fleet V6 Hub is disabled on this TEHarness instance.' };
      }
      const undoAdmission = delegation.onAdmitted();
      lead.workers.unshift(w);
      const undoDispatch = (error) => {
        releaseConnectSlot();
        lead.workers = lead.workers.filter((row) => row !== w);
        undoAdmission();
        saveState();
        return error;
      };
      try {
        await saveBeforeDispatch();
      } catch (err) {
        return undoDispatch({ ok: false, status: 500, error: 'dispatch_not_saved', message: err.message });
      }
      if (!delegation.isCurrent() || w.status !== 'running') {
        return undoDispatch({ ok: false, status: 403, error: 'worker_capability_refused', message: 'The parent lead turn has ended or the worker was stopped.' });
      }
      if (state.actPermission === 'ask') return undoDispatch(approvalRefusal);
      const current = findConnectLeadComputerSync(displayComputerId);
      const placement = connectWorkerComputerAllowed(lead, current, requestedFolder, true);
      if ((state.fleetMode === 'off' && body.reach !== true) || !isConnectWorkComputerEligible(current)
        || current.computerId !== connectComp.computerId || !placement.allowed || placement.folder !== folder
        || !workerPlacementAllowed(lead, displayComputerId, folder)) {
        return undoDispatch({ ok: false, status: 400, error: 'worker_computer_not_allowed', message: 'Connect worker placement changed before dispatch.' });
      }
      trimWorkerHistory(lead);
    } else {
      lead.workers = [w, ...(lead.workers || [])].filter((row, index) => index < 16
        || (row.dispatchSource === 'lead' && (!isTerminalWorkerStatus(workerStatus(lead, row).status) || row.retainFullWorkerResult)));
    }
    saveState();
    const snap = fullSnapshot();
    broadcast('state', snap);

    if (isPreview) {
      releaseConnectSlot();
      return { ok: true, status: 201, worker: w, preflight, state: snap };
    }

    const directTransport = getDirectConnectWorkTransport();
    const directPairId = connectComp.connectedPairId || (String(displayComputerId || '').startsWith('pair-') ? displayComputerId : null);
    const canUseDirectTransport = Boolean(directTransport && directPairId);
    if (!canUseDirectTransport && !fleetHubBridge.enabled) {
      releaseConnectSlot();
      w.status = 'failed';
      w.error = 'Fleet V6 Hub is disabled on this TEHarness instance.';
      w.logs.push('[connect] Failed: Fleet V6 Hub is disabled.');
      saveState();
      broadcast('state', fullSnapshot());
      return { ok: false, status: 503, error: 'fleet_disabled', message: w.error };
    }

    const entry = { workerId: wid, leadId: lead.id, worker: w, contractId: null, startedAt, cancelled: false, pollTimer: null, releaseCli: releaseConnectSlot, cancelDirect: null };
    activeConnectWorkers.set(wid, entry);
    const finish = () => {
      activeConnectWorkers.delete(wid);
      releaseConnectSlot();
      stopConnectRunKnowledge(w);
      delete w.restartDispatch;
      if (delegation) deliverWorkerResultToLead(lead, w);
      saveState();
      broadcast('state', fullSnapshot());
    };
    w.connectStartedAt = new Date(startedAt).toISOString();
    let contract = buildConnectWorkerContract({
      objective,
      computerId: connectComp.computerId,
      provider,
      model,
      effort,
      mode,
      folder,
    });

    (async () => {
      try {
        let activeIdempotencyKey = idempotencyKey;
        const unwrapContract = (data) => {
          if (!data || typeof data !== 'object') return {};
          if (data.contract && typeof data.contract === 'object' && typeof data.contract.contractId === 'string' && typeof data.contract.status === 'string') {
            return data.contract;
          }
          if (typeof data.contractId === 'string' || typeof data.status === 'string') return data;
          return data;
        };
        let usedDirect = false;
        let subOk = false;
        let cObj = {};
        let pendingMcpRun = null;
        let submitMcpRunId = null;
        if (canUseDirectTransport) {
          try {
            const knowledgeOpts = remoteTurnKnowledgeOptions(lead, computerName);
            let effectiveWorkerProvider = provider;
            let effectiveWorkerModel = model;
            const reverseMcpCapabilities = connectReverseMcpCapabilities(connectComp);
            const capable = knowledgeCapableOnConnect(effectiveWorkerProvider, connectComp.platform, { reverseMcpCapabilities });
            if (!capable.ok) {
              // Mirror direct lead turns: when strict Knowledge cannot attach to this provider on this Connect OS
              // (e.g. Windows Gemini/Antigravity), substitute an available Knowledge-capable provider on the peer
              // instead of failing or running blind.
              const peerClis = new Set(Array.isArray(connectComp.clis) ? connectComp.clis.map((c) => String(c || '').toLowerCase()) : []);
              const peerCaps = connectComp.cliCapabilities && typeof connectComp.cliCapabilities === 'object' ? connectComp.cliCapabilities : {};
              const peerHasCand = (cand) => {
                if (cand === 'antigravity') {
                  return peerCaps.gemini === true || peerCaps.antigravity === true
                    || peerClis.has('agy') || peerClis.has('gemini') || peerClis.has('antigravity');
                }
                return peerCaps[cand] === true || peerClis.has(cand);
              };
              const altCandidates = (typeof teloginsStore?.providerPriority === 'function' ? teloginsStore.providerPriority() : ['claude', 'codex', 'grok', 'antigravity'])
                .filter((cand) => cand && cand !== effectiveWorkerProvider && ['claude', 'codex', 'grok', 'antigravity'].includes(cand)
                  && !connectProviderHold(connectComp, cand)
                  && knowledgeCapableOnConnect(cand, connectComp.platform, { reverseMcpCapabilities }).ok
                  && peerHasCand(cand));
              if (knowledgeOpts.knowledgePolicy !== 'notice' && altCandidates.length > 0) {
                effectiveWorkerProvider = altCandidates[0];
                effectiveWorkerModel = undefined;
                w.logs.push(`[connect] ${provider} on ${computerName} cannot attach Knowledge (${capable.reason}); running worker on ${effectiveWorkerProvider} with Knowledge.`);
              } else {
                // The remote runtime cannot carry MCP for this provider: strict refuses visibly; notice runs without it.
                knowledgeOpts.knowledgeUnavailableReason = capable.reason;
                delete knowledgeOpts.workerMcpCatalog;
                delete knowledgeOpts.workerMcpScope;
              }
            }
            const directContract = buildConnectDirectLeadContract({
              objective,
              computerId: connectComp.computerId,
              provider: effectiveWorkerProvider,
              model: effectiveWorkerModel,
              effort,
              mode,
              folder,
            });
            applyContractReach(directContract, reachTextFor(lead, { placement: 'worker', here: displayComputerId, mode }));
            submitMcpRunId = (knowledgeOpts.workerMcpCatalog
              && (typeof directTransport.attachWorkerMcpMux === 'function' || typeof directTransport.ensureWorkerMcpMux === 'function'))
              ? `wrun_${crypto.randomBytes(10).toString('hex')}`
              : null;
            const submitDirect = (key, contractPayload) => directTransport.call(directPairId, 'submit', {
              idempotencyKey: key,
              contract: contractPayload,
            }, {
              detachedWorkerMux: true,
              timeoutMs: 180_000,
              ...(submitMcpRunId ? { mcpRunId: submitMcpRunId } : {}),
              workerMcpMaxLifetimeMs: connectMuxLifetimeMs(turnTimeoutMs(normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec))),
              remoteMcpCapabilities: reverseMcpCapabilities,
              onWorkerMcpRun: (info) => { pendingMcpRun = info; },
              workerMcpOwnerPid: process.pid,
              workerMcpReportDir: connectMuxReportDir(),
              ...knowledgeOpts,
            });
            let candidate = {};
            try {
              const submitted = await submitDirect(activeIdempotencyKey, directContract);
              candidate = unwrapContract(submitted);
              if (!candidate?.contractId && directContract.scope?.access === 'read-only' && isLegacyReadOnlyScopeError(candidate)) {
                activeIdempotencyKey = `${activeIdempotencyKey}-rw`;
                w.logs.push('[connect] Remote peer requires legacy folder scope access; retrying READ worker with read-only rules/prompt.');
                const compatContract = { ...directContract, scope: { ...directContract.scope, access: 'read-write' } };
                candidate = unwrapContract(await submitDirect(activeIdempotencyKey, compatContract));
              }
            } catch (submitErr) {
              if (directContract.scope?.access === 'read-only' && isLegacyReadOnlyScopeError(submitErr)) {
                activeIdempotencyKey = `${activeIdempotencyKey}-rw`;
                w.logs.push('[connect] Remote peer requires legacy folder scope access; retrying READ worker with read-only rules/prompt.');
                const compatContract = { ...directContract, scope: { ...directContract.scope, access: 'read-write' } };
                candidate = unwrapContract(await submitDirect(activeIdempotencyKey, compatContract));
              } else {
                throw submitErr;
              }
            }
            if (candidate?.contractId || !fleetHubBridge.enabled) {
              usedDirect = true;
              subOk = Boolean(candidate?.contractId);
              cObj = candidate;
            }
          } catch (directErr) {
            // Never route around a Knowledge refusal through another path that would run the worker blind.
            if (directErr?.code === KNOWLEDGE_UNAVAILABLE_CODE || !fleetHubBridge.enabled) throw directErr;
          }
        }
        if (!usedDirect) {
          contract = gateFleetHubConnectContract(contract, computerName);
          let sub = await fleetHubBridge.submitContract({ idempotencyKey: activeIdempotencyKey, contract, timeoutSec: 180, allowOpenPoints: true });
          if (entry.cancelled || closing) return;
          cObj = unwrapContract(sub.data);
          if (!sub.ok && !cObj.contractId && contract.scope?.access === 'read-only' && isLegacyReadOnlyScopeError(cObj)) {
            activeIdempotencyKey = `${activeIdempotencyKey}-rw`;
            w.logs.push('[connect] Remote peer requires legacy folder scope access; retrying READ worker with read-only rules/prompt.');
            const compatContract = { ...contract, scope: { ...contract.scope, access: 'read-write' } };
            sub = await fleetHubBridge.submitContract({ idempotencyKey: activeIdempotencyKey, contract: compatContract, timeoutSec: 180, allowOpenPoints: true });
            if (entry.cancelled || closing) return;
            cObj = unwrapContract(sub.data);
          }
          subOk = Boolean(sub.ok);
        }
        if (entry.cancelled || closing) {
          // Minor #1 fix: if an operator Stop landed while submit was in flight, cancel the newly
          // accepted contract remotely and stop its mux so nothing runs orphaned on the computer.
          if (entry.cancelled && !closing) {
            const acceptedId = cObj?.contractId || null;
            if (acceptedId) {
              if (usedDirect && directTransport && directPairId) {
                await directTransport.call(directPairId, 'cancel', { contractId: acceptedId, reason: 'Stopped by operator' }, { timeoutMs: 20_000 }).catch(() => null);
              } else if (fleetHubBridge.enabled) {
                await fleetHubBridge.cancelContract({ contractId: acceptedId, reason: 'Stopped by operator' }).catch(() => null);
              }
            }
            stopConnectRunKnowledge(w, pendingMcpRun?.runId || submitMcpRunId || null, pendingMcpRun?.pid ?? null);
          }
          return;
        }
        const contractId = cObj.contractId || null;
        if (!subOk && !contractId) {
          w.status = 'failed';
          w.error = scrubSecrets(cObj.message || cObj.error || cObj.code || 'Connect worker contract submission failed.');
          w.elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
          w.logs.push(`[connect] Submission failed: ${w.error}`);
          finish();
          return;
        }
        entry.contractId = contractId;
        if (usedDirect) {
          entry.cancelDirect = async (cancelReason) => {
            if (!entry.contractId) return;
            await directTransport.call(directPairId, 'cancel', { contractId: entry.contractId, reason: cancelReason }, { timeoutMs: 20_000 }).catch(() => null);
          };
        }
        w.contractId = contractId;
        if (w.restartDispatch) {
          w.restartDispatch.contractId = contractId;
          w.restartDispatch.idempotencyKey = activeIdempotencyKey;
          w.restartDispatch.usedDirect = usedDirect;
          if (directPairId) w.restartDispatch.pairId = directPairId;
        }
        w.connectRoute = { kind: 'worker', direct: usedDirect, pairId: usedDirect ? directPairId : null, idempotencyKey: activeIdempotencyKey };
        w.connectAcceptedAt = nowIso();
        const effectiveMcpRunId = pendingMcpRun?.runId || submitMcpRunId || null;
        if (usedDirect && effectiveMcpRunId) {
          w.mcpRunId = effectiveMcpRunId;
          w.mcpMuxPid = pendingMcpRun?.pid ?? null;
          if (w.restartDispatch) w.restartDispatch.mcpRunId = effectiveMcpRunId;
        }
        w.logs.push(`[connect] Contract ${contractId || activeIdempotencyKey} accepted (${cObj.status || 'in_progress'}) on ${computerName}.`);
        saveState();
        broadcast('state', fullSnapshot());

        // Honour the owner's turn time limit (0 = Unlimited) exactly as local workers do. The old
        // `state.turnTimeoutSec || 600` read Unlimited as ten minutes and failed every longer Connect worker.
        const workerTurnMs = turnTimeoutMs(normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec));
        const deadlineMs = Number.isFinite(workerTurnMs) ? Date.now() + Math.max(60_000, workerTurnMs) : Infinity;
        // Without a deadline, a computer that stops answering must still end the worker.
        const lostContactMs = Math.max(REMOTE_LEASE_MS + 5000, CONNECT_RUNTIME_RECOVERY_MS,
          resolveLaunchLimits(state, { workspaceId: lead.workspaceId, computerId: displayComputerId }).remoteFallbackSec * 1000);
        let lastAnswerAt = Date.now();
        const endRemoteContract = async (reason) => {
          if (!contractId) return;
          if (typeof entry.cancelDirect === 'function') await entry.cancelDirect(reason).catch(() => null);
          else if (fleetHubBridge.enabled) await fleetHubBridge.cancelContract({ contractId, reason }).catch(() => null);
        };
        let lastRevision = Number.isSafeInteger(cObj.revision) ? cObj.revision : 0;
        const pollOnce = async () => {
          if (entry.cancelled || closing) return;
          w.elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
          let d = null;
          if (usedDirect) {
            try {
              const rawInsp = await directTransport.call(directPairId, 'inspect', {
                ...(contractId ? { contractId } : { idempotencyKey: activeIdempotencyKey }),
                ...(lastRevision > 0 ? { sinceRevision: lastRevision, waitMs: 4000 } : { waitMs: 1500 }),
              }, { timeoutMs: 25_000 });
              d = unwrapContract(rawInsp);
              if (Number.isSafeInteger(d?.revision)) lastRevision = Math.max(lastRevision, d.revision);
            } catch {
              d = null;
            }
          } else {
            const insp = await fleetHubBridge.inspectContract({ contractId: contractId || '', idempotencyKey: activeIdempotencyKey, timeoutSec: 20 }).catch(() => ({ ok: false }));
            d = insp.ok ? unwrapContract(insp.data) : null;
          }
          if (entry.cancelled || closing) return;
          const st = String(d?.status || '').toLowerCase();
          if (st) lastAnswerAt = Date.now();
          if (['completed', 'failed', 'cancelled', 'paused'].includes(st)) {
            const ok = st === 'completed';
            w.status = ok ? (delegation ? 'done' : 'completed') : (st === 'cancelled' ? 'stopped' : 'failed');
            const reportedText = Array.isArray(d?.reportedOutcome?.items)
              ? d.reportedOutcome.items.map((it) => String(it?.text || '').trim()).filter(Boolean).join('\n\n')
              : '';
            const summary = reportedText || d?.checkedOutcome?.summary || d?.outcome?.summary || d?.summary || d?.result?.summary || '';
            const outcomeStatus = d?.checkedOutcome?.status || st;
            w.output = summary ? scrubSecrets(String(summary)).slice(0, 4000) : `Connect worker ${st} on ${computerName} (${outcomeStatus}).`;
            w.error = ok ? null : scrubSecrets(d?.failure?.message || d?.error?.message || d?.checkedOutcome?.reason || `Contract ${st} on ${computerName}.`);
            if (ok && !w.checks.includes('verified')) w.checks.push(outcomeStatus === 'verified' ? 'verified' : 'completed');
            w.logs.push(`[connect] ${ok ? 'Completed' : 'Ended'} (${outcomeStatus}) in ${w.elapsedSec}s on ${computerName}.`);
            finish();
            return;
          }
          if (Date.now() >= deadlineMs) {
            await endRemoteContract('Turn time limit reached');
            if (entry.cancelled || closing) return;
            w.status = 'failed';
            w.error = `Stopped at the turn time limit on ${computerName}.`;
            w.logs.push(`[connect] ${w.error}`);
            finish();
            return;
          }
          if (Date.now() - lastAnswerAt >= lostContactMs) {
            await endRemoteContract('Hub lost contact with the worker');
            if (entry.cancelled || closing) return;
            w.status = 'failed';
            w.error = `${computerName} did not answer for ${Math.round((Date.now() - lastAnswerAt) / 1000)}s; stopped.`;
            w.logs.push(`[connect] ${w.error}`);
            finish();
            return;
          }
          entry.pollTimer = setTimeout(() => { void pollOnce(); }, usedDirect ? 250 : 2500);
          entry.pollTimer.unref?.();
        };
        entry.pollTimer = setTimeout(() => { void pollOnce(); }, usedDirect ? 250 : 1800);
        entry.pollTimer.unref?.();
      } catch (err) {
        if (entry.cancelled || closing) return;
        w.status = 'failed';
        w.error = scrubSecrets(err?.message || 'Connect worker dispatch failed.');
        w.elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
        w.logs.push(`[connect] Error: ${w.error}`);
        finish();
      }
    })();

    return { ok: true, status: 201, worker: w, preflight, state: snap };
  }

  function clearLeadRun(leadId, runRecord) {
    const cur = activeRuns.get(leadId);
    if (!cur || (runRecord && cur !== runRecord)) return;
    cur.workerRunToken = null;
    cur.deadline?.close();
    cur.cancelRetryWait?.();
    for (const t of cur.timers) clearTimeout(t);
    cur.timers.clear();
    activeRuns.delete(leadId);
    cur.releaseCli?.();
  }

  function attachLeadHeartbeat(run) {
    const sampleProcess = options.readProcessTreeActivity || nativeProcessActivity;
    let previous = null;
    run.refreshHeartbeat = async () => {
      if (run.cancelled || run.recovering) return false;
      const driver = run.driver;
      const pid = driver?.getPid?.();
      if (!sampleProcess || !Number.isSafeInteger(pid) || pid <= 0) return true;
      let sample;
      try { sample = await sampleProcess(pid); } catch { sample = null; }
      if (run.cancelled || run.recovering || run.driver !== driver || driver.getPid() !== pid) return false;
      if (!Number.isFinite(sample?.cpuTicks) || sample.cpuTicks < 0 || !sample.identity) {
        previous = null;
        return false;
      }
      if (previous?.driver !== driver || previous.pid !== pid || previous.identity !== sample.identity
        || sample.cpuTicks !== previous.cpuTicks || sample.hasLiveChildren) {
        run.lastActivityAt = Date.now();
      }
      previous = { ...sample, driver, pid };
      return true;
    };
    const timer = setInterval(run.refreshHeartbeat, 15_000);
    timer.unref();
    run.timers.add(timer);
  }

  function closeLeadDriver(run) {
    if (run.driverClosing) return run.driverClosing;
    const { driver, captureUsage } = run;
    run.providerWait = null;
    if (!driver) return Promise.resolve(null);
    captureUsage?.();
    const close = driver.close({ waitForExit: true }).catch(() => ({ ok: false })).finally(() => {
      activeDrivers.delete(driver);
      pendingLeadCloses.delete(close);
      run.driver = null;
      run.driverClosing = null;
      run.captureUsage = null;
      if (captureUsage?.()) {
        saveState();
        if (!closing) broadcast('state');
      }
    });
    run.driverClosing = close;
    pendingLeadCloses.add(close);
    return close;
  }

  const loopTimers = new Map();
  const schedulerTimers = new Map();

  function clearLeadLoopTimer(leadId) {
    const existing = loopTimers.get(leadId);
    if (existing) {
      clearTimeout(existing);
      loopTimers.delete(leadId);
    }
  }

  function clearAllLoopTimers() {
    for (const timer of loopTimers.values()) clearTimeout(timer);
    loopTimers.clear();
  }

  function clearLeadSchedulerTimer(leadId) {
    const existing = schedulerTimers.get(leadId);
    if (existing) {
      clearTimeout(existing);
      schedulerTimers.delete(leadId);
    }
  }

  function clearAllSchedulerTimers() {
    for (const timer of schedulerTimers.values()) clearTimeout(timer);
    schedulerTimers.clear();
  }

  function stripLeadQueuedKind(lead, predicate) {
    const queue = lead.queue || [];
    const remaining = queue.filter((item) => !predicate(item));
    if (remaining.length === queue.length) return false;
    lead.queue = remaining;
    return true;
  }

  // Fleet Twin mode (server/lib/fleet-twin.mjs): a hidden twin lead works alongside each lead and checks its answers.
  // A twin is a lead record with twinOf = its lead's id, kept right after its lead in state.leads and never sent to
  // clients in the lead list. Its turns carry opts.twinRun; settleTwinTurn moves the lead's twinCycle on.
  function twinOfLead(lead) {
    if (!lead?.twinLeadId) return null;
    return state.leads.find((row) => row.id === lead.twinLeadId && row.twinOf === lead.id) || null;
  }

  function twinModeApplies(lead) {
    return state.fleetMode === 'twin' && Boolean(lead) && !lead.twinOf && lead.provider !== 'teci';
  }

  function ensureTwinLead(lead) {
    const same = {
      computerId: lead.computerId || LOCAL_COMPUTER_ID,
      computerName: lead.computerName,
      accountId: lead.accountId || null,
      accountLabel: lead.accountLabel,
      accountInfo: lead.accountInfo,
      provider: lead.provider,
      customProviderId: lead.customProviderId || null,
      customProviderLabel: lead.customProviderLabel || null,
      workspaceId: lead.workspaceId,
      model: lead.model,
      modelLabel: lead.modelLabel,
      modelShort: lead.modelShort,
      modelEfforts: [...(lead.modelEfforts || [])],
      workspace: lead.workspace,
      branch: lead.branch,
      effort: lead.effort,
      speedTier: lead.speedTier,
      agents: lead.agents,
      isGitRepo: Boolean(lead.isGitRepo),
    };
    let twin = twinOfLead(lead);
    if (twin) {
      if (leadIsBusy(twin)) return twin;
      // A different vendor, account, computer or folder starts the twin's session afresh.
      if (twin.provider !== same.provider || (twin.accountId || null) !== same.accountId
          || (twin.computerId || LOCAL_COMPUTER_ID) !== same.computerId || twin.workspace !== same.workspace
          || (twin.customProviderId || null) !== same.customProviderId) {
        delete twin.cliSession;
        twin.cliSessionId = null;
        twin.providerSessionId = null;
        twin.threadId = null;
      }
      Object.assign(twin, same, { name: twinLeadName(lead.name), mode: 'READ' });
      return twin;
    }
    twin = {
      id: `lead-${crypto.randomBytes(3).toString('hex')}`,
      name: twinLeadName(lead.name),
      twinOf: lead.id,
      ...same,
      cliSessionId: null,
      providerSessionId: null,
      threadId: null,
      pendingHandoffContext: null,
      status: 'ready',
      mode: 'READ',
      parallelism: lead.parallelism,
      unread: 0,
      offloadPct: 0,
      tokensSavedK: 0,
      tokensUsed: 0,
      totalTurns: 0,
      offloadedTurns: 0,
      prStatus: null,
      messages: [],
      asks: [],
      workers: [],
      diffs: [],
    };
    ensureLeadFields(twin);
    state.leads.splice(state.leads.indexOf(lead) + 1, 0, twin);
    lead.twinLeadId = twin.id;
    store.appendEvent({ type: 'lead_twin_spawned', leadId: twin.id, twinOf: lead.id, provider: twin.provider,
      model: twin.model, computerId: twin.computerId });
    return twin;
  }

  // Before the lead's request turn is submitted: the cycle exists before that turn can finish.
  function prepareTwinCycle(lead, userText, cycleId) {
    const previous = lead.twinCycle;
    const twin = ensureTwinLead(lead);
    // A newer request replaces an unfinished cycle; the twin's queued turns for it are dropped.
    stripLeadQueuedKind(twin, (item) => Boolean(item.opts?.twinRun));
    twin.twinRequest = { cycleId, text: String(userText || '').slice(0, 12000) };
    lead.twinCycle = { id: cycleId, twinLeadId: twin.id, status: 'working', round: 0, startedAt: nowIso() };
    return () => { lead.twinCycle = previous; };
  }

  // After the lead's request turn is accepted: the twin starts working on the same request.
  function startTwinWork(lead, userText, cycleId) {
    const cycle = lead.twinCycle;
    if (cycle?.id !== cycleId || cycle.status === 'done') return;
    const twin = twinOfLead(lead);
    let outcomes = null;
    if (twin && leadIsAvailable(twin) && leadPlacementAllowed(twin)) {
      outcomes = submitLeadMessages([twin], userText, {
        mode: 'READ',
        promptOverride: twinWorkPrompt({ userText, leadName: lead.name }),
        messageKind: 'twin-work',
        twinRun: { cycleId, leadId: lead.id, kind: 'work', round: 0 },
      });
    }
    if (!outcomes || outcomes[0]?.saveFailed) {
      lead.twinCycle = { ...lead.twinCycle, status: 'done', outcome: 'unavailable', updatedAt: nowIso() };
      appendTwinNote(lead, 'Twin could not start on this request.', lead.twinCycle);
      return;
    }
    store.appendEvent({ type: 'lead_twin_cycle_started', leadId: lead.id, twinLeadId: twin.id, cycleId });
  }

  function appendTwinNote(lead, text, cycle) {
    const twin = twinOfLead(lead) || lead;
    const prov = getLeadProviderMeta(twin);
    appendLeadControlNotice(lead, 'twin-note', text, {
      provider: twin.provider,
      providerLabel: TWIN_LABEL,
      routeBadge: `${prov.name} · ${twin.modelShort || twin.model || ''} · check ${cycle?.round || 1}`,
      twin: { cycleId: cycle?.id || null, round: cycle?.round || 0, verdict: cycle?.verdict || null,
        outcome: cycle?.outcome || null },
    });
    if (lead.id !== state.activeLeadId && !(state.sideLeadIds || []).includes(lead.id)) lead.unread = (lead.unread || 0) + 1;
  }

  // Called from settleLeadGoalAndLoop for every finished turn; returns the next step to run after the finish.
  function settleTwinTurn(lead, turn, assistantMsg, { ok, parked, reason } = {}) {
    const run = turn?.opts?.twinRun;
    if (!run || parked) return null;
    const owner = run.kind === 'work' || run.kind === 'check'
      ? state.leads.find((row) => row.id === run.leadId && row.twinLeadId === lead.id) || null
      : lead;
    if (!owner) return null;
    const step = twinStep(owner.twinCycle, run, {
      ok: Boolean(ok) && !assistantMsg?.signInBlocker,
      text: assistantMsg?.text || '',
      reason: reason || '',
    }, TWIN_MAX_ROUNDS);
    if (step.stale) return null;
    const cycleId = step.cycle.id;
    owner.twinCycle = { ...step.cycle, updatedAt: nowIso() };
    if (step.cycle.status === 'done') {
      owner.twinCycle.finishedAt = owner.twinCycle.updatedAt;
      store.appendEvent({ type: 'lead_twin_cycle_finished', leadId: owner.id, cycleId,
        outcome: step.cycle.outcome || null, checks: step.cycle.round || 0 });
    }
    if (step.note && step.dispatch !== 'fix') appendTwinNote(owner, step.note, owner.twinCycle);
    if (step.dispatch === 'check') {
      const answer = assistantMsg?.text || '';
      return () => dispatchTwinCheck(owner, cycleId, answer);
    }
    if (step.dispatch === 'fix') {
      const { note, issues } = step;
      return () => dispatchTwinFix(owner, cycleId, note, issues);
    }
    return null;
  }

  function dispatchTwinCheck(lead, cycleId, answer) {
    const cycle = lead.twinCycle;
    if (closing || !state.leads.includes(lead) || cycle?.id !== cycleId || cycle.status !== 'checking') return;
    const twin = twinOfLead(lead);
    let outcomes = null;
    if (twin && leadIsAvailable(twin) && leadPlacementAllowed(twin)) {
      const userText = twin.twinRequest?.cycleId === cycleId ? twin.twinRequest.text : '';
      outcomes = submitLeadMessages([twin], `Check ${cycle.round} of the lead's answer`, {
        mode: 'READ',
        promptOverride: twinCheckPrompt({ userText, leadName: lead.name, answer, round: cycle.round }),
        messageKind: 'twin-check',
        twinRun: { cycleId, leadId: lead.id, kind: 'check', round: cycle.round },
      });
    }
    if (!outcomes || outcomes[0]?.saveFailed) {
      lead.twinCycle = { ...cycle, status: 'done', outcome: 'unavailable', updatedAt: nowIso() };
      appendTwinNote(lead, 'Twin could not start its check.', lead.twinCycle);
      saveState();
      broadcast('state');
    }
  }

  function dispatchTwinFix(lead, cycleId, note, issues) {
    const cycle = lead.twinCycle;
    if (closing || !state.leads.includes(lead) || cycle?.id !== cycleId || cycle.status !== 'fixing') return;
    let outcomes = null;
    if (leadIsAvailable(lead) && leadPlacementAllowed(lead)) {
      // The twin's points are the fix turn's own message in the lead's chat, shown under the Twin label.
      outcomes = submitLeadMessages([lead], note, {
        promptOverride: twinFixPrompt({ issues, round: cycle.round }),
        messageRole: 'system',
        messageKind: 'twin-fix',
        messageLabel: TWIN_LABEL,
        twinRun: { cycleId, leadId: lead.id, kind: 'fix', round: cycle.round },
      });
    }
    if (!outcomes || outcomes[0]?.saveFailed) {
      lead.twinCycle = { ...cycle, status: 'done', outcome: 'issues', updatedAt: nowIso() };
      appendTwinNote(lead, note, lead.twinCycle);
      saveState();
      broadcast('state');
    }
  }

  // The operator stopped or deleted the lead: its cycle ends and the twin stops working on it.
  function stopTwinCycle(lead) {
    const cycle = lead?.twinCycle;
    if (!cycle || lead.twinOf || cycle.status === 'done') return;
    lead.twinCycle = { ...cycle, status: 'done', outcome: 'stopped', updatedAt: nowIso() };
    const twin = twinOfLead(lead);
    if (!twin) return;
    stripLeadQueuedKind(twin, (item) => Boolean(item.opts?.twinRun));
    if (leadIsBusy(twin)) {
      interruptLead(twin, 'Stopped with its lead', { silent: true, cause: 'twin_lead' }).catch(() => {});
    }
  }

  function appendLeadControlNotice(lead, kind, text, extra = {}) {
    const msg = {
      id: `m_${crypto.randomBytes(4).toString('hex')}`,
      role: 'system',
      kind,
      at: nowIso(),
      text,
      ...extra,
    };
    lead.messages.push(msg);
    return msg;
  }

  function armLeadLoopTimer(lead, { minDelayMs = 0 } = {}) {
    if (!lead) return;
    clearLeadLoopTimer(lead.id);
    const loop = lead.loop;
    if (!loop || loop.status !== 'active' || closing || !runtimeReady) return;
    if (loop.maxTurns && (loop.turnsCompleted || 0) >= loop.maxTurns) {
      loop.status = 'completed';
      loop.completedAt = nowIso();
      loop.updatedAt = loop.completedAt;
      saveState();
      broadcast('state');
      return;
    }
    let nextMs = Date.parse(loop.nextFireAt);
    if (!Number.isFinite(nextMs)) {
      loop.nextFireAt = computeNextLoopFireAt(loop, Date.now());
      nextMs = Date.parse(loop.nextFireAt);
    }
    if (!Number.isFinite(nextMs)) return;
    const rawDelay = Math.max(minDelayMs, nextMs - Date.now());
    const MAX_TIMEOUT = 2_147_483_647;
    const delayMs = Math.min(rawDelay, MAX_TIMEOUT);
    const timer = setTimeout(() => {
      loopTimers.delete(lead.id);
      if (closing) return;
      if (rawDelay > MAX_TIMEOUT) {
        armLeadLoopTimer(lead);
        return;
      }
      onLeadLoopTimerFire(lead.id);
    }, delayMs);
    timer.unref();
    loopTimers.set(lead.id, timer);
  }

  function dispatchLeadLoopTurn(lead, { immediate = false, mode, model, effort, request } = {}) {
    const loop = lead?.loop;
    if (!loop || loop.status !== 'active' || closing) return null;
    if (!leadIsAvailable(lead) || !leadPlacementAllowed(lead)) return null;
    if (loop.maxTurns && (loop.turnsCompleted || 0) >= loop.maxTurns) {
      loop.status = 'completed';
      loop.completedAt = nowIso();
      loop.updatedAt = loop.completedAt;
      clearLeadLoopTimer(lead.id);
      saveState();
      broadcast('state');
      return null;
    }
    const turnNumber = (loop.turnsCompleted || 0) + 1;
    const now = nowIso();
    loop.deferredFire = false;
    loop.lastFiredAt = now;
    loop.updatedAt = now;
    loop.nextFireAt = computeNextLoopFireAt(loop, Date.now());
    const capLabel = loop.maxTurns ? `${turnNumber}/${loop.maxTurns}` : `${turnNumber}`;
    const schedLabel = loop.cronExpr ? `cron ${loop.cronExpr}` : `every ${loop.intervalLabel || formatIntervalMs(loop.intervalMs)}`;
    const displayText = immediate
      ? `/loop ${schedLabel}${loop.maxTurns ? ` · ${loop.maxTurns}t` : ''}: ${loop.prompt}`
      : `↻ Loop (turn ${capLabel} · ${schedLabel}): ${loop.prompt}`;
    const promptOverride = buildLoopTurnPrompt(loop, turnNumber);
    const outcomes = submitLeadMessages([lead], displayText, {
      mode,
      model,
      effort,
      promptOverride,
      messageRole: immediate ? 'user' : 'system',
      messageKind: immediate ? 'loop-start' : 'loop-tick',
      loopRun: {
        loopId: loop.id,
        turnNumber,
        immediate,
      },
    }, { request });
    if (outcomes && outcomes[0] && !outcomes[0].saveFailed) {
      if (!loop.maxTurns || turnNumber < loop.maxTurns) {
        armLeadLoopTimer(lead);
      }
      return outcomes[0];
    }
    return null;
  }

  function onLeadLoopTimerFire(leadId) {
    if (closing || !runtimeReady) return;
    const lead = state.leads.find((row) => row.id === leadId);
    if (!lead || !lead.loop || lead.loop.status !== 'active') return;
    if (!leadIsAvailable(lead) || !leadPlacementAllowed(lead)) return;
    const alreadyQueued = (lead.queue || []).some((item) => item.opts?.loopRun?.loopId === lead.loop.id);
    if (leadIsBusy(lead) || alreadyQueued) {
      lead.loop.deferredFire = true;
      lead.loop.nextFireAt = computeNextLoopFireAt(lead.loop, Date.now());
      lead.loop.updatedAt = nowIso();
      saveState();
      broadcast('state');
      armLeadLoopTimer(lead);
      return;
    }
    dispatchLeadLoopTurn(lead, { immediate: false });
  }

  function scheduleNextGoalTurn(leadId, goalId) {
    if (closing || !runtimeReady) return;
    const lead = state.leads.find((row) => row.id === leadId);
    if (!lead || !lead.goal || lead.goal.id !== goalId || lead.goal.status !== 'active') return;
    if (!leadIsAvailable(lead) || !leadPlacementAllowed(lead)) return;
    if (leadIsBusy(lead)) return;
    if ((lead.queue || []).some((item) => item.opts?.goalTurn?.goalId === goalId)) return;
    const goal = lead.goal;
    if (goal.maxTurns && (goal.turnsCompleted || 0) >= goal.maxTurns) {
      goal.status = 'limit_reached';
      goal.completedAt = nowIso();
      goal.updatedAt = goal.completedAt;
      goal.lastCheckNote = `Reached turn limit (${goal.turnsCompleted}/${goal.maxTurns}). Run /goal resume to continue.`;
      saveState();
      broadcast('state');
      return;
    }
    const nextTurnNumber = (goal.turnsCompleted || 0) + 1;
    const capLabel = goal.maxTurns ? `${nextTurnNumber}/${goal.maxTurns}` : `${nextTurnNumber}`;
    const isCodexContinuation = goal.mode === 'provider' && goal.transport === 'codex-rpc' && lead.provider === 'codex' && state.execMode === 'live-cli';
    const promptOverride = isCodexContinuation
      ? buildCodexGoalContinuationPrompt(goal, nextTurnNumber)
      : buildHarnessGoalPrompt(goal, nextTurnNumber, { isContinuation: true });
    const displayText = `◎ Goal continuation (turn ${capLabel}): ${goal.objective}`;
    submitLeadMessages([lead], displayText, {
      promptOverride,
      messageRole: 'system',
      messageKind: 'goal-continuation',
      goalTurn: {
        goalId: goal.id,
        mode: isCodexContinuation ? 'provider' : 'harness',
        providerStyle: isCodexContinuation ? 'codex' : null,
        transport: isCodexContinuation ? 'codex-rpc' : 'harness',
        objective: goal.objective,
        turnNumber: nextTurnNumber,
        codexAction: isCodexContinuation ? 'continue' : null,
        nativeSlash: false,
      },
    });
  }

  function settleLeadGoalAndLoop(lead, turn, assistantMsg, { ok, parked = null, refused = false, reason = null, providerGoalStatus = null } = {}) {
    let scheduleGoalId = null;
    let triggerDeferredLoopId = null;
    let rearmLoop = false;
    let triggerSchedulerDemandId = null;
    let triggerDeferredSchedulerId = null;
    let rearmScheduler = false;

    const goalTurn = turn?.opts?.goalTurn;
    if (goalTurn && lead.goal && lead.goal.id === goalTurn.goalId) {
      const goal = lead.goal;
      if (!parked) {
        const now = nowIso();
        goal.updatedAt = now;
        if (assistantMsg.signInBlocker) {
          goal.status = 'blocked';
          goal.lastCheckNote = assistantMsg.text;
          assistantMsg.goalOutcome = 'blocked';
          store.appendEvent({ type: 'lead_goal_blocked', leadId: lead.id, goalId: goal.id, reason: 'website_sign_in' });
        } else if (ok) {
          goal.turnsCompleted = Math.max(goal.turnsCompleted || 0, Number(goalTurn.turnNumber) || 1);
          const parsed = parseGoalOutcome(assistantMsg.text || '');
          if (parsed.cleanedText !== assistantMsg.text) assistantMsg.text = parsed.cleanedText;

          if (goalTurn.mode === 'harness') {
            if (parsed.outcome === 'achieved') {
              goal.status = 'achieved';
              goal.completedAt = now;
              goal.lastCheckNote = 'Goal marked achieved by agent.';
              assistantMsg.goalOutcome = 'achieved';
              store.appendEvent({ type: 'lead_goal_achieved', leadId: lead.id, goalId: goal.id, turns: goal.turnsCompleted });
            } else if (parsed.outcome === 'cancelled') {
              goal.status = 'cancelled';
              goal.completedAt = now;
              goal.lastCheckNote = 'Goal cancelled.';
              assistantMsg.goalOutcome = 'cancelled';
              store.appendEvent({ type: 'lead_goal_cancelled', leadId: lead.id, goalId: goal.id, turns: goal.turnsCompleted });
            } else if (parsed.outcome === 'blocked') {
              goal.status = 'blocked';
              goal.lastCheckNote = parsed.reason || 'Blocked pending operator input.';
              assistantMsg.goalOutcome = 'blocked';
              store.appendEvent({ type: 'lead_goal_blocked', leadId: lead.id, goalId: goal.id, reason: goal.lastCheckNote });
            } else if (goal.maxTurns && goal.turnsCompleted >= goal.maxTurns) {
              goal.status = 'limit_reached';
              goal.completedAt = now;
              goal.lastCheckNote = `Reached turn limit (${goal.turnsCompleted}/${goal.maxTurns}). Run /goal resume to continue.`;
              assistantMsg.goalOutcome = 'limit_reached';
              store.appendEvent({ type: 'lead_goal_limit_reached', leadId: lead.id, goalId: goal.id, turns: goal.turnsCompleted, maxTurns: goal.maxTurns });
            } else if (goal.status === 'active') {
              scheduleGoalId = goal.id;
            }
          } else {
            // Provider-native /goal execution
            const normProvider = providerGoalStatus ? normalizeProviderGoalStatus(goalTurn.providerStyle, providerGoalStatus) : null;
            if (parsed.outcome === 'cancelled' || normProvider === 'cancelled') {
              goal.status = 'cancelled';
              goal.completedAt = now;
              goal.lastCheckNote = 'Goal cancelled.';
              assistantMsg.goalOutcome = 'cancelled';
              store.appendEvent({ type: 'lead_goal_cancelled', leadId: lead.id, goalId: goal.id, mode: 'provider', providerStyle: goal.providerStyle });
            } else if (parsed.outcome === 'blocked' || normProvider === 'blocked') {
              goal.status = 'blocked';
              goal.lastCheckNote = parsed.reason || 'Provider marked goal blocked.';
              assistantMsg.goalOutcome = 'blocked';
              store.appendEvent({ type: 'lead_goal_blocked', leadId: lead.id, goalId: goal.id, mode: 'provider', providerStyle: goal.providerStyle });
            } else if (normProvider === 'limit_reached') {
              goal.status = 'limit_reached';
              goal.completedAt = now;
              goal.lastCheckNote = 'Provider goal reached its budget limit.';
              assistantMsg.goalOutcome = 'limit_reached';
              store.appendEvent({ type: 'lead_goal_limit_reached', leadId: lead.id, goalId: goal.id, mode: 'provider', providerStyle: goal.providerStyle });
            } else if (normProvider === 'paused' || (goalTurn.providerStyle === 'claude' && /\bGoal paused\b/i.test(assistantMsg.text || ''))) {
              goal.status = 'paused';
              goal.lastCheckNote = 'Goal paused by provider. Run /goal resume to continue.';
              assistantMsg.goalOutcome = 'paused';
              store.appendEvent({ type: 'lead_goal_paused', leadId: lead.id, goalId: goal.id, mode: 'provider', providerStyle: goal.providerStyle });
            } else if (goalTurn.transport === 'codex-rpc' && normProvider === 'active' && goal.status === 'active') {
              if (goal.turnsCompleted < MAX_CODEX_NATIVE_CONTINUATIONS) {
                scheduleGoalId = goal.id;
              } else {
                goal.status = 'limit_reached';
                goal.completedAt = now;
                goal.lastCheckNote = `Reached safety continuation cap (${MAX_CODEX_NATIVE_CONTINUATIONS} turns). Run /goal resume to continue.`;
              }
            } else {
              goal.status = 'achieved';
              goal.completedAt = now;
              goal.lastCheckNote = `Completed via native ${goal.providerStyle || lead.provider} /goal.`;
              assistantMsg.goalOutcome = 'achieved';
              store.appendEvent({ type: 'lead_goal_achieved', leadId: lead.id, goalId: goal.id, mode: 'provider', providerStyle: goal.providerStyle });
            }
          }
        } else if (goal.status === 'active') {
          goal.status = 'paused';
          goal.lastCheckNote = refused
            ? 'Paused after provider refusal.'
            : reason === 'time_limit'
              ? 'Paused at turn time limit. Run /goal resume to continue.'
              : 'Paused after turn error. Run /goal resume to retry.';
          store.appendEvent({ type: 'lead_goal_paused', leadId: lead.id, goalId: goal.id, reason: reason || 'turn_failed' });
        }
      }
    }

    const loopRun = turn?.opts?.loopRun;
    if (loopRun && lead.loop && lead.loop.id === loopRun.loopId) {
      const loop = lead.loop;
      if (parked) {
        clearLeadLoopTimer(lead.id);
      } else {
        const now = nowIso();
        loop.updatedAt = now;
        if (assistantMsg.signInBlocker) {
          loop.status = 'paused';
          loop.lastNote = assistantMsg.text;
          clearLeadLoopTimer(lead.id);
          store.appendEvent({ type: 'lead_loop_paused', leadId: lead.id, loopId: loop.id, reason: 'website_sign_in' });
        } else if (ok) {
          loop.turnsCompleted = (loop.turnsCompleted || 0) + 1;
          loop.consecutiveErrors = 0;
          loop.lastRunAt = now;
          const parsed = parseLoopOutcome(assistantMsg.text || '');
          if (parsed.cleanedText !== assistantMsg.text) assistantMsg.text = parsed.cleanedText;
          if (parsed.stop) {
            loop.status = 'completed';
            loop.completedAt = now;
            loop.lastNote = 'Loop stopped early by agent.';
            clearLeadLoopTimer(lead.id);
            store.appendEvent({ type: 'lead_loop_completed', leadId: lead.id, loopId: loop.id, turns: loop.turnsCompleted, reason: 'agent_stop' });
          } else if (loop.maxTurns && loop.turnsCompleted >= loop.maxTurns) {
            loop.status = 'completed';
            loop.completedAt = now;
            loop.lastNote = `Completed ${loop.turnsCompleted}/${loop.maxTurns} scheduled turns.`;
            clearLeadLoopTimer(lead.id);
            store.appendEvent({ type: 'lead_loop_completed', leadId: lead.id, loopId: loop.id, turns: loop.turnsCompleted, maxTurns: loop.maxTurns });
          } else if (loop.status === 'active') {
            if (loop.deferredFire) {
              loop.deferredFire = false;
              triggerDeferredLoopId = loop.id;
            } else {
              if (!loop.nextFireAt || Date.parse(loop.nextFireAt) <= Date.now()) {
                loop.nextFireAt = computeNextLoopFireAt(loop, Date.now());
              }
              rearmLoop = true;
            }
          }
        } else {
          loop.consecutiveErrors = (loop.consecutiveErrors || 0) + 1;
          if (refused || loop.consecutiveErrors >= 3) {
            loop.status = 'paused';
            loop.lastNote = refused
              ? 'Paused after provider refusal.'
              : `Paused after ${loop.consecutiveErrors} consecutive turn errors. Run /loop resume to retry.`;
            clearLeadLoopTimer(lead.id);
            store.appendEvent({ type: 'lead_loop_paused', leadId: lead.id, loopId: loop.id, reason: refused ? 'safety_refusal' : 'consecutive_errors' });
          } else if (loop.status === 'active') {
            loop.nextFireAt = computeNextLoopFireAt(loop, Date.now());
            rearmLoop = true;
          }
        }
      }
    }

    const schedulerRun = turn?.opts?.schedulerRun;
    const activeSched = lead.scheduler && lead.scheduler.status === 'active' ? lead.scheduler : null;
    if (schedulerRun && lead.scheduler && lead.scheduler.id === schedulerRun.schedulerId) {
      const sched = lead.scheduler;
      if (parked) {
        clearLeadSchedulerTimer(lead.id);
      } else {
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        sched.updatedAt = now;
        const deadlineMs = sched.deadlineAt ? Date.parse(sched.deadlineAt) : null;
        const isDemandTurn = schedulerRun.kind === 'demand';

        if (assistantMsg.signInBlocker) {
          sched.status = 'blocked';
          sched.nextWakeAt = null;
          sched.lastNote = assistantMsg.text;
          assistantMsg.schedulerOutcome = 'blocked';
          clearLeadSchedulerTimer(lead.id);
          store.appendEvent({ type: 'lead_scheduler_blocked', leadId: lead.id, schedulerId: sched.id, reason: 'website_sign_in' });
        } else if (ok) {
          if (!isDemandTurn) {
            sched.turnsCompleted = Math.max(sched.turnsCompleted || 0, Number(schedulerRun.turnNumber) || ((sched.turnsCompleted || 0) + 1));
          }
          sched.consecutiveErrors = 0;
          sched.lastRunAt = now;
          const parsed = parseSchedulerOutcome(assistantMsg.text || '', nowMs, { minWakeMs: minSchedulerWakeMs });
          if (parsed.cleanedText !== assistantMsg.text) assistantMsg.text = parsed.cleanedText;

          if (parsed.outcome === 'done') {
            sched.status = 'completed';
            sched.completedAt = now;
            sched.nextWakeAt = null;
            sched.wakeReason = null;
            sched.missingScheduleStreak = 0;
            sched.lastNote = 'Task marked complete by agent.';
            assistantMsg.schedulerOutcome = 'completed';
            clearLeadSchedulerTimer(lead.id);
            store.appendEvent({ type: 'lead_scheduler_completed', leadId: lead.id, schedulerId: sched.id, turns: sched.turnsCompleted });
          } else if (parsed.outcome === 'cancelled') {
            sched.status = 'cancelled';
            sched.completedAt = now;
            sched.nextWakeAt = null;
            sched.wakeReason = null;
            sched.missingScheduleStreak = 0;
            sched.lastNote = 'Scheduler cancelled.';
            assistantMsg.schedulerOutcome = 'cancelled';
            clearLeadSchedulerTimer(lead.id);
            store.appendEvent({ type: 'lead_scheduler_cancelled', leadId: lead.id, schedulerId: sched.id, turns: sched.turnsCompleted });
          } else if (parsed.outcome === 'blocked') {
            sched.status = 'blocked';
            sched.nextWakeAt = null;
            sched.wakeReason = null;
            sched.missingScheduleStreak = 0;
            sched.lastNote = parsed.reason || 'Blocked pending operator input.';
            assistantMsg.schedulerOutcome = 'blocked';
            clearLeadSchedulerTimer(lead.id);
            store.appendEvent({ type: 'lead_scheduler_blocked', leadId: lead.id, schedulerId: sched.id, reason: sched.lastNote });
          } else if (sched.maxTurns && (sched.turnsCompleted || 0) >= sched.maxTurns) {
            sched.status = 'limit_reached';
            sched.completedAt = now;
            sched.nextWakeAt = null;
            sched.wakeReason = null;
            sched.missingScheduleStreak = 0;
            sched.lastNote = `Reached max turns (${sched.turnsCompleted}/${sched.maxTurns}). Run /scheduler resume to continue.`;
            assistantMsg.schedulerOutcome = 'limit_reached';
            clearLeadSchedulerTimer(lead.id);
            store.appendEvent({ type: 'lead_scheduler_limit_reached', leadId: lead.id, schedulerId: sched.id, reason: 'max_turns', turns: sched.turnsCompleted, maxTurns: sched.maxTurns });
          } else if (deadlineMs !== null && Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
            sched.status = 'limit_reached';
            sched.completedAt = now;
            sched.nextWakeAt = null;
            sched.wakeReason = null;
            sched.missingScheduleStreak = 0;
            sched.lastNote = `Reached max time limit (${sched.maxDurationLabel || formatIntervalMs(sched.maxDurationMs)}). Run /scheduler resume to continue.`;
            assistantMsg.schedulerOutcome = 'limit_reached';
            clearLeadSchedulerTimer(lead.id);
            store.appendEvent({ type: 'lead_scheduler_limit_reached', leadId: lead.id, schedulerId: sched.id, reason: 'max_time', turns: sched.turnsCompleted });
          } else if (parsed.outcome === 'wake' && parsed.wakeAtMs) {
            let targetMs = parsed.wakeAtMs;
            let clampNote = null;
            if (deadlineMs !== null && Number.isFinite(deadlineMs) && targetMs > deadlineMs) {
              if (deadlineMs - nowMs < Math.min(minSchedulerWakeMs, 1000)) {
                sched.status = 'limit_reached';
                sched.completedAt = now;
                sched.nextWakeAt = null;
                sched.wakeReason = null;
                sched.missingScheduleStreak = 0;
                sched.lastNote = `Reached max time limit (${sched.maxDurationLabel || formatIntervalMs(sched.maxDurationMs)}). Run /scheduler resume to continue.`;
                assistantMsg.schedulerOutcome = 'limit_reached';
                clearLeadSchedulerTimer(lead.id);
                store.appendEvent({ type: 'lead_scheduler_limit_reached', leadId: lead.id, schedulerId: sched.id, reason: 'max_time', turns: sched.turnsCompleted });
                targetMs = null;
              } else {
                targetMs = deadlineMs;
                clampNote = 'Requested wake exceeded max time; clamped to deadline.';
              }
            }
            if (targetMs !== null && sched.status === 'active') {
              sched.nextWakeAt = new Date(targetMs).toISOString();
              sched.wakeReason = parsed.reason || null;
              sched.missingScheduleStreak = 0;
              sched.deferredWake = false;
              sched.lastNote = clampNote;
              assistantMsg.schedulerOutcome = 'wake';
              assistantMsg.schedulerWakeAt = sched.nextWakeAt;
              rearmScheduler = true;
              store.appendEvent({
                type: 'lead_scheduler_wake_scheduled',
                leadId: lead.id,
                schedulerId: sched.id,
                nextWakeAt: sched.nextWakeAt,
                wakeReason: sched.wakeReason,
                turns: sched.turnsCompleted,
              });
            }
          } else if (sched.status === 'active') {
            // Agent stopped WITHOUT scheduling a wake time or finishing: enforce mandatory continuation!
            sched.missingScheduleStreak = (sched.missingScheduleStreak || 0) + 1;
            if (sched.missingScheduleStreak <= MAX_SCHEDULER_DEMAND_RETRIES) {
              sched.lastNote = `Agent stopped without scheduling wake-up (demand ${sched.missingScheduleStreak}/${MAX_SCHEDULER_DEMAND_RETRIES}).`;
              triggerSchedulerDemandId = sched.id;
              store.appendEvent({
                type: 'lead_scheduler_wake_demanded',
                leadId: lead.id,
                schedulerId: sched.id,
                attempt: sched.missingScheduleStreak,
              });
            } else {
              let fallbackMs = nowMs + schedulerFallbackWakeMs;
              if (deadlineMs !== null && Number.isFinite(deadlineMs) && fallbackMs > deadlineMs) {
                fallbackMs = Math.max(nowMs + Math.min(minSchedulerWakeMs, 1000), deadlineMs);
              }
              sched.nextWakeAt = new Date(fallbackMs).toISOString();
              sched.wakeReason = 'Auto-scheduled safety wake (agent omitted wake time)';
              sched.missingScheduleStreak = 0;
              sched.deferredWake = false;
              sched.lastNote = `Agent omitted wake time; auto-scheduled fallback wake in ${formatIntervalMs(fallbackMs - nowMs)}.`;
              assistantMsg.schedulerOutcome = 'fallback_wake';
              assistantMsg.schedulerWakeAt = sched.nextWakeAt;
              rearmScheduler = true;
              store.appendEvent({
                type: 'lead_scheduler_fallback_wake',
                leadId: lead.id,
                schedulerId: sched.id,
                nextWakeAt: sched.nextWakeAt,
              });
            }
          }
        } else if (sched.status === 'active') {
          sched.consecutiveErrors = (sched.consecutiveErrors || 0) + 1;
          if (refused || sched.consecutiveErrors >= 5) {
            sched.status = 'paused';
            sched.nextWakeAt = null;
            sched.lastNote = refused
              ? 'Paused after provider refusal.'
              : `Paused after ${sched.consecutiveErrors} consecutive turn errors. Run /scheduler resume to retry.`;
            clearLeadSchedulerTimer(lead.id);
            store.appendEvent({ type: 'lead_scheduler_paused', leadId: lead.id, schedulerId: sched.id, reason: refused ? 'safety_refusal' : 'consecutive_errors' });
          } else {
            const backoffSteps = [60_000, 180_000, 300_000, 300_000];
            const backoffMs = Math.max(minSchedulerWakeMs, Math.min(schedulerFallbackWakeMs, backoffSteps[Math.min(sched.consecutiveErrors - 1, backoffSteps.length - 1)]));
            let retryMs = nowMs + backoffMs;
            if (deadlineMs !== null && Number.isFinite(deadlineMs) && retryMs > deadlineMs) {
              if (nowMs >= deadlineMs) {
                sched.status = 'limit_reached';
                sched.completedAt = now;
                sched.nextWakeAt = null;
                sched.lastNote = `Reached max time limit (${sched.maxDurationLabel || formatIntervalMs(sched.maxDurationMs)}).`;
                clearLeadSchedulerTimer(lead.id);
                retryMs = null;
              } else {
                retryMs = deadlineMs;
              }
            }
            if (retryMs !== null) {
              sched.nextWakeAt = new Date(retryMs).toISOString();
              sched.wakeReason = `Auto-retry after ${reason || 'turn error'} (${sched.consecutiveErrors}/5)`;
              sched.lastNote = `Retrying scheduled wake in ${formatIntervalMs(retryMs - nowMs)}.`;
              rearmScheduler = true;
            }
          }
        }
      }
    } else if (!schedulerRun && activeSched && !parked) {
      // Allow manual chat turns on an active scheduled lead to honor explicit markers or drain deferred wakes.
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      if (ok && assistantMsg.text) {
        const parsed = parseSchedulerOutcome(assistantMsg.text, nowMs, { minWakeMs: minSchedulerWakeMs });
        if (parsed.cleanedText !== assistantMsg.text) assistantMsg.text = parsed.cleanedText;
        if (parsed.outcome === 'done') {
          activeSched.status = 'completed';
          activeSched.completedAt = now;
          activeSched.updatedAt = now;
          activeSched.nextWakeAt = null;
          activeSched.lastNote = 'Task marked complete by agent.';
          clearLeadSchedulerTimer(lead.id);
          store.appendEvent({ type: 'lead_scheduler_completed', leadId: lead.id, schedulerId: activeSched.id, turns: activeSched.turnsCompleted || 0 });
        } else if (parsed.outcome === 'blocked') {
          activeSched.status = 'blocked';
          activeSched.updatedAt = now;
          activeSched.nextWakeAt = null;
          activeSched.lastNote = parsed.reason || 'Blocked pending operator input.';
          clearLeadSchedulerTimer(lead.id);
          store.appendEvent({ type: 'lead_scheduler_blocked', leadId: lead.id, schedulerId: activeSched.id, reason: activeSched.lastNote });
        } else if (parsed.outcome === 'wake' && parsed.wakeAtMs) {
          const deadlineMs = activeSched.deadlineAt ? Date.parse(activeSched.deadlineAt) : null;
          const targetMs = (deadlineMs !== null && Number.isFinite(deadlineMs)) ? Math.min(parsed.wakeAtMs, deadlineMs) : parsed.wakeAtMs;
          activeSched.nextWakeAt = new Date(targetMs).toISOString();
          activeSched.wakeReason = parsed.reason || activeSched.wakeReason || null;
          activeSched.updatedAt = now;
          activeSched.deferredWake = false;
          rearmScheduler = true;
        }
      }
      if (activeSched.status === 'active' && activeSched.deferredWake) {
        activeSched.deferredWake = false;
        triggerDeferredSchedulerId = activeSched.id;
      }
    }

    const twinFollowup = settleTwinTurn(lead, turn, assistantMsg, { ok, parked, reason });

    return {
      afterFinish() {
        if (twinFollowup) setImmediate(twinFollowup);
        if (scheduleGoalId) {
          setImmediate(() => scheduleNextGoalTurn(lead.id, scheduleGoalId));
        }
        if (triggerDeferredLoopId) {
          setImmediate(() => {
            if (!closing && lead.loop?.id === triggerDeferredLoopId && lead.loop.status === 'active') {
              dispatchLeadLoopTurn(lead, { immediate: false });
            }
          });
        } else if (rearmLoop) {
          armLeadLoopTimer(lead);
        }
        if (triggerSchedulerDemandId) {
          setImmediate(() => {
            if (!closing && lead.scheduler?.id === triggerSchedulerDemandId && lead.scheduler.status === 'active') {
              dispatchLeadSchedulerTurn(lead, { kind: 'demand' });
            }
          });
        } else if (triggerDeferredSchedulerId) {
          setImmediate(() => {
            if (!closing && lead.scheduler?.id === triggerDeferredSchedulerId && lead.scheduler.status === 'active') {
              dispatchLeadSchedulerTurn(lead, { kind: 'wake' });
            }
          });
        } else if (rearmScheduler) {
          armLeadSchedulerTimer(lead);
        }
      },
    };
  }

  async function handleLeadGoalCommand(lead, rawOrPayload, { mode, model, effort, request } = {}) {
    if (!leadIsAvailable(lead)) return { status: 409, body: { ok: false, error: 'lead_unavailable' } };
    if (!leadPlacementAllowed(lead)) {
      return { status: 403, body: { ok: false, error: 'lead_computer_not_allowed', message: 'Choose an attached workspace folder on a computer with worker permission.' } };
    }
    const capability = providerGoalLoopCapability(lead.provider, state.execMode);
    let parsed;
    if (typeof rawOrPayload === 'string') {
      parsed = parseGoalCommand(rawOrPayload);
    } else if (rawOrPayload && typeof rawOrPayload === 'object') {
      if (typeof rawOrPayload.command === 'string') {
        parsed = parseGoalCommand(rawOrPayload.command);
      } else {
        const action = String(rawOrPayload.action || 'status').trim().toLowerCase();
        if (action === 'set') {
          const obj = String(rawOrPayload.objective || '').trim();
          const mt = rawOrPayload.maxTurns === undefined || rawOrPayload.maxTurns === null || rawOrPayload.maxTurns === ''
            ? null : Number(rawOrPayload.maxTurns);
          if (!obj) parsed = { ok: false, error: 'missing_objective', message: 'Goal objective is required.' };
          else if (mt !== null && (!Number.isInteger(mt) || mt < 1 || mt > 1000)) parsed = { ok: false, error: 'invalid_turns', message: 'Turn limit must be an integer between 1 and 1000.' };
          else parsed = { ok: true, action: 'set', objective: obj, maxTurns: mt, forceHarness: Boolean(rawOrPayload.forceHarness) };
        } else if (action === 'edit') {
          const obj = String(rawOrPayload.objective || '').trim();
          parsed = obj ? { ok: true, action: 'edit', objective: obj } : { ok: false, error: 'missing_objective', message: 'Goal objective is required.' };
        } else if (action === 'resume') {
          const mt = rawOrPayload.maxTurns === undefined || rawOrPayload.maxTurns === null || rawOrPayload.maxTurns === ''
            ? null : Number(rawOrPayload.maxTurns);
          if (mt !== null && (!Number.isInteger(mt) || mt < 1 || mt > 1000)) parsed = { ok: false, error: 'invalid_turns', message: 'Turn limit must be an integer between 1 and 1000.' };
          else parsed = { ok: true, action: 'resume', maxTurns: mt };
        } else if (['status', 'pause', 'clear', 'stop', 'cancel'].includes(action)) {
          parsed = { ok: true, action: ['stop', 'cancel'].includes(action) ? 'clear' : action };
        } else {
          parsed = { ok: false, error: 'invalid_goal_action', message: `Unknown goal action "${action}".` };
        }
      }
    } else {
      parsed = { ok: true, action: 'status' };
    }

    if (!parsed.ok) {
      return { status: 400, body: { ok: false, error: parsed.error, message: parsed.message, goal: lead.goal || null, capability } };
    }

    if (parsed.action === 'status') {
      const summary = formatGoalStatusText(lead.goal || null, capability);
      return { status: 200, body: { ok: true, action: 'status', message: summary, goal: lead.goal || null, capability, lead: publicLead(lead) } };
    }

    if (parsed.action === 'clear') {
      const previous = lead.goal || null;
      stripLeadQueuedKind(lead, (item) => Boolean(item.opts?.goalTurn));
      if (lead.inflight?.opts?.goalTurn || (previous?.status === 'active' && leadIsBusy(lead))) {
        await interruptLead(lead, 'Goal cleared by operator', { silent: true, cause: 'goal_cleared' });
      }
      if (previous?.mode === 'provider' && lead.cliSession?.provider === 'codex' && lead.cliSession.threadId) {
        lead.pendingGoalClear = { provider: 'codex', threadId: lead.cliSession.threadId };
      }
      delete lead.goal;
      const summary = previous ? `Goal cleared: ${previous.objective}` : 'No goal was active.';
      if (previous) {
        appendLeadControlNotice(lead, 'goal-status', summary);
        store.appendEvent({ type: 'lead_goal_cleared', leadId: lead.id, goalId: previous.id });
        saveState();
        broadcast('state');
      }
      return { status: 200, body: { ok: true, action: 'clear', cleared: Boolean(previous), message: summary, goal: null, capability, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'pause') {
      if (!lead.goal) {
        return { status: 400, body: { ok: false, error: 'no_active_goal', message: 'No goal is currently set on this lead.', goal: null, capability } };
      }
      lead.goal.status = 'paused';
      lead.goal.updatedAt = nowIso();
      lead.goal.lastCheckNote = 'Paused by operator. Run /goal resume to continue.';
      stripLeadQueuedKind(lead, (item) => item.opts?.goalTurn?.goalId === lead.goal.id);
      if (leadIsBusy(lead)) {
        await interruptLead(lead, 'Goal paused by operator', { silent: true, cause: 'goal_paused' });
      }
      const summary = `Goal paused: ${lead.goal.objective}`;
      appendLeadControlNotice(lead, 'goal-status', summary);
      store.appendEvent({ type: 'lead_goal_paused', leadId: lead.id, goalId: lead.goal.id, reason: 'operator' });
      saveState();
      broadcast('state');
      return { status: 200, body: { ok: true, action: 'pause', message: summary, goal: lead.goal, capability, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'update_turns') {
      if (!lead.goal) {
        return { status: 400, body: { ok: false, error: 'missing_objective', message: 'Usage: /goal [#t] <objective> | status | pause | resume | clear', goal: null, capability } };
      }
      lead.goal.maxTurns = parsed.maxTurns;
      lead.goal.mode = 'harness';
      lead.goal.providerStyle = null;
      lead.goal.transport = 'harness';
      lead.goal.updatedAt = nowIso();
      const summary = `Updated goal turn limit to ${parsed.maxTurns} turns: ${lead.goal.objective}`;
      appendLeadControlNotice(lead, 'goal-status', summary);
      saveState();
      broadcast('state');
      return { status: 200, body: { ok: true, action: 'update_turns', message: summary, goal: lead.goal, capability, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'edit') {
      if (!lead.goal) {
        return { status: 400, body: { ok: false, error: 'no_active_goal', message: 'No goal is set. Use `/goal <objective>` to create one.', goal: null, capability } };
      }
      lead.goal.objective = parsed.objective;
      lead.goal.updatedAt = nowIso();
      const summary = `Goal objective updated: ${lead.goal.objective}`;
      appendLeadControlNotice(lead, 'goal-status', summary);
      store.appendEvent({ type: 'lead_goal_edited', leadId: lead.id, goalId: lead.goal.id });
      saveState();
      broadcast('state');
      return { status: 200, body: { ok: true, action: 'edit', message: summary, goal: lead.goal, capability, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'resume') {
      if (!lead.goal) {
        return { status: 400, body: { ok: false, error: 'no_active_goal', message: 'No goal is set on this lead. Use `/goal [#t] <objective>` to start one.', goal: null, capability } };
      }
      const goal = lead.goal;
      if (parsed.maxTurns !== null && parsed.maxTurns !== undefined) {
        goal.maxTurns = parsed.maxTurns <= (goal.turnsCompleted || 0)
          ? (goal.turnsCompleted || 0) + parsed.maxTurns
          : parsed.maxTurns;
      } else if (goal.maxTurns && (goal.turnsCompleted || 0) >= goal.maxTurns) {
        goal.maxTurns = null;
      }
      const resolved = resolveGoalExecutionMode({
        provider: lead.provider,
        execMode: state.execMode,
        maxTurns: goal.maxTurns,
        forceHarness: goal.forceHarness,
      });
      goal.mode = resolved.mode;
      goal.providerStyle = resolved.providerStyle;
      goal.transport = resolved.transport;
      goal.status = 'active';
      goal.completedAt = null;
      goal.lastCheckNote = null;
      goal.updatedAt = nowIso();
      const nextTurnNumber = (goal.turnsCompleted || 0) + 1;
      const isNativeSlash = goal.mode === 'provider' && goal.transport === 'slash-prompt';
      const isCodexRpc = goal.mode === 'provider' && goal.transport === 'codex-rpc';
      const promptOverride = isNativeSlash
        ? (goal.providerStyle === 'grok' ? '/goal resume' : `/goal ${goal.objective}`)
        : isCodexRpc
          ? buildCodexGoalContinuationPrompt(goal, nextTurnNumber)
          : buildHarnessGoalPrompt(goal, nextTurnNumber, { isContinuation: goal.turnsCompleted > 0 });
      const displayText = `/goal resume${goal.maxTurns ? ` (${nextTurnNumber}/${goal.maxTurns})` : ''}: ${goal.objective}`;
      const [result] = submitLeadMessages([lead], displayText, {
        mode, model, effort,
        promptOverride,
        goalTurn: {
          goalId: goal.id,
          mode: goal.mode,
          providerStyle: goal.providerStyle,
          transport: goal.transport,
          objective: goal.objective,
          turnNumber: nextTurnNumber,
          codexAction: isCodexRpc ? 'set' : null,
          nativeSlash: isNativeSlash,
        },
      }, { request }) || [];
      if (!result || result.saveFailed) return { status: 503, body: { ok: false, error: 'queue_save_failed' } };
      store.appendEvent({ type: 'lead_goal_resumed', leadId: lead.id, goalId: goal.id, mode: goal.mode, providerStyle: goal.providerStyle });
      return {
        status: result.queued ? 202 : 200,
        body: { ok: true, action: 'resume', message: `Goal resumed (${goal.mode === 'provider' ? `provider:${goal.providerStyle}` : 'standard'}): ${goal.objective}`, goal, capability, ...result },
      };
    }

    // action === 'set'
    stripLeadQueuedKind(lead, (item) => Boolean(item.opts?.goalTurn));
    const resolved = resolveGoalExecutionMode({
      provider: lead.provider,
      execMode: state.execMode,
      maxTurns: parsed.maxTurns,
      forceHarness: parsed.forceHarness,
    });
    const now = nowIso();
    const goal = {
      id: `goal_${crypto.randomBytes(4).toString('hex')}`,
      objective: parsed.objective,
      mode: resolved.mode,
      providerStyle: resolved.providerStyle,
      transport: resolved.transport,
      forceHarness: Boolean(parsed.forceHarness),
      status: 'active',
      maxTurns: parsed.maxTurns,
      turnsCompleted: 0,
      lastCheckNote: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    lead.goal = goal;
    delete lead.pendingGoalClear;

    const isNativeSlash = goal.mode === 'provider' && goal.transport === 'slash-prompt';
    const isCodexRpc = goal.mode === 'provider' && goal.transport === 'codex-rpc';
    const promptOverride = isNativeSlash
      ? `/goal ${goal.objective}`
      : isCodexRpc
        ? goal.objective
        : buildHarnessGoalPrompt(goal, 1, { isContinuation: false });
    const displayText = `/goal ${goal.maxTurns ? `${goal.maxTurns}t ` : ''}${goal.objective}`;

    const [result] = submitLeadMessages([lead], displayText, {
      mode, model, effort,
      promptOverride,
      goalTurn: {
        goalId: goal.id,
        mode: goal.mode,
        providerStyle: goal.providerStyle,
        transport: goal.transport,
        objective: goal.objective,
        turnNumber: 1,
        codexAction: isCodexRpc ? 'set' : null,
        nativeSlash: isNativeSlash,
      },
    }, { request }) || [];
    if (!result || result.saveFailed) return { status: 503, body: { ok: false, error: 'queue_save_failed' } };

    store.appendEvent({
      type: 'lead_goal_started',
      leadId: lead.id,
      goalId: goal.id,
      mode: goal.mode,
      providerStyle: goal.providerStyle,
      maxTurns: goal.maxTurns,
    });
    const modeLabel = goal.mode === 'provider' ? `provider:${goal.providerStyle}` : (goal.maxTurns ? `standard · ${goal.maxTurns}t` : 'standard');
    return {
      status: result.queued ? 202 : 200,
      body: {
        ok: true,
        action: 'set',
        message: `Goal started (${modeLabel}): ${goal.objective}`,
        goal,
        capability,
        ...result,
      },
    };
  }

  async function handleLeadLoopCommand(lead, rawOrPayload, { mode, model, effort, request } = {}) {
    if (!leadIsAvailable(lead)) return { status: 409, body: { ok: false, error: 'lead_unavailable' } };
    if (!leadPlacementAllowed(lead)) {
      return { status: 403, body: { ok: false, error: 'lead_computer_not_allowed', message: 'Choose an attached workspace folder on a computer with worker permission.' } };
    }
    let parsed;
    if (typeof rawOrPayload === 'string') {
      parsed = parseLoopCommand(rawOrPayload, { minIntervalMs: minLoopIntervalMs });
    } else if (rawOrPayload && typeof rawOrPayload === 'object') {
      if (typeof rawOrPayload.command === 'string') {
        parsed = parseLoopCommand(rawOrPayload.command, { minIntervalMs: minLoopIntervalMs });
      } else {
        const action = String(rawOrPayload.action || 'status').trim().toLowerCase();
        if (action === 'start') {
          const parts = ['/loop'];
          if (rawOrPayload.cronExpr) parts.push('--cron', JSON.stringify(String(rawOrPayload.cronExpr)));
          else if (rawOrPayload.interval) parts.push(String(rawOrPayload.interval));
          else if (Number.isFinite(Number(rawOrPayload.intervalMs)) && Number(rawOrPayload.intervalMs) > 0) {
            const ms = Number(rawOrPayload.intervalMs);
            if (ms < minLoopIntervalMs) {
              parsed = { ok: false, error: 'interval_too_short', message: `Loop interval must be at least ${formatIntervalMs(minLoopIntervalMs)}.` };
            } else {
              const prompt = String(rawOrPayload.prompt || '').trim();
              const mt = rawOrPayload.maxTurns === undefined || rawOrPayload.maxTurns === null || rawOrPayload.maxTurns === ''
                ? null : Number(rawOrPayload.maxTurns);
              if (!prompt) parsed = { ok: false, error: 'missing_prompt', message: 'Loop prompt is required.' };
              else if (mt !== null && (!Number.isInteger(mt) || mt < 1 || mt > 1000)) parsed = { ok: false, error: 'invalid_turns', message: 'Turn limit must be an integer between 1 and 1000.' };
              else parsed = { ok: true, action: 'start', prompt, intervalMs: ms, intervalLabel: formatIntervalMs(ms), intervalDefaulted: false, cronExpr: null, maxTurns: mt };
            }
          }
          if (!parsed) {
            if (rawOrPayload.maxTurns !== undefined && rawOrPayload.maxTurns !== null && rawOrPayload.maxTurns !== '') {
              parts.push(`${rawOrPayload.maxTurns}t`);
            }
            if (rawOrPayload.prompt) parts.push(String(rawOrPayload.prompt));
            parsed = parseLoopCommand(parts.join(' '), { minIntervalMs: minLoopIntervalMs });
          }
        } else if (['status', 'list', 'pause', 'resume', 'stop', 'clear', 'cancel'].includes(action)) {
          const norm = action === 'list' ? 'status' : (['clear', 'cancel'].includes(action) ? 'stop' : action);
          parsed = { ok: true, action: norm };
        } else {
          parsed = { ok: false, error: 'invalid_loop_action', message: `Unknown loop action "${action}".` };
        }
      }
    } else {
      parsed = { ok: true, action: 'status' };
    }

    if (!parsed.ok) {
      return { status: 400, body: { ok: false, error: parsed.error, message: parsed.message, loop: lead.loop || null } };
    }

    if (parsed.action === 'status') {
      const summary = formatLoopStatusText(lead.loop || null);
      return { status: 200, body: { ok: true, action: 'status', message: summary, loop: lead.loop || null, lead: publicLead(lead) } };
    }

    if (parsed.action === 'stop') {
      const previous = lead.loop || null;
      clearLeadLoopTimer(lead.id);
      stripLeadQueuedKind(lead, (item) => Boolean(item.opts?.loopRun));
      delete lead.loop;
      const summary = previous ? `Loop stopped: ${previous.prompt}` : 'No loop was active.';
      if (previous) {
        appendLeadControlNotice(lead, 'loop-status', summary);
        store.appendEvent({ type: 'lead_loop_stopped', leadId: lead.id, loopId: previous.id, turns: previous.turnsCompleted || 0 });
        saveState();
        broadcast('state');
      }
      return { status: 200, body: { ok: true, action: 'stop', stopped: Boolean(previous), message: summary, loop: null, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'pause') {
      if (!lead.loop) {
        return { status: 400, body: { ok: false, error: 'no_active_loop', message: 'No loop is currently configured on this lead.', loop: null } };
      }
      clearLeadLoopTimer(lead.id);
      stripLeadQueuedKind(lead, (item) => item.opts?.loopRun?.loopId === lead.loop.id);
      lead.loop.status = 'paused';
      lead.loop.updatedAt = nowIso();
      lead.loop.lastNote = 'Paused by operator. Run /loop resume or /loop stop.';
      const summary = `Loop paused: ${lead.loop.prompt}`;
      appendLeadControlNotice(lead, 'loop-status', summary);
      store.appendEvent({ type: 'lead_loop_paused', leadId: lead.id, loopId: lead.loop.id, reason: 'operator' });
      saveState();
      broadcast('state');
      return { status: 200, body: { ok: true, action: 'pause', message: summary, loop: lead.loop, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'resume') {
      if (!lead.loop) {
        return { status: 400, body: { ok: false, error: 'no_active_loop', message: 'No loop is configured on this lead. Use `/loop [#m] [#t] <prompt>` to start one.', loop: null } };
      }
      const loop = lead.loop;
      if (loop.maxTurns && (loop.turnsCompleted || 0) >= loop.maxTurns) {
        loop.maxTurns = null;
      }
      loop.status = 'active';
      loop.consecutiveErrors = 0;
      loop.deferredFire = false;
      loop.completedAt = null;
      loop.lastNote = null;
      loop.updatedAt = nowIso();
      loop.nextFireAt = computeNextLoopFireAt(loop, Date.now());
      const summary = `Loop resumed (${loop.cronExpr ? `cron ${loop.cronExpr}` : `every ${loop.intervalLabel}`}): ${loop.prompt}`;
      appendLeadControlNotice(lead, 'loop-status', summary);
      store.appendEvent({ type: 'lead_loop_resumed', leadId: lead.id, loopId: loop.id });
      saveState();
      broadcast('state');
      armLeadLoopTimer(lead);
      return { status: 200, body: { ok: true, action: 'resume', message: summary, loop, lead: publicLead(lead), state: fullSnapshot() } };
    }

    // action === 'start'
    clearLeadLoopTimer(lead.id);
    stripLeadQueuedKind(lead, (item) => Boolean(item.opts?.loopRun));
    const now = nowIso();
    const loop = {
      id: `loop_${crypto.randomBytes(4).toString('hex')}`,
      prompt: parsed.prompt,
      intervalMs: parsed.intervalMs,
      intervalLabel: parsed.intervalLabel,
      cronExpr: parsed.cronExpr || null,
      maxTurns: parsed.maxTurns,
      turnsCompleted: 0,
      consecutiveErrors: 0,
      deferredFire: false,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      lastFiredAt: null,
      lastRunAt: null,
      nextFireAt: computeNextLoopFireAt({ intervalMs: parsed.intervalMs, cronExpr: parsed.cronExpr }, Date.now()),
      completedAt: null,
      lastNote: null,
    };
    lead.loop = loop;
    store.appendEvent({
      type: 'lead_loop_started',
      leadId: lead.id,
      loopId: loop.id,
      intervalMs: loop.intervalMs,
      cronExpr: loop.cronExpr,
      maxTurns: loop.maxTurns,
    });
    const dispatchRes = dispatchLeadLoopTurn(lead, { immediate: true, mode, model, effort, request });
    if (!dispatchRes) return { status: 503, body: { ok: false, error: 'queue_save_failed' } };
    const schedDesc = loop.cronExpr ? `cron ${loop.cronExpr}` : `every ${loop.intervalLabel}`;
    const turnDesc = loop.maxTurns ? ` · ${loop.maxTurns} turns` : '';
    return {
      status: dispatchRes.queued ? 202 : 200,
      body: {
        ok: true,
        action: 'start',
        message: `Loop started (${schedDesc}${turnDesc}): ${loop.prompt}`,
        loop,
        ...dispatchRes,
      },
    };
  }

  function checkSchedulerLimits(lead, nowMs = Date.now()) {
    const sched = lead?.scheduler;
    if (!sched || sched.status !== 'active') return false;
    if (sched.maxTurns && (sched.turnsCompleted || 0) >= sched.maxTurns) {
      const now = new Date(nowMs).toISOString();
      sched.status = 'limit_reached';
      sched.completedAt = now;
      sched.updatedAt = now;
      sched.nextWakeAt = null;
      sched.lastNote = `Reached max turns (${sched.turnsCompleted}/${sched.maxTurns}). Run /scheduler resume to continue.`;
      clearLeadSchedulerTimer(lead.id);
      appendLeadControlNotice(lead, 'scheduler-status', `Scheduler stopped: ${sched.lastNote}`);
      store.appendEvent({ type: 'lead_scheduler_limit_reached', leadId: lead.id, schedulerId: sched.id, reason: 'max_turns', turns: sched.turnsCompleted, maxTurns: sched.maxTurns });
      saveState();
      broadcast('state');
      return true;
    }
    if (sched.deadlineAt) {
      const deadlineMs = Date.parse(sched.deadlineAt);
      if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
        const now = new Date(nowMs).toISOString();
        sched.status = 'limit_reached';
        sched.completedAt = now;
        sched.updatedAt = now;
        sched.nextWakeAt = null;
        sched.lastNote = `Reached max time limit (${sched.maxDurationLabel || formatIntervalMs(sched.maxDurationMs)}). Run /scheduler resume to continue.`;
        clearLeadSchedulerTimer(lead.id);
        appendLeadControlNotice(lead, 'scheduler-status', `Scheduler stopped: ${sched.lastNote}`);
        store.appendEvent({ type: 'lead_scheduler_limit_reached', leadId: lead.id, schedulerId: sched.id, reason: 'max_time', turns: sched.turnsCompleted || 0 });
        saveState();
        broadcast('state');
        return true;
      }
    }
    return false;
  }

  function armLeadSchedulerTimer(lead, { minDelayMs = 0 } = {}) {
    if (!lead) return;
    clearLeadSchedulerTimer(lead.id);
    const sched = lead.scheduler;
    if (!sched || sched.status !== 'active' || closing || !runtimeReady) return;
    if (checkSchedulerLimits(lead)) return;
    const nextMs = sched.nextWakeAt ? Date.parse(sched.nextWakeAt) : NaN;
    if (!Number.isFinite(nextMs)) return;
    const rawDelay = Math.max(minDelayMs, nextMs - Date.now());
    const MAX_TIMEOUT = 2_147_483_647;
    const delayMs = Math.min(rawDelay, MAX_TIMEOUT);
    const timer = setTimeout(() => {
      schedulerTimers.delete(lead.id);
      if (closing) return;
      if (rawDelay > MAX_TIMEOUT) {
        armLeadSchedulerTimer(lead);
        return;
      }
      onLeadSchedulerTimerFire(lead.id);
    }, delayMs);
    timer.unref();
    schedulerTimers.set(lead.id, timer);
  }

  function dispatchLeadSchedulerTurn(lead, { kind = 'wake', mode, model, effort, request } = {}) {
    const sched = lead?.scheduler;
    if (!sched || sched.status !== 'active' || closing) return null;
    if (!leadIsAvailable(lead) || !leadPlacementAllowed(lead)) return null;
    if (checkSchedulerLimits(lead)) return null;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const isDemand = kind === 'demand';
    const isStart = kind === 'start';
    const turnNumber = isDemand
      ? Math.max(1, sched.turnsCompleted || 1)
      : (sched.turnsCompleted || 0) + 1;
    clearLeadSchedulerTimer(lead.id);
    sched.deferredWake = false;
    sched.lastWakeAt = now;
    sched.nextWakeAt = null;
    sched.updatedAt = now;

    const capLabel = sched.maxTurns ? `${turnNumber}/${sched.maxTurns}` : `${turnNumber}`;
    const limitTags = [];
    if (sched.maxDurationLabel) limitTags.push(`max ${sched.maxDurationLabel}`);
    if (sched.maxTurns) limitTags.push(`${sched.maxTurns}t`);
    const tagSuffix = limitTags.length ? ` (${limitTags.join(' · ')})` : '';
    const displayText = isStart
      ? `/scheduler${tagSuffix}: ${sched.objective}`
      : isDemand
        ? `⏱ Scheduler wake-up required: specify next wake time or mark complete`
        : `⏱ Scheduled wake (turn ${capLabel}${sched.wakeReason ? ` · ${sched.wakeReason}` : ''}): ${sched.objective}`;
    const promptOverride = buildSchedulerTurnPrompt(sched, turnNumber, {
      isWake: !isStart && !isDemand,
      isDemand,
      nowMs,
    });
    const outcomes = submitLeadMessages([lead], displayText, {
      mode,
      model,
      effort,
      promptOverride,
      messageRole: isStart ? 'user' : 'system',
      messageKind: isStart ? 'scheduler-start' : (isDemand ? 'scheduler-demand' : 'scheduler-wake'),
      schedulerRun: {
        schedulerId: sched.id,
        turnNumber,
        kind,
      },
    }, { request });
    if (outcomes && outcomes[0] && !outcomes[0].saveFailed) {
      if (!isStart && !isDemand) {
        store.appendEvent({ type: 'lead_scheduler_woken', leadId: lead.id, schedulerId: sched.id, turnNumber, wakeReason: sched.wakeReason || null });
      }
      return outcomes[0];
    }
    return null;
  }

  function onLeadSchedulerTimerFire(leadId) {
    if (closing || !runtimeReady) return;
    const lead = state.leads.find((row) => row.id === leadId);
    if (!lead || !lead.scheduler || lead.scheduler.status !== 'active') return;
    if (checkSchedulerLimits(lead)) return;
    if (!leadIsAvailable(lead) || !leadPlacementAllowed(lead)) {
      armLeadSchedulerTimer(lead, { minDelayMs: Math.min(schedulerSweepIntervalMs, 15_000) });
      return;
    }
    const alreadyQueued = (lead.queue || []).some((item) => item.opts?.schedulerRun?.schedulerId === lead.scheduler.id);
    if (leadIsBusy(lead) || alreadyQueued) {
      lead.scheduler.deferredWake = true;
      lead.scheduler.updatedAt = nowIso();
      saveState();
      broadcast('state');
      return;
    }
    dispatchLeadSchedulerTurn(lead, { kind: 'wake' });
  }

  function sweepLeadSchedulers() {
    if (closing || !runtimeReady) return;
    const nowMs = Date.now();
    for (const lead of state.leads || []) {
      const sched = lead.scheduler;
      if (!sched || sched.status !== 'active') continue;
      if (checkSchedulerLimits(lead, nowMs)) continue;
      if (!leadIsAvailable(lead) || !leadPlacementAllowed(lead)) continue;
      const alreadyQueued = (lead.queue || []).some((item) => item.opts?.schedulerRun?.schedulerId === sched.id);
      if (leadIsBusy(lead) || alreadyQueued) continue;
      if (sched.nextWakeAt) {
        const dueMs = Date.parse(sched.nextWakeAt);
        if (Number.isFinite(dueMs)) {
          if (dueMs <= nowMs) {
            dispatchLeadSchedulerTurn(lead, { kind: 'wake' });
          } else if (!schedulerTimers.has(lead.id)) {
            armLeadSchedulerTimer(lead);
          }
          continue;
        }
      }
      // Active & completely idle with no nextWakeAt (e.g. after mid-turn crash/restart): recover immediately!
      sched.wakeReason = sched.wakeReason || 'Resumed after interruption';
      dispatchLeadSchedulerTurn(lead, { kind: 'wake' });
    }
  }

  const schedulerSweepTimer = setInterval(sweepLeadSchedulers, schedulerSweepIntervalMs);
  schedulerSweepTimer.unref();

  async function handleLeadSchedulerCommand(lead, rawOrPayload, { mode, model, effort, request } = {}) {
    if (!leadIsAvailable(lead)) return { status: 409, body: { ok: false, error: 'lead_unavailable' } };
    if (!leadPlacementAllowed(lead)) {
      return { status: 403, body: { ok: false, error: 'lead_computer_not_allowed', message: 'Choose an attached workspace folder on a computer with worker permission.' } };
    }
    let parsed;
    if (typeof rawOrPayload === 'string') {
      parsed = parseSchedulerCommand(rawOrPayload, { minDurationMs: minSchedulerDurationMs });
    } else if (rawOrPayload && typeof rawOrPayload === 'object') {
      if (typeof rawOrPayload.command === 'string') {
        parsed = parseSchedulerCommand(rawOrPayload.command, { minDurationMs: minSchedulerDurationMs });
      } else {
        const action = String(rawOrPayload.action || 'status').trim().toLowerCase();
        if (action === 'start') {
          const parts = ['/scheduler'];
          if (rawOrPayload.maxTime) parts.push('--max-time', String(rawOrPayload.maxTime));
          else if (Number.isFinite(Number(rawOrPayload.maxDurationMs)) && Number(rawOrPayload.maxDurationMs) > 0) {
            parts.push('--max-time', `${Math.round(Number(rawOrPayload.maxDurationMs))}ms`);
          }
          if (rawOrPayload.maxTurns !== undefined && rawOrPayload.maxTurns !== null && rawOrPayload.maxTurns !== '') {
            parts.push(`${rawOrPayload.maxTurns}t`);
          }
          if (rawOrPayload.objective || rawOrPayload.prompt) parts.push(String(rawOrPayload.objective || rawOrPayload.prompt));
          parsed = parseSchedulerCommand(parts.join(' '), { minDurationMs: minSchedulerDurationMs });
        } else if (action === 'edit') {
          const obj = String(rawOrPayload.objective || rawOrPayload.prompt || '').trim();
          parsed = obj
            ? { ok: true, action: 'edit', objective: obj }
            : { ok: false, error: 'missing_objective', message: 'Scheduler objective is required.' };
        } else if (action === 'resume') {
          const parts = ['/scheduler', 'resume'];
          if (rawOrPayload.maxTime) parts.push('--max-time', String(rawOrPayload.maxTime));
          else if (Number.isFinite(Number(rawOrPayload.maxDurationMs)) && Number(rawOrPayload.maxDurationMs) > 0) {
            parts.push('--max-time', `${Math.round(Number(rawOrPayload.maxDurationMs))}ms`);
          }
          if (rawOrPayload.maxTurns !== undefined && rawOrPayload.maxTurns !== null && rawOrPayload.maxTurns !== '') {
            parts.push(`${rawOrPayload.maxTurns}t`);
          }
          parsed = parseSchedulerCommand(parts.join(' '), { minDurationMs: minSchedulerDurationMs });
        } else if (['status', 'list', 'pause', 'wake', 'now', 'stop', 'clear', 'cancel'].includes(action)) {
          const norm = action === 'list' ? 'status'
            : (action === 'now' ? 'wake' : (['clear', 'cancel'].includes(action) ? 'stop' : action));
          parsed = { ok: true, action: norm };
        } else {
          parsed = { ok: false, error: 'invalid_scheduler_action', message: `Unknown scheduler action "${action}".` };
        }
      }
    } else {
      parsed = { ok: true, action: 'status' };
    }

    if (!parsed.ok) {
      return { status: 400, body: { ok: false, error: parsed.error, message: parsed.message, scheduler: lead.scheduler || null } };
    }

    if (parsed.action === 'status') {
      const summary = formatSchedulerStatusText(lead.scheduler || null);
      return { status: 200, body: { ok: true, action: 'status', message: summary, scheduler: lead.scheduler || null, lead: publicLead(lead) } };
    }

    if (parsed.action === 'stop') {
      const previous = lead.scheduler || null;
      clearLeadSchedulerTimer(lead.id);
      stripLeadQueuedKind(lead, (item) => Boolean(item.opts?.schedulerRun));
      if (lead.inflight?.opts?.schedulerRun) {
        await interruptLead(lead, 'Scheduler stopped by operator', { silent: true, cause: 'scheduler_stopped' });
      }
      delete lead.scheduler;
      const summary = previous ? `Scheduler stopped: ${previous.objective}` : 'No scheduler was active.';
      if (previous) {
        appendLeadControlNotice(lead, 'scheduler-status', summary);
        store.appendEvent({ type: 'lead_scheduler_stopped', leadId: lead.id, schedulerId: previous.id, turns: previous.turnsCompleted || 0 });
        saveState();
        broadcast('state');
      }
      return { status: 200, body: { ok: true, action: 'stop', stopped: Boolean(previous), message: summary, scheduler: null, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'pause') {
      if (!lead.scheduler) {
        return { status: 400, body: { ok: false, error: 'no_active_scheduler', message: 'No scheduler is currently configured on this lead.', scheduler: null } };
      }
      clearLeadSchedulerTimer(lead.id);
      stripLeadQueuedKind(lead, (item) => item.opts?.schedulerRun?.schedulerId === lead.scheduler.id);
      lead.scheduler.status = 'paused';
      lead.scheduler.nextWakeAt = null;
      lead.scheduler.updatedAt = nowIso();
      lead.scheduler.lastNote = 'Paused by operator. Run /scheduler resume or /scheduler stop.';
      if (lead.inflight?.opts?.schedulerRun) {
        await interruptLead(lead, 'Scheduler paused by operator', { silent: true, cause: 'scheduler_paused' });
      }
      const summary = `Scheduler paused: ${lead.scheduler.objective}`;
      appendLeadControlNotice(lead, 'scheduler-status', summary);
      store.appendEvent({ type: 'lead_scheduler_paused', leadId: lead.id, schedulerId: lead.scheduler.id, reason: 'operator' });
      saveState();
      broadcast('state');
      return { status: 200, body: { ok: true, action: 'pause', message: summary, scheduler: lead.scheduler, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'edit') {
      if (!lead.scheduler) {
        return { status: 400, body: { ok: false, error: 'no_active_scheduler', message: 'No scheduler is set. Use `/scheduler <objective>` to start one.', scheduler: null } };
      }
      lead.scheduler.objective = parsed.objective;
      lead.scheduler.updatedAt = nowIso();
      const summary = `Scheduler objective updated: ${lead.scheduler.objective}`;
      appendLeadControlNotice(lead, 'scheduler-status', summary);
      store.appendEvent({ type: 'lead_scheduler_edited', leadId: lead.id, schedulerId: lead.scheduler.id });
      saveState();
      broadcast('state');
      return { status: 200, body: { ok: true, action: 'edit', message: summary, scheduler: lead.scheduler, lead: publicLead(lead), state: fullSnapshot() } };
    }

    if (parsed.action === 'wake') {
      if (!lead.scheduler) {
        return { status: 400, body: { ok: false, error: 'no_active_scheduler', message: 'No scheduler is configured on this lead.', scheduler: null } };
      }
      if (lead.scheduler.status !== 'active') {
        lead.scheduler.status = 'active';
        lead.scheduler.completedAt = null;
        lead.scheduler.consecutiveErrors = 0;
        lead.scheduler.missingScheduleStreak = 0;
      }
      lead.scheduler.wakeReason = 'Operator manual wake';
      const dispatchRes = dispatchLeadSchedulerTurn(lead, { kind: 'wake', mode, model, effort, request });
      if (!dispatchRes) return { status: 503, body: { ok: false, error: 'queue_save_failed' } };
      return {
        status: dispatchRes.queued ? 202 : 200,
        body: { ok: true, action: 'wake', message: `Scheduler woken immediately: ${lead.scheduler.objective}`, scheduler: lead.scheduler, ...dispatchRes },
      };
    }

    if (parsed.action === 'resume') {
      if (!lead.scheduler) {
        return { status: 400, body: { ok: false, error: 'no_active_scheduler', message: 'No scheduler is configured on this lead. Use `/scheduler [#m] [#t] <objective>` to start one.', scheduler: null } };
      }
      const sched = lead.scheduler;
      const nowMs = Date.now();
      if (parsed.maxTurns !== null && parsed.maxTurns !== undefined) {
        sched.maxTurns = parsed.maxTurns <= (sched.turnsCompleted || 0)
          ? (sched.turnsCompleted || 0) + parsed.maxTurns
          : parsed.maxTurns;
      } else if (sched.maxTurns && (sched.turnsCompleted || 0) >= sched.maxTurns) {
        sched.maxTurns = null;
      }
      if (parsed.maxDurationMs !== null && parsed.maxDurationMs !== undefined) {
        sched.maxDurationMs = parsed.maxDurationMs;
        sched.maxDurationLabel = formatIntervalMs(parsed.maxDurationMs);
        sched.deadlineAt = new Date(nowMs + parsed.maxDurationMs).toISOString();
      } else if (sched.deadlineAt && Date.parse(sched.deadlineAt) <= nowMs) {
        sched.maxDurationMs = null;
        sched.maxDurationLabel = null;
        sched.deadlineAt = null;
      }
      sched.status = 'active';
      sched.consecutiveErrors = 0;
      sched.missingScheduleStreak = 0;
      sched.deferredWake = false;
      sched.completedAt = null;
      sched.lastNote = null;
      sched.wakeReason = 'Resumed by operator';
      sched.updatedAt = new Date(nowMs).toISOString();
      store.appendEvent({ type: 'lead_scheduler_resumed', leadId: lead.id, schedulerId: sched.id });
      const dispatchRes = dispatchLeadSchedulerTurn(lead, { kind: 'wake', mode, model, effort, request });
      if (!dispatchRes) return { status: 503, body: { ok: false, error: 'queue_save_failed' } };
      return {
        status: dispatchRes.queued ? 202 : 200,
        body: { ok: true, action: 'resume', message: `Scheduler resumed: ${sched.objective}`, scheduler: sched, ...dispatchRes },
      };
    }

    // action === 'start'
    clearLeadSchedulerTimer(lead.id);
    stripLeadQueuedKind(lead, (item) => Boolean(item.opts?.schedulerRun));
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const sched = {
      id: `sched_${crypto.randomBytes(4).toString('hex')}`,
      objective: parsed.objective,
      maxDurationMs: parsed.maxDurationMs,
      maxDurationLabel: parsed.maxDurationLabel,
      deadlineAt: parsed.maxDurationMs ? new Date(nowMs + parsed.maxDurationMs).toISOString() : null,
      maxTurns: parsed.maxTurns,
      turnsCompleted: 0,
      missingScheduleStreak: 0,
      consecutiveErrors: 0,
      deferredWake: false,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      lastWakeAt: null,
      lastRunAt: null,
      nextWakeAt: null,
      wakeReason: null,
      completedAt: null,
      lastNote: null,
    };
    lead.scheduler = sched;
    store.appendEvent({
      type: 'lead_scheduler_started',
      leadId: lead.id,
      schedulerId: sched.id,
      maxDurationMs: sched.maxDurationMs,
      deadlineAt: sched.deadlineAt,
      maxTurns: sched.maxTurns,
    });
    const dispatchRes = dispatchLeadSchedulerTurn(lead, { kind: 'start', mode, model, effort, request });
    if (!dispatchRes) return { status: 503, body: { ok: false, error: 'queue_save_failed' } };
    const limitParts = [];
    if (sched.maxDurationLabel) limitParts.push(`max ${sched.maxDurationLabel}`);
    if (sched.maxTurns) limitParts.push(`${sched.maxTurns} turns`);
    const limitDesc = limitParts.length ? limitParts.join(' · ') : 'no limit';
    return {
      status: dispatchRes.queued ? 202 : 200,
      body: {
        ok: true,
        action: 'start',
        message: `Scheduler started (${limitDesc}): ${sched.objective}`,
        scheduler: sched,
        ...dispatchRes,
      },
    };
  }

  function clearParkedLeadTurns(lead, reason, workerId = null) {
    const queue = lead.queue || [];
    const remaining = queue.filter((item) => !item.wait || (workerId && item.wait.workerId !== workerId));
    if (remaining.length === queue.length) return false;
    if (!commitLeadQueues([[lead, remaining]], { stopReason: reason })) return null;
    scheduleLeadQueue(lead);
    return true;
  }

  async function interruptLead(lead, reason = 'Interrupted by operator', { silent = false, restart = false, cause = 'operator', activeOnly = false } = {}) {
    // An operator stop or delete ends the lead's twin cycle; a hub restart does not (the turns resume after it).
    if (!restart && (cause === 'operator' || cause === 'lead_deleted')) stopTwinCycle(lead);
    const run = activeRuns.get(lead.id) || null;
    const cancelledWait = restart || activeOnly || cause === 'stall' ? false : clearParkedLeadTurns(lead, reason);
    if (cancelledWait === null) return { saveFailed: true };
    let interrupted = cancelledWait;
    let killedPid = null;
    let remoteStop = null;

    if (run?.settling || run?.cancelled) {
      if (!restart) run.providerHookCancelled = true;
      await closeLeadDriver(run);
      return { interrupted, killedPid, remoteStop };
    }

    if (run) {
      interrupted = true;
      run.cancelled = true;
      run.cancelRetryWait?.();
      if (!restart) {
        // Publish the stop before waiting for driver cleanup. Shutdown must not
        // convert an explicitly stopped turn into an automatic retry.
        run.captureUsage?.();
        markLeadTurnInterrupted(run.assistantMsg, run.workerObj, reason, run.turnMessages);
        if (run.browserSignIn && lead.signInWorkflow?.id === run.browserSignIn) lead.signInWorkflow.phase = 'paused';
        delete lead.inflight;
        lead.status = 'ready';
        if (!store.saveSync(state)) saveState();
      }
      run.workerRunToken = null;
      run.deadline?.close();
      for (const t of run.timers) clearTimeout(t);
      run.timers.clear();
      if (run.driver) {
        approvalBroker.expireDriver(run.driver, 'turn-interrupted');
        const pid = typeof run.driver.getPid === 'function' ? run.driver.getPid() : null;
        if (Number.isSafeInteger(pid) && pid > 0) killedPid = pid;
        const stopRes = await closeLeadDriver(run);
        remoteStop = stopRes?.remoteStop || null;
        retainLeadRemoteStop(lead, run.turn, stopRes);
        if (activeRuns.get(lead.id) !== run) return { interrupted: false, killedPid: null, remoteStop: null };
      }
      if (restart) markLeadTurnInterrupted(run.assistantMsg, run.workerObj, reason, run.turnMessages);
      if (remoteStop) run.workerObj?.logs.push(`[interrupt] Remote cleanup: ${remoteStop.result}`);
      clearLeadRun(lead.id, run);
    }

    if (!restart && lead.inflight) {
      delete lead.inflight;
      interrupted = true;
    }
    if (!restart && lead.status === 'waiting-for-sign-in') {
      interrupted = true;
      lead.status = 'ready';
      if (lead.signInWorkflow?.phase === 'waiting') lead.signInWorkflow = null;
      const lastMsg = Array.isArray(lead.messages) && lead.messages.length ? lead.messages[lead.messages.length - 1] : null;
      if (lastMsg?.role === 'assistant' && lastMsg.turnStatus === 'waiting-for-sign-in') {
        lastMsg.turnStatus = 'interrupted';
        if (lastMsg.contract?.status === 'waiting-for-sign-in') lastMsg.contract.status = 'interrupted';
      }
      for (const w of lead.workers || []) {
        if (w.status === 'waiting-for-sign-in') w.status = 'stopped';
      }
    } else if (lead.status === 'working') {
      interrupted = true;
      lead.status = 'ready';
    }

    if (!restart && cause !== 'stall' && cause !== 'goal_cleared' && cause !== 'goal_paused' && cause !== 'scheduler_stopped' && cause !== 'scheduler_paused' && cause !== 'steer') {
      if (lead.goal?.status === 'active') {
        lead.goal.status = 'paused';
        lead.goal.updatedAt = nowIso();
        lead.goal.lastCheckNote = 'Paused when turn was interrupted. Run /goal resume to continue.';
        stripLeadQueuedKind(lead, (item) => item.opts?.goalTurn?.goalId === lead.goal.id);
      }
      if (lead.loop?.status === 'active') {
        lead.loop.status = 'paused';
        lead.loop.updatedAt = nowIso();
        lead.loop.lastNote = 'Paused when turn was interrupted. Run /loop resume or /loop stop.';
        clearLeadLoopTimer(lead.id);
        stripLeadQueuedKind(lead, (item) => item.opts?.loopRun?.loopId === lead.loop.id);
      }
      if (lead.scheduler?.status === 'active') {
        lead.scheduler.status = 'paused';
        lead.scheduler.updatedAt = nowIso();
        lead.scheduler.nextWakeAt = null;
        lead.scheduler.lastNote = 'Paused when turn was interrupted. Run /scheduler resume or /scheduler stop.';
        clearLeadSchedulerTimer(lead.id);
        stripLeadQueuedKind(lead, (item) => item.opts?.schedulerRun?.schedulerId === lead.scheduler.id);
      }
    }
    if (cause === 'lead_deleted') {
      clearLeadLoopTimer(lead.id);
      clearLeadSchedulerTimer(lead.id);
      delete lead.goal;
      delete lead.loop;
      delete lead.scheduler;
    }

    if (interrupted) {
      store.appendEvent({
        type: 'lead_interrupted',
        leadId: lead.id,
        provider: run?.assistantMsg?.provider || lead.provider,
        turnId: run?.assistantMsg?.id,
        reason: restart ? 'shutdown' : cause,
        ...(restart ? { restartReconciled: true } : {}),
        killedPid,
        remoteStop,
        detail: reason,
      });
    }
    if (interrupted && !silent) {
      addBoardActivity({
        id: `b_${crypto.randomBytes(3).toString('hex')}`,
        at: nowIso(),
        author: lead.id,
        provider: lead.provider,
        tag: 'INTERRUPT',
        text: `Interrupted active turn on "${lead.name}" (${reason}).`,
      });
      trimBoard();
      if (!finishLeadTurn(lead, { durable: true })) {
        await store.flush();
        if (!store.getHealth().healthy) return { saveFailed: true };
      }
    }

    return { interrupted, killedPid, remoteStop };
  }

  function expandLocalPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const trimmed = rawPath.trim();
    const expanded = trimmed === '~'
      ? os.homedir()
      : ((trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
          ? path.join(os.homedir(), trimmed.slice(2))
          : trimmed);
    try {
      const real = resolveRealPathOrAncestor(expanded);
      if (fs.existsSync(real) && fs.statSync(real).isDirectory()) return real;
      return null;
    } catch {
      return null;
    }
  }

  function spawnGitProbe(command, args, spawnOptions) {
    const child = spawnLocalCommand(command, args, spawnOptions);
    // A timed-out read returns while its process tree is still terminating.
    // On Windows that process can keep the workspace directory open until close.
    const closed = new Promise(resolve => child.once('close', resolve));
    pendingGitCloses.add(closed);
    closed.then(() => pendingGitCloses.delete(closed));
    return child;
  }

  async function readGitDiffs(realDir, timeoutMs) {
    const scan = options.getGitDiffs || getGitDiffs;
    return scan(realDir, {
      timeoutMs, signal: gitProbeController.signal, spawnImpl: spawnGitProbe,
    });
  }

  function workspaceGitDiffs(realDir, force) {
    const previous = gitDiffCache.get(realDir);
    if (!force && previous && Date.now() < previous.expiresAt) return previous.read;

    // Leads can share a workspace. State reads share its in-flight scan, while
    // an explicit Git operation needs a fresh scan after any earlier one.
    const priorScan = previous?.expiresAt === Infinity ? previous.read.catch(() => {}) : Promise.resolve();
    const entry = { expiresAt: Infinity, read: priorScan.then(() => readGitDiffs(realDir, 3000)) };
    gitDiffCache.set(realDir, entry);
    entry.read.then(() => {
      entry.expiresAt = Date.now() + GIT_CACHE_TTL_MS;
    }, () => {
      if (gitDiffCache.get(realDir) === entry) gitDiffCache.delete(realDir);
    });
    return entry.read;
  }

  async function refreshLeadGitState(lead, { force = false } = {}) {
    if (!lead || !lead.workspace) return false;
    if (scopedWorkspace(state.workspaces.find(ws => ws.id === lead.workspaceId))) {
      lead.isGitRepo = false;
      lead.diffs = [];
      return false;
    }
    if ((lead.computerId || LOCAL_COMPUTER_ID) !== LOCAL_COMPUTER_ID) {
      lead.isGitRepo = false;
      lead.diffs = [];
      lead.remoteDiskNotice = 'Git diffs, worktrees, and PR staging are not available for leads on another computer yet.';
      return false;
    }
    delete lead.remoteDiskNotice;
    const realDir = expandLocalPath(lead.workspace);
    if (!realDir) {
      lead.isGitRepo = false;
      return false;
    }

    const workspace = lead.workspace;
    const ownerState = state;
    const result = await workspaceGitDiffs(realDir, force);
    if (closing || state !== ownerState || lead.workspace !== workspace ||
        (lead.computerId || LOCAL_COMPUTER_ID) !== LOCAL_COMPUTER_ID) return false;

    if (result && result.isGitRepo) {
      lead.isGitRepo = true;
      if (result.branch) lead.branch = result.branch;
      lead.diffs = result.diffs;
      lead.gitExcludedCredentialsCount = Array.isArray(result.excludedCredentials)
        ? result.excludedCredentials.length
        : 0;
      const linkedWs = (state.workspaces || []).find(
        (ws) => ws.id === lead.workspaceId && (ws.computerId === (lead.computerId || 'local') && ws.path === lead.workspace)
      );
      if (linkedWs) {
        linkedWs.isGitRepo = true;
        if (result.branch) linkedWs.gitBranch = result.branch;
      }
      return true;
    }

    lead.isGitRepo = false;
    return false;
  }

  function scheduleGitRefresh() {
    if (closing || backgroundGitRefresh || Date.now() < nextGitRefreshAt) return;
    // The first snapshot can use the last known diffs. Publish the refreshed
    // snapshot over the normal event stream once repository inspection finishes.
    backgroundGitRefresh = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      if (closing) return;
      await Promise.all(state.leads.map((lead) => refreshLeadGitState(lead).catch(() => false)));
      if (!closing && sseClients.size) broadcast('state');
    }).finally(() => {
      nextGitRefreshAt = Date.now() + GIT_CACHE_TTL_MS;
      backgroundGitRefresh = null;
    });
  }

  const teciApiProbe = {
    reachable: null,
    checkedAt: null,
    lastLatencyMs: null,
    backendStatus: null,
  };
  let reachableByoUrl = '';
  let byoProbeGeneration = 0;

  function enabledByoUrl() {
    return teloginsStore.isByoLocalEnabled() ? teloginsStore.getByoLocalUrl().trim().replace(/\/+$/, '') : '';
  }

  function byoLocalReachable() {
    return Boolean(reachableByoUrl) && reachableByoUrl === enabledByoUrl();
  }

  function trackByoProbe(url) {
    // An unsaved address can be tested without altering the active provider's status.
    const generation = url && enabledByoUrl() === url ? ++byoProbeGeneration : null;
    return probe => {
      if (generation === byoProbeGeneration && !closing && enabledByoUrl() === url) {
        reachableByoUrl = probe.reachable ? url : '';
      }
    };
  }

  const healthLifetime = new AbortController();
  const apiClient = createTeciApiClient({
    healthSignal: healthLifetime.signal,
    getApiUrl: () => teloginsStore.getApiUrl(),
    localLlmUrl,
    getApiKey: () => teloginsStore.getEffectiveApiKey(),
    getOffloadMode: () => state.offloadPolicy?.mode || 'auto',
    isTeciApiEnabled: () => teloginsStore.isTeciApiEnabled(),
    isTeciApiReachable: () => teciApiProbe.reachable,
    onRemoteHealth: (h) => {
      if (!h) return;
      if (typeof h.reachable === 'boolean') teciApiProbe.reachable = h.reachable;
      if (h.checkedAt) teciApiProbe.checkedAt = h.checkedAt;
      if (typeof h.lastLatencyMs === 'number') teciApiProbe.lastLatencyMs = h.lastLatencyMs;
      if (h.backendStatus !== undefined && h.backendStatus !== null) teciApiProbe.backendStatus = h.backendStatus;
    },
  });

  function getLeadProviderMeta(lead) {
    if (lead && lead.provider === 'custom') {
      const customList = teloginsStore.getPublicCustomProviders();
      const cp = customList.find((c) => c.id === lead.customProviderId) || null;
      const protocol = cp
        ? (cp.kind === 'custom-cli' ? `cli:${cp.command}` : `${cp.protocol}-api`)
        : 'custom';
      return {
        id: 'custom',
        customProviderId: cp?.id || lead.customProviderId || null,
        name: cp?.label || lead.customProviderLabel || 'Custom Agent',
        short: cp?.kind === 'custom-cli' ? 'CLI' : 'API',
        protocol,
        model: lead.model || cp?.model || 'custom-model',
        color: '#a78bfa',
        connected: cp ? Boolean(cp.enabled) : false,
        customProvider: cp,
      };
    }
    return state.providers[lead?.provider] || PROVIDERS[lead?.provider] || PROVIDERS.antigravity;
  }

  function syncProvidersFromTelogins() {
    if (!state.providers) state.providers = structuredClone(instanceProviders);
    for (const key of Object.keys(state.providers)) {
      if (!instanceProviders[key]) delete state.providers[key];
    }
    const liveOnly = state.execMode === 'live-cli';
    for (const key of Object.keys(instanceProviders)) {
      if (!state.providers[key]) state.providers[key] = structuredClone(instanceProviders[key]);
      state.providers[key].models = structuredClone(instanceProviders[key].models);
      state.providers[key].model = instanceProviders[key].model;
      state.providers[key].connected = teloginsStore.isProviderEnabled(key);
      state.providers[key].quotaRemainingPct = teloginsStore.providerQuotaRemainingPct(key, {
        liveOnly,
        fallback: instanceProviders[key].quotaRemainingPct,
      });
    }
    for (const lead of state.leads || []) {
      ensureLeadFields(lead);
    }
    if (state.offloadPolicy) {
      state.offloadPolicy.apiEndpoint = teloginsStore.getApiUrl();
      state.offloadPolicy.localEndpoint = localLlmUrl;
    }
  }

  function ensureRealMetrics(nowMs = Date.now()) {
    if (!state.offloadPolicy || typeof state.offloadPolicy !== 'object') {
      state.offloadPolicy = makeFreshState().offloadPolicy;
    }
    if (!state.offloadPolicy.metrics || state.offloadPolicy.metrics.measured !== true) {
      state.offloadPolicy.metrics = migrateOffloadMetrics(state.offloadPolicy.metrics, utcDayKey(nowMs));
    }
    const m = state.offloadPolicy.metrics;
    const today = utcDayKey(nowMs);
    const rolledOver = rollDailyCounters(m, today);
    m.totalContracts = Math.max(0, Number(m.totalContracts) || 0);
    m.offloadedContracts = Math.max(0, Number(m.offloadedContracts) || 0);
    m.frontierContracts = Math.max(0, Number(m.frontierContracts) || 0);
    m.teciTokensIn = Math.max(0, Number(m.teciTokensIn) || 0);
    m.teciTokensOut = Math.max(0, Number(m.teciTokensOut) || 0);
    m.frontierTokensTotal = Math.max(0, Number(m.frontierTokensTotal) || 0);
    m.frontierTokensSavedK = Math.max(0, Number(m.frontierTokensSavedK) || 0);
    m.frontierTokensSavedM = Math.max(0, Number(m.frontierTokensSavedM) || 0);
    m.dollarsSavedToday = Math.max(0, Number(m.dollarsSavedToday) || 0);
    m.liveTeciCalls = Math.max(0, Number(m.liveTeciCalls) || 0);
    m.liveTeciHits = Math.max(0, Number(m.liveTeciHits) || 0);
    m.fallbackCalls = Math.max(0, Number(m.fallbackCalls) || 0);
    m.assistCalls = Math.max(0, Number(m.assistCalls) || 0);
    m.contextDigestCalls = Math.max(0, Number(m.contextDigestCalls) || 0);
    m.todayContextDigestCalls = Math.max(0, Number(m.todayContextDigestCalls) || 0);
    m.contextDigestTokensSaved = Math.max(0, Number(m.contextDigestTokensSaved) || 0);
    m.todayContextDigestTokensSaved = Math.max(0, Number(m.todayContextDigestTokensSaved) || 0);
    m.workflowSubtasksOffloaded = Math.max(0, Number(m.workflowSubtasksOffloaded) || 0);
    m.todayWorkflowSubtasksOffloaded = Math.max(0, Number(m.todayWorkflowSubtasksOffloaded) || 0);
    m.workflowSubtasksFallback = Math.max(0, Number(m.workflowSubtasksFallback) || 0);
    m.todayWorkflowSubtasksFallback = Math.max(0, Number(m.todayWorkflowSubtasksFallback) || 0);
    m.effortDowngrades = Math.max(0, Number(m.effortDowngrades) || 0);
    m.todayEffortDowngrades = Math.max(0, Number(m.todayEffortDowngrades) || 0);
    const savCliTok = Math.max(
      0,
      Number(state.savings?.totalCliTokens) || ((Number(state.savings?.cliTokensIn) || 0) + (Number(state.savings?.cliTokensOut) || 0)),
    );
    if (!rolledOver && m.todayTotalContracts === undefined) {
      m.todayTotalContracts = m.totalContracts;
      m.todayOffloadedContracts = m.offloadedContracts;
      m.todayFrontierContracts = m.frontierContracts;
      m.todayTeciTokensIn = m.teciTokensIn;
      m.todayTeciTokensOut = m.teciTokensOut;
      m.todayTeciTokens = m.teciTokensIn + m.teciTokensOut;
      m.todayFrontierTokens = m.frontierTokensTotal;
      m.todayCliStreamTokens = 0;
      m.todayAssistCalls = m.assistCalls;
    }
    m.todayTotalContracts = Math.max(0, Number(m.todayTotalContracts) || 0);
    m.todayOffloadedContracts = Math.max(0, Number(m.todayOffloadedContracts) || 0);
    m.todayFrontierContracts = Math.max(0, Number(m.todayFrontierContracts) || 0);
    m.todayTeciTokensIn = Math.max(0, Number(m.todayTeciTokensIn ?? m.teciTokensIn) || 0);
    m.todayTeciTokensOut = Math.max(0, Number(m.todayTeciTokensOut ?? m.teciTokensOut) || 0);
    m.todayTeciTokens = Math.max(0, Number(m.todayTeciTokens) || (m.todayTeciTokensIn + m.todayTeciTokensOut));
    m.todayFrontierTokens = Math.max(0, Number(m.todayFrontierTokens) || 0);
    m.todayCliStreamTokens = Math.max(0, Number(m.todayCliStreamTokens) || 0);
    m.todayAssistCalls = Math.max(0, Number(m.todayAssistCalls) || 0);
    m.todayFrontierUsdSpent = Math.max(0, Number(m.todayFrontierUsdSpent) || 0);
    m.todayCliStreamUsd = Math.max(0, Number(m.todayCliStreamUsd) || 0);
    m.frontierUsdSpentTotal = Math.max(0, Number(m.frontierUsdSpentTotal) || 0);
    m.dollarsSavedTotal = Math.max(0, Number(m.dollarsSavedTotal ?? m.dollarsSavedToday) || 0);

    // One-time v2 accuracy migration for existing live-cli states upgraded from flat $9/1M & cumulative agy seeding:
    // re-values today's real TECI tokens by each live lead's actual frontier model and reconstructs
    // de-duplicated frontier USD spend so % and $ are accurate immediately on boot.
    if (Number(m.metricsSchemaVersion || 0) < 2) {
      m.metricsSchemaVersion = 2;
      if (!rolledOver && state.execMode === 'live-cli' && (m.todayTeciTokens > 0 || m.totalContracts > 0)) {
        const leadsArr = Array.isArray(state.leads) ? state.leads : [];
        let revalSavedUsd = 0;
        let attributedIn = 0;
        let attributedOut = 0;
        let dedupSpentUsd = 0;
        let dedupFrontierTok = 0;
        for (const l of leadsArr) {
          const ai = Math.max(0, Number(l?.apiTokensIn) || 0);
          const ao = Math.max(0, Number(l?.apiTokensOut) || 0);
          if (ai + ao > 0) {
            revalSavedUsd += estimateFrontierUsd({ lead: l, inputTokens: ai, outputTokens: ao, teciPricePerM: state.offloadPolicy?.apiPricePerMillionUsd ?? 0 });
            attributedIn += ai;
            attributedOut += ao;
          }
          // Reconstruct de-duplicated frontier usage from lead-history when present
          let lIn = 0;
          let lOut = 0;
          let lCached = 0;
          const hist = typeof store?.readLeadHistory === 'function' ? store.readLeadHistory(l.id) : null;
          const hMsgs = Array.isArray(hist?.messages) ? hist.messages : [];
          let prevAgyOut = 0;
          let prevAgyCached = 0;
          for (const msg of hMsgs) {
            if (!msg?.usage) continue;
            let uIn = Math.max(0, Number(msg.usage.inputTokens) || 0);
            let uOut = Math.max(0, Number(msg.usage.outputTokens) || 0);
            let uC = Math.max(0, Number(msg.usage.cachedTokens) || 0);
            if (l.provider === 'antigravity' && uIn === 0) {
              if (uOut >= prevAgyOut && uC >= prevAgyCached && (prevAgyOut > 0 || prevAgyCached > 0)) {
                const dOut = uOut - prevAgyOut;
                const dC = uC - prevAgyCached;
                prevAgyOut = uOut;
                prevAgyCached = uC;
                uOut = dOut;
                uC = dC;
              } else {
                prevAgyOut = uOut;
                prevAgyCached = uC;
              }
            }
            lIn += uIn;
            lOut += uOut;
            lCached += uC;
          }
          if (lIn + lOut + lCached === 0) {
            lIn = Math.max(0, Number(l?.cliTokensIn) || 0);
            lOut = Math.max(0, Number(l?.cliTokensOut) || 0);
          }
          dedupFrontierTok += lIn + lOut;
          dedupSpentUsd += estimateFrontierUsd({ lead: l, inputTokens: lIn, outputTokens: lOut, cachedTokens: lCached });
        }
        const remIn = Math.max(0, m.todayTeciTokensIn - attributedIn);
        const remOut = Math.max(0, m.todayTeciTokensOut - attributedOut);
        if (remIn + remOut > 0) {
          revalSavedUsd += estimateFrontierUsd({ inputTokens: remIn, outputTokens: remOut, teciPricePerM: state.offloadPolicy?.apiPricePerMillionUsd ?? 0 });
        }
        if (revalSavedUsd > 0) {
          m.dollarsSavedToday = Number(revalSavedUsd.toFixed(4));
          m.dollarsSavedTotal = Math.max(m.dollarsSavedTotal, m.dollarsSavedToday);
        }
        if (dedupSpentUsd > 0) {
          m.todayFrontierUsdSpent = Number(dedupSpentUsd.toFixed(4));
          m.todayCliStreamUsd = m.todayFrontierUsdSpent;
          m.frontierUsdSpentTotal = Math.max(m.frontierUsdSpentTotal, m.todayFrontierUsdSpent);
          m.todayFrontierTokens = Math.max(dedupFrontierTok, m.frontierTokensTotal);
          m.todayCliStreamTokens = dedupFrontierTok;
        }
      }
    }

    m.offloadPct = m.totalContracts > 0 ? Number(((m.offloadedContracts / m.totalContracts) * 100).toFixed(1)) : 0;
    m.todayOffloadPct = m.todayTotalContracts > 0 ? Number(((m.todayOffloadedContracts / m.todayTotalContracts) * 100).toFixed(1)) : 0;
    recomputeQuotaMultiplier(m);
    if (!Number.isFinite(Number(m.quotaMultiplierX)) || Number(m.quotaMultiplierX) < 1) {
      m.quotaMultiplierX = 1;
    }
    return m;
  }

  function ensureSavingsObject() {
    const m = ensureRealMetrics();
    if (!state.savings || typeof state.savings !== 'object') {
      state.savings = {
        savedUsd: 0,
        apiTokensIn: 0,
        apiTokensOut: 0,
        cliTokensIn: 0,
        cliTokensOut: 0,
        totalCliTokens: 0,
        totalApiTokens: 0,
        totalTokens: 0,
      };
    }
    state.savings.savedUsd = m.dollarsSavedToday;
    state.savings.apiTokensIn = Math.max(0, Number(state.savings.apiTokensIn) || 0);
    state.savings.apiTokensOut = Math.max(0, Number(state.savings.apiTokensOut) || 0);
    state.savings.cliTokensIn = Math.max(0, Number(state.savings.cliTokensIn) || 0);
    state.savings.cliTokensOut = Math.max(0, Number(state.savings.cliTokensOut) || 0);
    state.savings.totalApiTokens = state.savings.apiTokensIn + state.savings.apiTokensOut;
    state.savings.totalCliTokens = state.savings.cliTokensIn + state.savings.cliTokensOut;
    state.savings.totalTokens = state.savings.totalApiTokens + state.savings.totalCliTokens;
    return state.savings;
  }

  function bumpTaskClassCounter(taskClassId, latencyMs = null) {
    if (!taskClassId || !Array.isArray(state.offloadPolicy?.taskClasses)) return;
    const tc = state.offloadPolicy.taskClasses.find((c) => c && c.id === taskClassId);
    if (!tc) return;
    const prevN = Math.max(0, Number(tc.n) || 0);
    tc.n = prevN + 1;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs > 0) {
      tc.avgLatencyMs = prevN > 0 && typeof tc.avgLatencyMs === 'number'
        ? Math.round(((tc.avgLatencyMs * prevN) + latencyMs) / (prevN + 1))
        : Math.round(latencyMs);
    }
  }

  function recomputeQuotaMultiplier(m) {
    return recomputeQuotaMultiplierMeter(m);
  }

  /**
   * Strict REAL measured savings accounting — NEVER called for simulated preview turns.
   */
  function recordRealOffloadOutcome({
    lead = null,
    offloaded = false,
    fallback = false,
    isAssist = false,
    isContextDigest = false,
    isWorkflowSubtask = false,
    effortDowngraded = false,
    contextTokensSaved = 0,
    teciUsage = null,
    cliUsage = null,
    taskClass = null,
    latencyMs = null,
  } = {}) {
    if (state.execMode !== 'live-cli') return ensureRealMetrics();
    const m = ensureRealMetrics();
    const measuredAt = nowIso();

    if (fallback) {
      m.liveTeciCalls += 1;
      m.fallbackCalls += 1;
      if (isWorkflowSubtask) {
        m.workflowSubtasksFallback = (Number(m.workflowSubtasksFallback) || 0) + 1;
        m.todayWorkflowSubtasksFallback = (Number(m.todayWorkflowSubtasksFallback) || 0) + 1;
      }
      m.lastMeasuredAt = measuredAt;
      ensureSavingsObject();
      saveState();
      return m;
    }

    if (offloaded) {
      const { inTok, outTok, totalTok } = extractUsageTokens(teciUsage);
      const digestSaved = isContextDigest ? Math.max(0, Math.round(Number(contextTokensSaved) || 0)) : 0;
      m.totalContracts += 1;
      m.offloadedContracts += 1;
      m.todayTotalContracts += 1;
      m.todayOffloadedContracts += 1;
      if (isAssist) {
        m.assistCalls += 1;
        m.todayAssistCalls += 1;
      }
      if (isContextDigest && digestSaved > 0) {
        m.contextDigestCalls = (Number(m.contextDigestCalls) || 0) + 1;
        m.todayContextDigestCalls = (Number(m.todayContextDigestCalls) || 0) + 1;
        m.contextDigestTokensSaved = (Number(m.contextDigestTokensSaved) || 0) + digestSaved;
        m.todayContextDigestTokensSaved = (Number(m.todayContextDigestTokensSaved) || 0) + digestSaved;
      }
      if (isWorkflowSubtask) {
        m.workflowSubtasksOffloaded = (Number(m.workflowSubtasksOffloaded) || 0) + 1;
        m.todayWorkflowSubtasksOffloaded = (Number(m.todayWorkflowSubtasksOffloaded) || 0) + 1;
      }
      if (effortDowngraded) {
        m.effortDowngrades = (Number(m.effortDowngrades) || 0) + 1;
        m.todayEffortDowngrades = (Number(m.todayEffortDowngrades) || 0) + 1;
      }
      m.liveTeciCalls += 1;
      m.liveTeciHits += 1;
      m.teciTokensIn += inTok;
      m.teciTokensOut += outTok;
      m.todayTeciTokensIn = (Number(m.todayTeciTokensIn) || 0) + inTok;
      m.todayTeciTokensOut = (Number(m.todayTeciTokensOut) || 0) + outTok;

      // For context-digest calls, frontier strictly avoids `digestSaved` INPUT tokens (no double-counting).
      const savedTokens = (isContextDigest && digestSaved > 0) ? digestSaved : totalTok;
      m.todayTeciTokens += savedTokens;
      m.frontierTokensSavedK = Number((m.frontierTokensSavedK + savedTokens / 1000).toFixed(3));
      m.frontierTokensSavedM = Number((m.frontierTokensSavedK / 1000).toFixed(4));

      const teciRate = Number(state.offloadPolicy?.apiPricePerMillionUsd ?? 0);
      const deltaUsd = (isContextDigest && digestSaved > 0)
        ? estimateFrontierUsd({
            lead,
            inputTokens: digestSaved,
            outputTokens: 0,
            totalTokens: digestSaved,
            teciPricePerM: teciRate,
          })
        : estimateFrontierUsd({
            lead,
            inputTokens: inTok,
            outputTokens: outTok,
            totalTokens: savedTokens,
            teciPricePerM: teciRate,
          });
      m.dollarsSavedToday = Number((m.dollarsSavedToday + deltaUsd).toFixed(4));
      m.dollarsSavedTotal = Number(((Number(m.dollarsSavedTotal) || 0) + deltaUsd).toFixed(4));
      m.offloadPct = m.totalContracts > 0 ? Number(((m.offloadedContracts / m.totalContracts) * 100).toFixed(1)) : 0;
      m.todayOffloadPct = m.todayTotalContracts > 0 ? Number(((m.todayOffloadedContracts / m.todayTotalContracts) * 100).toFixed(1)) : 0;
      if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs > 0) {
        const prevHits = Math.max(0, (Number(m.liveTeciHits) || 1) - 1);
        m.lastApiLatencyMs = Math.round(latencyMs);
        m.avgApiLatencyMs = prevHits > 0 && typeof m.avgApiLatencyMs === 'number'
          ? Math.round(((m.avgApiLatencyMs * prevHits) + latencyMs) / (prevHits + 1))
          : Math.round(latencyMs);
      }
      recomputeQuotaMultiplier(m);
      m.lastMeasuredAt = measuredAt;

      if (inTok > 0 || outTok > 0) {
        recordTokenUsage({ lead, isCli: false, inputTokens: inTok, outputTokens: outTok });
      }
      if (lead) {
        if (!isAssist) {
          lead.totalTurns = (Number(lead.totalTurns) || 0) + 1;
          lead.offloadedTurns = (Number(lead.offloadedTurns) || 0) + 1;
          lead.offloadPct = Math.round((lead.offloadedTurns / lead.totalTurns) * 100);
        }
        lead.tokensSavedK = Number(((Number(lead.tokensSavedK) || 0) + savedTokens / 1000).toFixed(3));
      }
      // Record real sleepSavedK on sleeping frontier units + relax local auto escalation drift
      if (savedTokens > 0 && Array.isArray(state.activationLayer?.units)) {
        const sleepingFrontier = state.activationLayer.units.filter(
          (u) => (u.kind === 'frontier' || u.kind === 'local-cli') && u.state === 'SLEEP'
        );
        if (sleepingFrontier.length > 0) {
          const shareK = Number(((savedTokens / 1000) / sleepingFrontier.length).toFixed(3));
          for (const u of sleepingFrontier) {
            u.sleepSavedK = Number(((Number(u.sleepSavedK) || 0) + shareK).toFixed(3));
          }
        }
      }
      apiClient.recordTeciVerifiedSuccess(state.activationLayer);
      recomputeTxLayer();
      bumpTaskClassCounter(taskClass, latencyMs);
      ensureSavingsObject();
      saveState();
      return m;
    }

    // Real frontier CLI / direct turn
    const { inTok: cliIn, outTok: cliOut, cachedTok: cliCached, totalTok } = extractUsageTokens(cliUsage);
    const cliUsd = estimateFrontierUsd({
      lead,
      inputTokens: cliIn,
      outputTokens: cliOut,
      cachedTokens: cliCached,
      totalTokens: totalTok,
    });
    m.totalContracts += 1;
    m.frontierContracts += 1;
    m.todayTotalContracts += 1;
    m.todayFrontierContracts += 1;
    m.frontierTokensTotal += totalTok;
    m.todayFrontierTokens += totalTok;
    m.frontierUsdSpentTotal = Number(((Number(m.frontierUsdSpentTotal) || 0) + cliUsd).toFixed(4));
    m.todayFrontierUsdSpent = Number(((Number(m.todayFrontierUsdSpent) || 0) + cliUsd).toFixed(4));
    m.offloadPct = m.totalContracts > 0 ? Number(((m.offloadedContracts / m.totalContracts) * 100).toFixed(1)) : 0;
    m.todayOffloadPct = m.todayTotalContracts > 0 ? Number(((m.todayOffloadedContracts / m.todayTotalContracts) * 100).toFixed(1)) : 0;
    recomputeQuotaMultiplier(m);
    m.lastMeasuredAt = measuredAt;

    if (lead) {
      lead.totalTurns = (Number(lead.totalTurns) || 0) + 1;
      lead.offloadPct = lead.totalTurns > 0
        ? Math.round(((Number(lead.offloadedTurns) || 0) / lead.totalTurns) * 100)
        : 0;
    }
    bumpTaskClassCounter(taskClass, latencyMs);
    ensureSavingsObject();
    saveState();
    return m;
  }

  function recordTokenUsage({ lead, isCli = false, inputTokens = 0, outputTokens = 0, cachedTokens = 0, provider = null } = {}) {
    const inTok = Math.max(0, Math.round(Number(inputTokens) || 0));
    const outTok = Math.max(0, Math.round(Number(outputTokens) || 0));
    const cachedTok = Math.max(0, Math.round(Number(cachedTokens) || 0));
    const delta = inTok + outTok;
    if (delta <= 0 && cachedTok <= 0) return;
    const sav = ensureSavingsObject();
    if (isCli) {
      sav.cliTokensIn += inTok;
      sav.cliTokensOut += outTok;
      if (state.execMode === 'live-cli') {
        const m = ensureRealMetrics();
        m.todayCliStreamTokens = (Number(m.todayCliStreamTokens) || 0) + delta;
        const deltaUsd = estimateFrontierUsd({
          lead,
          provider: provider || lead?.provider,
          inputTokens: inTok,
          outputTokens: outTok,
          cachedTokens: cachedTok,
        });
        m.todayCliStreamUsd = Number(((Number(m.todayCliStreamUsd) || 0) + deltaUsd).toFixed(4));
        recomputeQuotaMultiplier(m);
      }
    } else {
      sav.apiTokensIn += inTok;
      sav.apiTokensOut += outTok;
    }
    ensureSavingsObject();
    if (lead) {
      lead.tokensUsed = (Number(lead.tokensUsed) || 0) + delta;
      if (isCli) {
        lead.cliTokensIn = (Number(lead.cliTokensIn) || 0) + inTok;
        lead.cliTokensOut = (Number(lead.cliTokensOut) || 0) + outTok;
      } else {
        lead.apiTokensIn = (Number(lead.apiTokensIn) || 0) + inTok;
        lead.apiTokensOut = (Number(lead.apiTokensOut) || 0) + outTok;
      }
    }
  }

  function recordCliUsage(lead, usage, provider = lead?.provider) {
    if (!usage || typeof usage !== 'object') return;
    const isCli = provider !== 'teci' && provider !== 'ollama';
    recordTokenUsage({
      lead,
      provider,
      isCli,
      inputTokens: usage.inputTokens || 0,
      outputTokens: usage.outputTokens || 0,
      cachedTokens: usage.cachedTokens || 0,
    });
  }

  function leadAttemptUsage(lead, reply, driver) {
    const accounted = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    // Antigravity (`agy --conversation`) reports cumulative conversation totals on resumed turns;
    // subtract the prior high-water mark for the same threadId so turns never double-count O(N^2).
    const isAgy = driver?.provider === 'antigravity';
    const initialTid = lead?.threadId || lead?.cliSession?.threadId || null;
    const prevAgy = (isAgy && initialTid && lead?.agyCumulativeUsage?.threadId === initialTid)
      ? { ...lead.agyCumulativeUsage }
      : null;
    let agySubtracted = false;
    return () => {
      const reported = driver.getUsage();
      const delta = {};
      for (const key of Object.keys(accounted)) {
        delta[key] = Number.isFinite(reported[key]) ? Math.max(0, reported[key] - accounted[key]) : 0;
        accounted[key] += delta[key];
      }
      if (!Object.values(delta).some(Boolean)) return false;
      if (isAgy && lead) {
        const curTid = lead.threadId || lead?.cliSession?.threadId || initialTid || null;
        if (!agySubtracted && prevAgy && curTid === prevAgy.threadId) {
          const looksCumulative = (prevAgy.outputTokens > 0 || prevAgy.cachedTokens > 0)
            && accounted.outputTokens >= prevAgy.outputTokens
            && accounted.cachedTokens >= prevAgy.cachedTokens;
          if (looksCumulative) {
            delta.inputTokens = Math.max(0, delta.inputTokens - (prevAgy.inputTokens || 0));
            delta.outputTokens = Math.max(0, delta.outputTokens - (prevAgy.outputTokens || 0));
            delta.cachedTokens = Math.max(0, delta.cachedTokens - (prevAgy.cachedTokens || 0));
            agySubtracted = true;
          }
        }
        if (curTid) {
          const sameTid = prevAgy && curTid === prevAgy.threadId;
          lead.agyCumulativeUsage = {
            threadId: curTid,
            inputTokens: sameTid ? Math.max(prevAgy.inputTokens || 0, accounted.inputTokens) : accounted.inputTokens,
            outputTokens: sameTid ? Math.max(prevAgy.outputTokens || 0, accounted.outputTokens) : accounted.outputTokens,
            cachedTokens: sameTid ? Math.max(prevAgy.cachedTokens || 0, accounted.cachedTokens) : accounted.cachedTokens,
          };
        }
        if (!Object.values(delta).some(Boolean)) return false;
      }
      const targetReply = typeof reply === 'function' ? reply() : reply;
      if (targetReply) addReplyUsage(targetReply, delta);
      recordCliUsage(lead, delta, driver.provider);
      return true;
    };
  }

  function addReplyUsage(reply, usage) {
    if (!(usage?.inputTokens || usage?.outputTokens || usage?.cachedTokens)) return;
    const total = reply.usage ||= { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    for (const key of ['inputTokens', 'outputTokens', 'cachedTokens']) total[key] += usage[key] || 0;
  }

  function recordObservedMetrics(lead, confirmed) {
    if (!lead) return;
    lead.totalTurns = (Number(lead.totalTurns) || 0) + 1;
    if (confirmed?.offloaded) {
      lead.offloadedTurns = (Number(lead.offloadedTurns) || 0) + 1;
      if (confirmed.savedTokensK > 0) {
        lead.tokensSavedK = Number(((Number(lead.tokensSavedK) || 0) + confirmed.savedTokensK).toFixed(3));
      }
    }
    if (lead.totalTurns > 0) {
      lead.offloadPct = Math.round(((Number(lead.offloadedTurns) || 0) / lead.totalTurns) * 100);
    }
  }

  function localClisMap(teloginsSnap = null) {
    const snap = teloginsSnap || teloginsStore.getPublicSnapshot({
      localLlmReachable: apiClient.telemetry.localLlmReachable,
      byoLocalReachable: byoLocalReachable(),
      teciApiReachable: teciApiProbe.reachable,
    });
    const det = snap.detectedClis || {};
    return {
      claude: Boolean(det.claude?.installed),
      codex: Boolean(det.codex?.installed),
      grok: Boolean(det.grok?.installed),
      agy: Boolean(det.antigravity?.installed),
    };
  }

  function listAllComputers(teloginsSnap = null) {
    const tl = teloginsSnap || teloginsStore.getPublicSnapshot({
      localLlmReachable: apiClient.telemetry.localLlmReachable,
      byoLocalReachable: byoLocalReachable(),
      teciApiReachable: teciApiProbe.reachable,
    });
    const localClisObj = localClisMap(tl);
    const detectedBuiltinBins = Object.values(tl.detectedClis || {})
      .filter((c) => c && c.installed && c.bin)
      .map((c) => c.bin);
    const detectedExtraBins = (tl.detectedExtraClis || [])
      .filter((c) => c && c.installed && c.bin)
      .map((c) => c.bin);
    const localVendors = vendorsFromClis(localClisObj);
    if (teloginsStore.isByoLocalEnabled()) localVendors.push('ollama');

    const localAllowWorkers = fleetHubBridge.getLocalAllowWorkers();
    const localEntry = {
      id: LOCAL_COMPUTER_ID,
      name: LOCAL_COMPUTER_NAME,
      local: true,
      sshTarget: null,
      addedAt: null,
      status: 'online',
      reachable: true,
      allowWorkers: localAllowWorkers,
      workAllowed: localAllowWorkers,
      home: '~',
      clis: [...new Set([...detectedBuiltinBins, ...detectedExtraBins])],
      clisMap: localClisObj,
      vendors: localVendors,
      probe: {
        at: apiClient.telemetry.probedAt,
        reachable: true,
        clis: localClisObj,
        home: '~',
        folder: null,
        folderExists: null,
        error: null,
        elapsedMs: 0,
      },
    };

    const remotes = computersStore.list().map((c) => {
      const cliList = c.probe?.clis && typeof c.probe.clis === 'object'
        ? Object.entries(c.probe.clis).filter(([, installed]) => Boolean(installed)).map(([bin]) => bin)
        : [];
      const hostAllowWorkers = c.allowWorkers !== false;
      return {
        ...c,
        local: false,
        status: c.probe?.reachable ? 'online' : 'offline',
        reachable: Boolean(c.probe?.reachable),
        allowWorkers: hostAllowWorkers,
        workAllowed: hostAllowWorkers,
        home: c.probe?.home || null,
        clis: cliList,
        clisMap: c.probe?.clis ? { ...c.probe.clis } : null,
        vendors: c.probe?.reachable ? vendorsFromClis(c.probe.clis) : [],
      };
    });

    return [localEntry, ...remotes];
  }

  function getComputersList(teloginsSnap = null) {
    return listAllComputers(teloginsSnap);
  }

  const tesiProfile = options.tesiProfile !== undefined ? options.tesiProfile :
    (!options.stateDir || process.env.TEHARNESS_TESI_PROFILE_DIR ? localTesiProfile() : null);
  const inheritAmbientConnect = !process.env.NODE_TEST_CONTEXT;
  const connectConfig = options.connectConfig ?? (inheritAmbientConnect ? {
    brokerUrl: process.env.TEHARNESS_CONNECT_BROKER_URL,
    tokenFile: process.env.TEHARNESS_CONNECT_TOKEN_FILE,
    workspaceId: process.env.TEHARNESS_CONNECT_WORKSPACE_ID,
    workspaceIds: (process.env.TEHARNESS_CONNECT_WORKSPACE_IDS || '').split(',').map(id => id.trim()).filter(Boolean),
    localName: process.env.TEHARNESS_LOCAL_COMPUTER_NAME,
  } : {});
  let cachedDirectConnectWorkTransport = null;
  function getDirectConnectWorkTransport() {
    if (options.directConnectWorkTransport) return options.directConnectWorkTransport;
    if (!connectConfig?.brokerUrl || !connectConfig?.tokenFile) return null;
    if (!cachedDirectConnectWorkTransport) {
      try {
        cachedDirectConnectWorkTransport = createGuestWorkTransport({
          brokerUrl: connectConfig.brokerUrl,
          tokenFile: connectConfig.tokenFile,
          fetchImpl: options.fetchImpl || fetch,
        });
      } catch {
        return null;
      }
    }
    return cachedDirectConnectWorkTransport;
  }

  const fleetHubEnabled = options.enableFleetHub !== undefined
    ? Boolean(options.enableFleetHub)
    : (!options.standaloneRun && process.env.TEHARNESS_FLEET_HUB !== '0' && !process.env.NODE_TEST_CONTEXT);
  const attachLeadConnectors = options.attachConnectors !== undefined
    ? Boolean(options.attachConnectors)
    : (fleetHubEnabled || Boolean(process.env.TEHARNESS_MCP_CONFIG) || Boolean(process.env.TEHARNESS_OPERATOR_MCP_CONFIG));
  fleetHubBridge = createFleetHubBridge({
    stateDir,
    accessPath,
    workspaceDir: ROOT_DIR,
    connectConfig,
    enabled: fleetHubEnabled,
    ...(options.fleetHubLifecycle ? { hubLifecycle: options.fleetHubLifecycle } : {}),
    ...(options.fleetHubEnv ? { env: options.fleetHubEnv } : {}),
    fetchImpl: options.fetchImpl || fetch,
    getTeciStatus: () => ({
      ...currentTeciNodesPolicy(state),
      activeNodes: activeTeciNodeCount(),
    }),
    onContractCompleted: (ev) => deliverFleetContractCompletionToLead(ev),
  });

  const microVmRuntime = createWorkspaceMicroVmRuntime({
    stateDir,
    env: process.env,
    onEvent: (ev) => {
      if (!ev || !ev.workspaceId) return;
      if (ev.type === 'microvm_started' || ev.type === 'microvm_stopped') {
        try {
          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: 'teharness',
            provider: 'teci',
            tag: 'MICROVM',
            text: ev.type === 'microvm_started'
              ? `MicroVM started for workspace ${ev.workspaceId} (KVM PID ${ev.pid}, kernel ${ev.kernel || 'linux'}, LUKS2 unlocked in guest).`
              : `MicroVM stopped cleanly for workspace ${ev.workspaceId} (LUKS2 closed).`,
          });
        } catch {}
      }
    },
  });

  function buildWorkspacePortalFence({ wsObj, cwd, isolatedVaultDir = null, knowledgeScope = null, microVmPortalSocket = null } = {}) {
    if (process.platform !== 'linux' || !wsObj) return undefined;
    const shouldFence = Boolean(wsObj.fencedFolder) || wsObj.isolationMode === 'encrypted-folder';
    if (!shouldFence) return undefined;
    const allowedRoot = wsObj.fencedFolder || wsObj.path || cwd;
    if (!allowedRoot || !fs.existsSync(allowedRoot)) return undefined;
    const extraRoBinds = [ROOT_DIR];
    const extraRwBinds = [];
    if (isolatedVaultDir && fs.existsSync(isolatedVaultDir)) extraRwBinds.push(isolatedVaultDir);
    if (knowledgeScope?.configFile && fs.existsSync(path.dirname(knowledgeScope.configFile))) {
      extraRwBinds.push(path.dirname(knowledgeScope.configFile));
    }
    if (microVmPortalSocket && fs.existsSync(microVmPortalSocket)) {
      extraRwBinds.push(microVmPortalSocket);
    }
    return {
      allowedRoot,
      extraRoBinds,
      extraRwBinds,
      shareNet: true,
      required: Boolean(wsObj.fencedFolder),
    };
  }

  function autoStartEnrolledMicroVms() {
    if (!ownsRuntime || !state.microVmMode || process.env.NODE_TEST_CONTEXT) return;
    const host = probeMicroVmHost(process.env, stateDir);
    if (!host.readyForMicroVmLuks2) return;
    const enrolled = (state.workspaces || []).filter((w) => w && w.isolationMode === 'microvm-luks2');
    if (!enrolled.length) return;
    void Promise.allSettled(enrolled.map(async (ws) => {
      if (closing) return;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (closing) return;
        try {
          await microVmRuntime.startWorkspaceVm(ws.id, { label: ws.name || ws.id });
          return;
        } catch (err) {
          if (attempt < 2 && !closing) {
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          try {
            addBoardActivity({
              id: `b_${crypto.randomBytes(3).toString('hex')}`,
              at: nowIso(),
              author: 'teharness',
              provider: 'teci',
              tag: 'MICROVM',
              text: `MicroVM auto-start skipped for ${ws.id}: ${err?.message || 'boot_failed'}`,
            });
          } catch {}
        }
      }
    }));
  }

  let computerResourcesInflight = null;
  function syncLocalCpuIntoResourcesBody(body) {
    if (!body || typeof body !== 'object') return body;
    const liveLocal = currentCpuPercent();
    if (!validCpuPercent(liveLocal)) return body;
    if (body.resourcesById?.local) {
      body.resourcesById = {
        ...body.resourcesById,
        local: { ...body.resourcesById.local, cpuBusyPercent: liveLocal },
      };
    }
    if (Array.isArray(body.devices)) {
      body.devices = body.devices.map((d) => (
        d && d.id === LOCAL_COMPUTER_ID && d.resources
          ? { ...d, resources: { ...d.resources, cpuBusyPercent: liveLocal } }
          : d
      ));
    }
    return body;
  }
  async function readAllComputerResources({ force = false } = {}) {
    if (!force && computerResourcesCache && (Date.now() - computerResourcesCache.atMs) < 15_000) {
      return syncLocalCpuIntoResourcesBody({ ...computerResourcesCache.body });
    }
    if (computerResourcesInflight) return computerResourcesInflight;
    computerResourcesInflight = (async () => {
      const res = await probeConnectedComputerResources({
        ...connectConfig,
        localAllowWorkers: fleetHubBridge.getLocalAllowWorkers(),
        workerOverrides: fleetHubBridge.getWorkerOverrides(),
      }, {
        fetchImpl: options.fetchImpl || fetch,
        diskPath: options.defaultWorkspace || os.homedir(),
      });
      const body = {
        ...res.body,
        resourcesById: { ...(res.body?.resourcesById || {}) },
        devices: Array.isArray(res.body?.devices) ? [...res.body.devices] : [],
      };
      if (!options.readResources && validCpuPercent(body.resourcesById?.local?.cpuBusyPercent)) {
        localCpuPercent = body.resourcesById.local.cpuBusyPercent;
        localCpuMeasuredAt = Date.now();
      }
      try {
        const extraDevices = await connectHub.devices();
        if (Array.isArray(extraDevices) && extraDevices.length) body.devices.push(...extraDevices);
      } catch {}
      // Merge cached SSH probe resources from state.computers so every computer has one unified resource map.
      for (const comp of listAllComputers()) {
        if (!comp?.id || comp.id === LOCAL_COMPUTER_ID) continue;
        const pr = comp.probe?.resources;
        if (pr && typeof pr === 'object') {
          body.resourcesById[comp.id] = {
            ...(body.resourcesById[comp.id] || {}),
            cpuCount: Number.isFinite(Number(pr.cores)) ? Number(pr.cores) : (body.resourcesById[comp.id]?.cpuCount ?? null),
            cpuBusyPercent: pr.cpuBusyPercent ?? body.resourcesById[comp.id]?.cpuBusyPercent ?? null,
            load1m: Number.isFinite(Number(pr.load1m)) ? Number(pr.load1m) : (body.resourcesById[comp.id]?.load1m ?? null),
            totalMemBytes: Number.isFinite(Number(pr.totalBytes)) ? Number(pr.totalBytes) : (body.resourcesById[comp.id]?.totalMemBytes ?? null),
            availMemBytes: Number.isFinite(Number(pr.availableBytes)) ? Number(pr.availableBytes) : (body.resourcesById[comp.id]?.availMemBytes ?? null),
          };
        }
      }
      const probedAtMs = Date.now();
      for (const dev of body.devices) {
        if (!dev || !dev.id || dev.id === 'local' || dev.workAllowed !== true || dev.status === 'offline'
          || dev.probeRestricted === true || dev.resourceNote === 'Probe unavailable' || dev.resourceNote === 'Probe timed out') continue;
        connectProviderHealthByPair.set(dev.id, dev.providerHealth && typeof dev.providerHealth === 'object' ? dev.providerHealth : {});
        connectReverseMcpByPair.set(dev.id, { at: probedAtMs, caps: dev.reverseMcpCapabilities || null });
      }
      fleetHubBridge.recordPeerCapabilities(body.devices);
      computerResourcesCache = { atMs: probedAtMs, body };
      if (runtimeReady && !closing) broadcast('state');
      if (!closing && state.leads.some((l) => l.queue?.length)) {
        try { scheduleAllLeadQueues(); } catch {}
      }
      return body;
    })().finally(() => {
      computerResourcesInflight = null;
    });
    return computerResourcesInflight;
  }

  function workspaceInventory(id) {
    const baseCfg = {
      ...connectConfig,
      localAllowWorkers: fleetHubBridge.getLocalAllowWorkers(),
      workerOverrides: fleetHubBridge.getWorkerOverrides(),
      fetchImpl: options.fetchImpl || fetch,
    };
    if (!connectConfig.brokerUrl && !connectConfig.tokenFile && !connectConfig.workspaceId) {
      return getConnectedComputers({ ...baseCfg, localOnly: id !== state.defaultWorkspaceId });
    }
    // Named workspaces share the configured inventory unless the operator maps
    // their ID to a different broker scope. Local attachments are saved separately.
    if (connectConfig.workspaceIds?.includes(id)) return getConnectedComputers({ ...baseCfg, workspaceId: id });
    return getConnectedComputers(baseCfg);
  }

  function syncWorkspaceMemberAllowWorkers(targetIds, allowWorkers) {
    const ids = new Set([...targetIds].filter(Boolean));
    if (!ids.size) return false;
    let changed = false;
    state.workspaces = (state.workspaces || []).map((ws) => {
      if (!ws || ws.managedBy === 'tesi' || !Array.isArray(ws.computers)) return ws;
      let wsChanged = false;
      const computers = ws.computers.map((member) => {
        if (!ids.has(member.computerId)) return member;
        const nextAllow = Boolean(allowWorkers);
        if (member.allowWorkers === nextAllow) return member;
        wsChanged = true;
        return { ...member, allowWorkers: nextAllow };
      });
      if (!wsChanged) return ws;
      changed = true;
      return {
        ...ws,
        computers,
        allowedWorkerComputers: computers.filter((m) => m.allowWorkers).map((m) => m.computerId),
      };
    });
    if (changed) saveState();
    return changed;
  }

  async function applyComputerAllowWorkers({ id = '', computerId = '', pairId = '', allowWorkers, req } = {}) {
    if (typeof allowWorkers !== 'boolean') {
      return { ok: false, status: 400, error: 'invalid_allow_workers', message: 'allowWorkers must be true or false.' };
    }
    const rawId = String(id || computerId || pairId || '').trim();
    const rawPair = String(pairId || (rawId.startsWith('pair-') ? rawId : '')).trim();
    const rawComp = String(computerId || (!rawId.startsWith('pair-') ? rawId : '')).trim();
    if (!rawId && !rawPair && !rawComp) {
      return { ok: false, status: 400, error: 'computer_id_required', message: 'Computer id is required.' };
    }

    const isLocal = rawId === LOCAL_COMPUTER_ID || rawComp === LOCAL_COMPUTER_ID || rawComp === fleetHubBridge.localComputerId;
    if (isLocal) {
      const fleetRes = await fleetHubBridge.setComputerAllowWorkers({ computerId: LOCAL_COMPUTER_ID, allowWorkers });
      if (!fleetRes.ok) return fleetRes;
      syncWorkspaceMemberAllowWorkers([LOCAL_COMPUTER_ID, fleetHubBridge.localComputerId], allowWorkers);
      const snap = fullSnapshot();
      broadcast('state', snap);
      return {
        ok: true,
        action: 'set-allow-workers',
        id: LOCAL_COMPUTER_ID,
        computerId: fleetHubBridge.localComputerId,
        pairId: null,
        allowWorkers,
        effectiveAllowWorkers: allowWorkers,
        policyAllowWorkers: allowWorkers,
        deviceWorkAllowed: allowWorkers,
        brokerUpdated: false,
        computers: snap.computers,
        fleet: fleetHubBridge.getQuickSummary(),
        state: snap,
      };
    }

    if (!rawPair && rawComp && computersStore.get(rawComp)) {
      const sshRes = computersStore.setAllowWorkers(rawComp, allowWorkers);
      if (!sshRes.ok) return sshRes;
      syncWorkspaceMemberAllowWorkers([rawComp], allowWorkers);
      const snap = fullSnapshot();
      broadcast('state', snap);
      return {
        ok: true,
        action: 'set-allow-workers',
        id: rawComp,
        computerId: rawComp,
        pairId: null,
        allowWorkers,
        effectiveAllowWorkers: allowWorkers,
        policyAllowWorkers: allowWorkers,
        deviceWorkAllowed: allowWorkers,
        brokerUpdated: false,
        computer: snap.computers.find((c) => c.id === rawComp) || sshRes.computer,
        computers: snap.computers,
        fleet: fleetHubBridge.getQuickSummary(),
        state: snap,
      };
    }

    if (req && !allowsDeviceInventory(req)) {
      return { ok: false, status: 403, error: 'request_refused', message: 'Request refused.' };
    }
    const fleetRes = await fleetHubBridge.setComputerAllowWorkers({
      computerId: rawComp,
      pairId: rawPair,
      allowWorkers,
    });
    if (!fleetRes.ok) return fleetRes;
    syncWorkspaceMemberAllowWorkers(
      [fleetRes.pairId, fleetRes.computerId, rawId].filter(Boolean),
      fleetRes.effectiveAllowWorkers,
    );
    const snap = fullSnapshot();
    broadcast('state', snap);
    return {
      ok: true,
      action: 'set-allow-workers',
      id: fleetRes.pairId || fleetRes.computerId || rawId,
      computerId: fleetRes.computerId,
      pairId: fleetRes.pairId,
      allowWorkers,
      effectiveAllowWorkers: fleetRes.effectiveAllowWorkers,
      policyAllowWorkers: fleetRes.policyAllowWorkers,
      deviceWorkAllowed: fleetRes.deviceWorkAllowed,
      brokerUpdated: fleetRes.brokerUpdated,
      computers: snap.computers,
      fleet: fleetHubBridge.getQuickSummary(),
      state: snap,
    };
  }

  function recomputeTxLayer() {
    const active = state.leads.find((l) => l.id === state.activeLeadId) || state.leads[0];
    apiClient.evaluateActivationLayer(state.activationLayer, {
      effort: active?.effort || 'high',
      automaticComputeManagement: state.automaticComputeManagement !== false,
      autoManageLeads: Boolean(state.autoManageLeads),
      providers: state.providers,
    });
  }

  function noteTeciEscalation(reason = 'escalate_frontier', targetWorker = null) {
    const res = apiClient.recordTeciEscalation(state.activationLayer);
    recomputeTxLayer();
    if (res?.applied) {
      if (targetWorker?.logs) {
        targetWorker.logs.push(`[t(x)] Escalated to frontier (${reason}) — local auto t(x) pushed slightly higher (d_escalate=+${res.autoEscalateBias.toFixed(2)}).`);
      }
      saveState();
      broadcast('state');
    }
    return res;
  }

  function boardWithActivity(board, entry, source = 'harness') {
    // Older records have no provenance. Never discard an operator's note based
    // on its author or tag: both are user-editable.
    const limit = source === 'doctor' ? 60 : 30;
    let count = 1;
    const retained = board.filter(note => {
      if (note?.generatedBy !== source) return true;
      count++;
      return count <= limit;
    });
    return [{ ...entry, generatedBy: source }, ...retained];
  }

  function addBoardActivity(entry, source) {
    state.board = boardWithActivity(state.board || [], entry, source);
  }

  function trimBoard() {
    // Runtime activity must not evict authored or legacy notes.
    let excess = (state.board?.length || 0) - BOARD_CAPACITY;
    if (excess <= 0) return;
    state.board = [...state.board].reverse().filter(note => !note?.generatedBy || excess-- <= 0).reverse();
  }

  function saveState() {
    trimBoard();
    return store.enqueueSave(state);
  }

  async function saveBeforeDispatch() {
    saveState();
    await store.flush();
    if (!store.getHealth().healthy) {
      throw new Error('Could not save the accepted turn before dispatch.');
    }
  }

  function checkpointProgress() {
    if (progressTimer || closing) return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      saveState();
    }, 120);
    progressTimer.unref();
  }

  function publishRestartEvents() {
    const write = restartAuditChain.then(async () => {
      const snapshot = state;
      const events = snapshot.restartEvents?.slice() || [];
      if (!events.length) return;
      await saveBeforeDispatch();
      const published = new Set(store.readRecentEvents(100_000, { includeRotated: true }).map((entry) => entry.restartEventId));
      for (const event of events) {
        if (!published.has(event.restartEventId) && !await store.appendEvent(event)) break;
        published.add(event.restartEventId);
      }
      if (state !== snapshot) return;
      state.restartEvents = state.restartEvents.filter((event) => !published.has(event.restartEventId));
      if (!state.restartEvents.length) delete state.restartEvents;
      await saveState();
    });
    restartAuditChain = write.catch(() => {});
    return write;
  }

  function reconcileWorkspaceRestart(savedMode, unresolvedRuns) {
    // These fixed rows illustrate a busy demo. They never had a driver or a
    // dispatch receipt and should not produce an interruption on each boot.
    const demoWorkers = { 'lead-api': 'w-102', 'lead-ui': 'w-301' };
    const samples = state.leads.flatMap((lead) => (lead.workers || []).filter((worker) =>
      lead.demoAutoRouteBusy && worker.id === demoWorkers[lead.id]
        && worker.status === 'running' && !worker.restartDispatch && lead.inflight?.workerId !== worker.id));
    for (const worker of samples) worker.status = 'preview';
    // A Connect worker's contract runs on the Connect computer, not in this hub, and a hub restart neither
    // stops nor repeats it. Keep those workers running and follow their contracts again after startup
    // (reattachPendingConnectWorker) instead of reporting them failed while the work goes on unobserved.
    const detached = state.leads.flatMap((lead) => (lead.workers || []).filter((worker) =>
      worker.placement === 'connect' && worker.status === 'running' && worker.connectRoute?.kind === 'worker'
        && typeof worker.contractId === 'string' && worker.contractId && lead.inflight?.workerId !== worker.id));
    for (const worker of detached) worker.status = 'connect-detached';
    try {
      reconcileRestart(state, savedMode, unresolvedRuns);
    } finally {
      for (const worker of samples) worker.status = 'running';
      for (const worker of detached) {
        worker.status = 'running';
        worker.connectReattach = { pending: true, at: nowIso() };
        worker.statusLine = `Reconnecting to ${worker.computerName || worker.computerId} after the hub restart…`;
      }
    }
  }

  async function recoverOnListen() {
    const outcomes = await cliProcesses.reap();
    if (outcomes.some((outcome) => outcome.result === 'owner-still-running')) {
      throw new Error('Another running hub owns CLI records in this state folder.');
    }
    ownsRuntime = true;
    const existingFleet = fleetBudget.policy();
    const migratedLimits = normalizeFleetLimits(existingFleet?.limits ?? state.fleetLimits);
    const migratedFleet = existingFleet
      ? fleetPolicy({ fleetMode: existingFleet.mode, fleetCustomLimit: existingFleet.customLimit, fleetLimits: migratedLimits }, { migrate: false })
      : fleetPolicy({ ...state, fleetLimits: migratedLimits });
    const migratedTeci = teciNodesPolicy(
      {
        ...state,
        ...(parseTeciNodesValue(existingFleet?.teciNodesSaved) !== undefined ? { teciNodesSaved: existingFleet.teciNodesSaved } : {}),
      },
      { teciApiActive: isTeciApiActive(state), migrate: hadState },
    );
    const needsPolicyMigration = !existingFleet
      || existingFleet.mode !== migratedFleet.mode
      || existingFleet.customLimit !== migratedFleet.customLimit
      || existingFleet.maxAgents !== migratedFleet.maxAgents
      || existingFleet.teciNodesSaved !== migratedTeci.savedNodes
      || existingFleet.teciNodes !== migratedTeci.effectiveNodes
      || existingFleet.teciApiActive !== migratedTeci.apiActive
      || JSON.stringify(existingFleet.limits || null) !== JSON.stringify(migratedLimits);
    if (needsPolicyMigration) {
      fleetBudget.configure({
        ...migratedFleet,
        limits: migratedLimits,
        teciNodesSaved: migratedTeci.savedNodes,
        teciNodes: migratedTeci.effectiveNodes,
        teciApiActive: migratedTeci.apiActive,
      });
    }
    state.fleetMode = migratedFleet.mode;
    state.fleetCustomLimit = migratedFleet.customLimit;
    state.fleetLimits = migratedLimits;
    state.teciNodesSaved = migratedTeci.savedNodes;
    state.teciNodes = migratedTeci.effectiveNodes;
    for (const outcome of outcomes) {
      if (outcome.result !== 'stopped') unresolvedCliRuns.add(outcome.runId);
      await store.appendEvent({ type: 'orphan_cli_recovery', ...outcome });
    }
    if (closing) return;
    if (hadState || loaded.diagnostic?.restoredFrom) {
      recoverWorkerResults();
      const previewTurns = new Map(state.leads.flatMap((lead) => {
        const turn = lead.inflight;
        return state.execMode === 'preview' && turn?.execMode === 'preview' && turn.simulated
          ? [[lead.id, turn]] : [];
      }));
      reconcileWorkspaceRestart(savedExecMode || state.execMode, unresolvedCliRuns);
      for (const lead of state.leads) {
        const previous = previewTurns.get(lead.id);
        const next = lead.queue?.[0];
        if (previous && next?.id === previous.id && next.attempt === 1) {
          // A simulation has no external effects to reconcile. Settle it before
          // opening admission, retaining the same transcript IDs and audit event.
          next.queuedAssistantId = previous.assistantId;
          const run = drainLeadQueue(lead, { startupPreview: true });
          if (run) {
            const restart = state.restartEvents?.findLast((event) => event.type === 'turn_lost_on_restart'
              && event.messageId === previous.assistantId);
            if (restart) state.board = state.board.filter((entry) => entry.id !== restart.restartEventId);
            run.finishPreview({ announce: false });
          }
        }
        for (const worker of lead.workers) {
          if (worker.dispatchSource === 'lead' && worker.status === 'interrupted') deliverWorkerResultToLead(lead, worker);
        }
      }
    }
    trimBoard();
    await saveBeforeDispatch();
    await publishRestartEvents();
    if (closing) return;
    runtimeReady = true;
    ensureConnectMuxReportDir();
    pruneConnectMuxReports();
    for (const lead of state.leads) {
      for (const worker of lead.workers || []) {
        if (worker.connectReattach?.pending) void reattachPendingConnectWorker(lead, worker).catch(console.error);
      }
      // A Connect lead turn interrupted by this restart that will not be continued still has its contract
      // running on the computer. Stop it there.
      const resumed = new Set((lead.queue || []).map((item) => item.resumeFromMessageId).filter(Boolean));
      const followed = new Set([...resumed].map((id) => savedConnectWorkerForMessage(lead, id)?.id).filter(Boolean));
      for (const message of lead.messages || []) {
        if (message.turnStatus !== RESTART_STATUS || !message.workerId || resumed.has(message.id)) continue;
        const worker = (lead.workers || []).find((row) => row.id === message.workerId);
        if (worker?.connectRoute?.kind === 'lead' && worker.interruptionReason === RESTART_STATUS && !followed.has(worker.id)) {
          void cancelOrphanedConnectTurn(lead, worker, 'Interrupted turn was not resumed after the hub restart').catch(console.error);
        }
      }
    }
    resumeSubscriptionWork();
    if (state.execMode === 'preview') state.leads.forEach(scheduleLeadQueue);
    for (const lead of state.leads) {
      if (lead.loop?.status === 'active') armLeadLoopTimer(lead, { minDelayMs: 500 });
      if (lead.scheduler?.status === 'active') {
        if (!checkSchedulerLimits(lead)) {
          if (lead.scheduler.nextWakeAt && Number.isFinite(Date.parse(lead.scheduler.nextWakeAt))) {
            armLeadSchedulerTimer(lead, { minDelayMs: 500 });
          } else if (!leadIsBusy(lead) && !(lead.queue || []).some((item) => item.opts?.schedulerRun?.schedulerId === lead.scheduler.id)) {
            lead.scheduler.nextWakeAt = new Date(Date.now() + 500).toISOString();
            lead.scheduler.wakeReason = lead.scheduler.wakeReason || 'Resumed after hub restart';
            armLeadSchedulerTimer(lead, { minDelayMs: 500 });
          }
        }
      }
      if (lead.goal?.status === 'active' && !leadIsBusy(lead) && !(lead.queue || []).length) {
        setImmediate(() => scheduleNextGoalTurn(lead.id, lead.goal?.id));
      }
    }
    doctorEngine.start();
    void refreshRemoteComputers().catch(console.error);
    const startupRestartWorkerIds = [];
    for (const lead of state.leads || []) {
      for (const worker of lead.workers || []) {
        if (!worker?.id) continue;
        if (worker.restartDispatch?.pending
          || (worker.placement === 'connect' && worker.contractId && (worker.status === 'running' || worker.status === 'interrupted'))) {
          startupRestartWorkerIds.push(worker.id);
        }
      }
    }
    const shouldVerifyStartupRecovery = Boolean(
      startupRestartWorkerIds.length > 0
      || (fleetHubBridge.enabled && fleetHubBridge.getQuickSummary().wasStarted)
    );
    void runResourceSweep()
      .catch(console.error)
      .finally(() => {
        if (!closing && shouldVerifyStartupRecovery) {
          void workerRestartVerifier.verifyAfterRestart({
            trigger: 'hub-restart',
            workerIds: startupRestartWorkerIds.length > 0 ? startupRestartWorkerIds : null,
          }).catch(console.error);
        }
      });
  }

  const resourceNow = options.resourceNow || Date.now;
  let localCpuPercent = null;
  let localCpuMeasuredAt = 0;
  function currentCpuPercent() {
    if (options.readResources) {
      const percent = options.readResources()?.cpuBusyPercent;
      return validCpuPercent(percent) ? percent : null;
    }
    return Date.now() - localCpuMeasuredAt <= 2 * RESOURCE_CHECK_INTERVAL_MS ? localCpuPercent : null;
  }
  const sampleLocal = options.readResources || (() => readLocalResources(undefined, undefined, currentCpuPercent()));
  let resourceTimer;
  let remoteProbeTimer;
  let resourceSweepRunning = false;
  let remoteProbesRunning = false;
  const resourceMonitoringStartedAt = Date.now();
  const recoveriesRunning = new Set();

  function remoteProbe(computerId) {
    const computer = computersStore.get(computerId);
    const probe = computer?.probe;
    const observed = Date.parse(probe?.at);
    if (!(observed >= resourceMonitoringStartedAt) || Date.now() - observed > 2 * REMOTE_PROBE_INTERVAL_MS) return null;
    return probe;
  }

  function connectResourceReading(computerId) {
    const cc = findConnectLeadComputerSync(computerId);
    if (!cc || !isConnectWorkComputerEligible(cc)) return null;
    const cache = computerResourcesCache;
    const maxAgeMs = Math.max(5 * 60_000, 2 * REMOTE_PROBE_INTERVAL_MS);
    if (!cache || (Date.now() - cache.atMs) > maxAgeMs) {
      if (!closing) void readAllComputerResources({ force: true }).catch(() => {});
      return null;
    }
    const resMap = cache.body?.resourcesById || {};
    const ids = [computerId, cc.connectedPairId, cc.computerId].filter(Boolean);
    const cr = ids.map((id) => resMap[id]).find((entry) => entry && typeof entry === 'object') || null;
    if (!cr) return null;
    const avail = Math.round(Number(cr.availMemBytes ?? cr.availableBytes));
    const total = Math.round(Number(cr.totalMemBytes ?? cr.totalBytes));
    const cores = Math.round(Number(cr.cpuCount ?? cr.cores));
    const load1m = cr.load1m != null && Number.isFinite(Number(cr.load1m)) && Number(cr.load1m) >= 0
      ? Number(cr.load1m)
      : (cr.cpuBusyPercent != null && Number.isFinite(Number(cr.cpuBusyPercent)) && cores > 0
        ? Math.max(0, (Number(cr.cpuBusyPercent) / 100) * cores)
        : 0);
    return resourceReading(avail, total, load1m, cores, cr.cpuBusyPercent);
  }

  function normComputerNameKey(value) {
    return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  }
  const normHostLabel = normComputerNameKey;

  function listOnlineConnectPeersSync() {
    const out = new Map();
    const addPeer = (raw) => {
      if (!raw || typeof raw !== 'object') return;
      const id = String(raw.connectedPairId || raw.id || raw.computerId || '').trim();
      if (!id || id === LOCAL_COMPUTER_ID || raw.transport === 'local') return;
      const comp = findConnectLeadComputerSync(id) || raw;
      if (!isConnectWorkComputerEligible(comp)) return;
      if (!out.has(id)) out.set(id, { id, name: comp.label || comp.name || raw.name || '' });
    };
    for (const dev of Array.isArray(computerResourcesCache?.body?.devices) ? computerResourcesCache.body.devices : []) {
      addPeer(dev);
    }
    for (const comp of fleetHubBridge?.listConnectWorkerComputers?.() || []) {
      addPeer(comp);
    }
    return [...out.values()];
  }

  // Pair SSH and online Connect routes that refer to the same physical machine (same normalized label).
  // Never merge two distinct Connect pair-* devices, never merge local with remote, and never treat an
  // offline Connect peer as online via SSH.
  function physicalHostSiblings(computerId) {
    const cid = typeof computerId === 'string' ? computerId.trim() : '';
    if (!cid || cid === LOCAL_COMPUTER_ID) return [];
    const sshComp = computersStore.get(cid);
    if (sshComp && !sshComp.local && sshComp.sshTarget) {
      const targetName = normHostLabel(sshComp.name);
      if (!targetName) return [];
      return listOnlineConnectPeersSync()
        .filter((peer) => peer.id !== cid && normHostLabel(peer.name) === targetName)
        .map((peer) => peer.id);
    }
    const connComp = findConnectLeadComputerSync(cid);
    if (!connComp || !isConnectWorkComputerEligible(connComp)) return [];
    const targetName = normHostLabel(connComp.label || connComp.name);
    if (!targetName) return [];
    return computersStore.list()
      .filter((comp) => comp.id !== cid && !comp.local && comp.sshTarget && normHostLabel(comp.name) === targetName)
      .map((comp) => comp.id);
  }

  function rawMeasureRoute(computerId) {
    if (computerId === LOCAL_COMPUTER_ID) return sampleLocal();
    const r = remoteProbe(computerId)?.resources;
    if (r) return resourceReading(r.availableBytes, r.totalBytes, r.load1m, r.cores, r.cpuBusyPercent);
    return connectResourceReading(computerId);
  }

  function mergeConservativeReadings(readings) {
    const valid = readings.filter(Boolean);
    if (!valid.length) return null;
    if (valid.length === 1) return valid[0];
    const cpuVals = valid.map((r) => r.cpuBusyPercent).filter(Number.isFinite);
    const loadVals = valid.map((r) => r.load1m).filter(Number.isFinite);
    const availVals = valid.map((r) => r.availableBytes).filter(Number.isFinite);
    const totalVals = valid.map((r) => r.totalBytes).filter(Number.isFinite);
    const cores = valid.find((r) => Number.isFinite(r.cores) && r.cores > 0)?.cores || valid[0].cores;
    const cpuBusyPercent = cpuVals.length ? Math.max(...cpuVals) : undefined;
    const load1m = loadVals.length ? Math.max(...loadVals) : valid[0].load1m;
    const availableBytes = availVals.length ? Math.min(...availVals) : valid[0].availableBytes;
    const totalBytes = totalVals.length ? Math.max(...totalVals) : valid[0].totalBytes;
    return resourceReading(availableBytes, totalBytes, load1m, cores, cpuBusyPercent);
  }

  function measure(computerId) {
    if (computerId === LOCAL_COMPUTER_ID) return sampleLocal();
    if (!computersStore.exists(computerId)) {
      const connComp = findConnectLeadComputerSync(computerId);
      if (connComp && !isConnectWorkComputerEligible(connComp)) return null;
    }
    const own = rawMeasureRoute(computerId);
    const siblings = physicalHostSiblings(computerId);
    if (!siblings.length) return own;
    const readings = [own, ...siblings.map((sid) => rawMeasureRoute(sid))];
    return mergeConservativeReadings(readings);
  }

  function launchScopeLabel({ workspaceId, computerId }) {
    const ws = state.workspaces.find(ws => ws.id === workspaceId);
    return [ws?.name, computerId && displayComputerName(computerId)].filter(Boolean).join(' / ');
  }

  function launchComputers(computers, waits = []) {
    const ids = new Set(computers.filter(comp => comp.allowWorkers !== false).map(comp => comp.id));
    for (const workspace of state.workspaces) {
      for (const id of workspace.allowedWorkerComputers || []) {
        const peer = computers.find(comp => comp.id === id) || findConnectLeadComputerSync(id);
        if (peer?.allowWorkers !== false && peer?.workAllowed !== false) ids.add(id);
      }
    }
    const connectPeers = [
      ...(fleetHubBridge?.getQuickSummary?.()?.computers || []),
      ...((Array.isArray(computerResourcesCache?.body?.devices) ? computerResourcesCache.body.devices : []).filter(d => d && d.transport !== 'local' && d.id)),
    ];
    for (const dev of connectPeers) {
      if (!dev || dev.transport === 'local' || dev.computerId === LOCAL_COMPUTER_ID || dev.computerId === fleetHubBridge?.localComputerId) continue;
      const id = dev.connectedPairId || (typeof dev.id === 'string' && dev.id.startsWith('pair-') ? dev.id : '') || dev.computerId;
      if (!id || id === LOCAL_COMPUTER_ID) continue;
      if (ids.has(id) || (dev.computerId && ids.has(dev.computerId))) continue;
      const peer = findConnectLeadComputerSync(id) || dev;
      if (peer?.allowWorkers !== false && peer?.policyAllowWorkers !== false && peer?.deviceWorkAllowed !== false && peer?.workAllowed !== false) {
        ids.add(id);
      }
    }
    const rows = [...ids].map(id => {
      const configured = computers.find(comp => comp.id === id);
      const peer = configured || findConnectLeadComputerSync(id);
      const reading = peer ? measure(id) : null;
      // The scheduler's own verdict for a launch placed here now: once with no workspace (computer and hub limits)
      // and once per workspace allowed to use this computer, so every scope the System view offers reads the
      // same check that admission runs.
      const verdict = workspaceId => {
        const { ok, code, message } = resources.check({ computerId: id, workspaceId });
        return ok ? { ok } : { ok, code, message };
      };
      const admission = { '': verdict(undefined) };
      for (const workspace of state.workspaces) {
        if (workspace.allowedWorkerComputers?.includes(id)) admission[workspace.id] = verdict(workspace.id);
      }
      return {
        id, name: displayComputerName(id),
        route: id === LOCAL_COMPUTER_ID || configured?.local ? 'Local' : configured?.sshTarget ? 'SSH' : 'Connect',
        status: peer?.status || 'offline',
        cpuPercent: reading?.cpuBusyPercent ?? null,
        loadPerCore: reading ? Math.round(100 * reading.load1m / reading.cores) / 100 : null,
        cores: reading?.cores ?? null,
        admission,
      };
    });
    // Unify dual routes (SSH + online Connect) to the same physical machine:
    // 1) Propagate conservative admission so a CPU/load-blocked route blocks every sibling route.
    // 2) Collapse a redundant SSH entry into its online Connect peer (carrying `aliases` so slots/waits
    //    roll up) unless a workspace, override, active slot, or wait exclusively targets the SSH ID.
    const byId = new Map(rows.map((r) => [r.id, r]));
    const activeSlots = resources.slots();
    const collapsedSshIds = new Set();
    for (const row of rows) {
      if (row.route !== 'SSH' || row.status === 'offline') continue;
      const connSiblings = physicalHostSiblings(row.id)
        .map((sid) => byId.get(sid))
        .filter((sib) => sib && sib.route === 'Connect' && sib.status !== 'offline');
      if (!connSiblings.length) continue;
      const primaryConn = connSiblings[0];
      // Conservatively merge admission verdicts across both routes.
      const scopeKeys = new Set([...Object.keys(row.admission || {}), ...Object.keys(primaryConn.admission || {})]);
      for (const key of scopeKeys) {
        const vSsh = row.admission?.[key];
        const vConn = primaryConn.admission?.[key];
        const blocked = (vConn && !vConn.ok) ? vConn : (vSsh && !vSsh.ok ? vSsh : null);
        if (blocked) {
          if (key in row.admission) row.admission[key] = blocked;
          if (key in primaryConn.admission) primaryConn.admission[key] = blocked;
        }
      }
      const sshUniquelyRequired = state.workspaces.some((ws) =>
        ws.allowedWorkerComputers?.includes(row.id) && !ws.allowedWorkerComputers?.includes(primaryConn.id)
      ) || (state.launchOverrides || []).some((rule) => rule.computerId === row.id)
        || activeSlots.some((slot) => slot.computerId === row.id)
        || waits.some((wait) => wait.computerId === row.id);
      if (!sshUniquelyRequired) {
        collapsedSshIds.add(row.id);
        primaryConn.aliases = [...new Set([...(primaryConn.aliases || []), row.id])];
        primaryConn.routes = [...new Set([...(primaryConn.routes || [primaryConn.route]), row.route])];
        if (primaryConn.cpuPercent == null && row.cpuPercent != null) primaryConn.cpuPercent = row.cpuPercent;
        if (primaryConn.loadPerCore == null && row.loadPerCore != null) primaryConn.loadPerCore = row.loadPerCore;
        if (primaryConn.cores == null && row.cores != null) primaryConn.cores = row.cores;
        for (const [k, v] of Object.entries(row.admission || {})) {
          if (!Object.hasOwn(primaryConn.admission, k) || (v && !v.ok && primaryConn.admission[k]?.ok)) {
            primaryConn.admission[k] = v;
          }
        }
      }
    }
    return rows.filter((row) => !collapsedSshIds.has(row.id));
  }

  function launchLimitsView(scope) {
    const rules = launchOverridesFor(state, scope);
    const limits = launchDefaults(state);
    const inherited = { ...limits, maxConcurrentClis: null };
    const overrides = rules.find(rule => launchScopeEquals(rule, scope))?.limits || {};
    for (const rule of rules) {
      if (!launchScopeEquals(rule, scope)) Object.assign(inherited, rule.limits);
    }
    // Broader slot ceilings are independent counts, never a default for this scope's count.
    if (scope.workspaceId || scope.computerId) inherited.maxConcurrentClis = null;
    const reading = scope.computerId ? measure(scope.computerId) : null;
    return {
      workspaceId: scope.workspaceId, computerId: scope.computerId,
      limits: scope.workspaceId || scope.computerId ? { ...inherited, ...overrides } : limits,
      overrides, inherited, hubLimit: state.maxConcurrentClis,
      used: resources.count(scope),
      slotLimits: rules.filter(rule => Number.isSafeInteger(rule.limits.maxConcurrentClis))
        .map(rule => ({ name: launchScopeLabel(rule), used: resources.count(rule), limit: rule.limits.maxConcurrentClis })),
      cpuPercent: reading?.cpuBusyPercent ?? null,
      loadPerCore: reading ? Math.round(100 * reading.load1m / reading.cores) / 100 : null,
    };
  }

  const resources = createResourceGuard({
    measure,
    getLoadPerCore: scope => resolveLaunchLimits(state, scope).maxLoadPerCore,
    getMaxCpuPercent: scope => resolveLaunchLimits(state, scope).maxCpuPercent,
    getSlotLimits: scope => launchOverridesFor(state, scope)
      .filter(rule => Number.isSafeInteger(rule.limits.maxConcurrentClis))
      .map(rule => ({ ...rule, limit: rule.limits.maxConcurrentClis, label: launchScopeLabel(rule) })),
    getMaxClis: () => state.maxConcurrentClis,
    displayName: (id) => displayComputerName(id),
    onRelease: () => {
      scheduleAllLeadQueues();
      if (runtimeReady && !closing) broadcast('state');
    },
  });

  function workerNotice(lead, worker, kind, text) {
    worker.logs ??= [];
    worker.logs.unshift(`[recovery] ${text}`);
    noteRestart(state, lead, kind, text, { workerId: worker.id, computerId: worker.computerId });
    saveState();
    publishRestartEvents().catch(console.error);
    broadcast('state');
  }

  const waitingRemoteProbeAt = new Map();
  const waitingRemoteProbing = new Set();
  const WAITING_REMOTE_REPROBE_MS = Math.min(10_000, options.remoteProbeIntervalMs || REMOTE_PROBE_INTERVAL_MS);
  const RESOURCE_WAIT_CODES = new Set(['cpu', 'cpu_unverified', 'load', 'memory', 'resources_unverified']);

  async function refreshRemoteComputers() {
    if (closing || remoteProbesRunning) return;
    remoteProbesRunning = true;
    try {
      const computers = computersStore.list();
      await Promise.allSettled(computers.map(({ id }) => computersStore.probe(id)));
      const hasConnectLead = state.leads.some((l) => l?.computerId && l.computerId !== LOCAL_COMPUTER_ID && !computersStore.exists(l.computerId));
      const hasConnectWorkspacePeer = state.workspaces.some((ws) => (ws?.allowedWorkerComputers || []).some((id) => String(id || '').startsWith('pair-')));
      if (!closing && connectConfig?.brokerUrl && connectConfig?.tokenFile && (fleetHubBridge.enabled || hasConnectLead || hasConnectWorkspacePeer)) {
        await readAllComputerResources({ force: true }).catch(() => null);
      }
      if (!closing && computers.length) broadcast('state');
    } finally {
      remoteProbesRunning = false;
      void runResourceSweep().catch(console.error);
    }
  }

  async function reconcileRemoteStop(lead, worker, recovery) {
    const computerId = recovery.computerId || worker.computerId;
    const computer = computersStore.get(computerId);
    const probe = computer?.sshTarget === recovery.sshTarget ? remoteProbe(computerId) : null;
    if (!recovery.stoppedAt && probe?.reachable && Date.parse(probe.at) >= Date.parse(recovery.lostAt)
        && recovery.lastProbeAt !== probe.at) {
      recovery.lastProbeAt = probe.at;
      const receipt = await stopRemoteLease({ ...recovery, sshCommand: options.sshCommand, runImpl: options.runImpl });
      if (closing || !state.leads.includes(lead)) return null;
      worker.remoteStop = receipt;
      recovery.lastStop = receipt.result;
      if (receipt.result === 'clean') recovery.stoppedAt = receipt.at;
      await saveState();
      broadcast('state');
    }
    return probe;
  }

  // A remote lead run whose stop was not confirmed (hub restart, lost SSH) holds that lead's turns on the same
  // computer: a second CLI must not start in the same remote folder and conversation while the first may run.
  const LEAD_REMOTE_STOP_RETRY_MS = Number(options.remoteStopRetryMs) > 0 ? Number(options.remoteStopRetryMs) : 30_000;
  const leadRemoteStopChecks = new Set();
  const LEAD_REMOTE_STOP_HOLD = 'Waiting to confirm the previous run on this computer stopped before starting this request.';

  function leadRemoteStopPending(lead, computerId) {
    return Boolean(lead.pendingRemoteStops?.some((stop) => !stop.stoppedAt && stop.computerId === computerId));
  }

  function retainLeadRemoteStop(lead, turn, closed) {
    const lease = turn?.remoteLease;
    if (!lease || lease.stoppedAt) return;
    lease.stoppedAt = nowIso(); // settled here: confirmed, or moved to the lead's pending stops below
    // Without an identity the wrapper never reported, so it had not started the CLI before the local SSH closed.
    if (!lease.identity || ['clean', 'not-started', 'not-ours'].includes(closed?.remoteStop?.result)) return;
    const { computerId, sshTarget, identity, leaseMs, at } = lease;
    lead.pendingRemoteStops = [...(lead.pendingRemoteStops || []), {
      computerId, sshTarget, identity, leaseMs, at, lostAt: nowIso(), turnId: turn.id,
      lastStop: closed?.remoteStop?.result || 'could-not-check',
    }];
    if (!closing) saveState();
  }

  function holdForLeadRemoteStop(lead, item) {
    if (item.statusLine !== LEAD_REMOTE_STOP_HOLD) {
      const previous = item.statusLine;
      item.statusLine = LEAD_REMOTE_STOP_HOLD;
      if (store.saveSync(state)) broadcast('state');
      else if (previous === undefined) delete item.statusLine;
      else item.statusLine = previous;
    }
    if (closing || leadRemoteStopChecks.has(lead.id)) return;
    leadRemoteStopChecks.add(lead.id);
    void reconcileLeadRemoteStops(lead).catch(console.error).finally(() => leadRemoteStopChecks.delete(lead.id));
  }

  async function reconcileLeadRemoteStops(lead) {
    let changed = false;
    for (const stop of lead.pendingRemoteStops || []) {
      if (closing || !state.leads.includes(lead)) return;
      if (stop.stoppedAt) continue;
      const now = Date.now();
      if (!stop.identity) {
        // The wrapper's identity line was not read before the hub stopped. With the old local SSH client gone no
        // heartbeat reaches the wrapper, and its own lease watchdog ends the CLI's process group (remote-lease.mjs).
        if (now - Date.parse(stop.lostAt) >= (Number(stop.leaseMs) || REMOTE_LIVE_LEASE_MS) + 5000) {
          Object.assign(stop, { stoppedAt: nowIso(), lastStop: 'lease-expired' });
          changed = true;
        }
        continue;
      }
      if (now - (Date.parse(stop.lastAttemptAt) || 0) < LEAD_REMOTE_STOP_RETRY_MS) continue;
      stop.lastAttemptAt = nowIso();
      const receipt = await stopRemoteLease({ sshTarget: stop.sshTarget, identity: stop.identity,
        sshCommand: options.sshCommand, runImpl: options.runImpl });
      if (closing || !state.leads.includes(lead)) return;
      stop.lastStop = receipt.result;
      // Same proof the in-process reconnect path accepts for a lead (clean, or the leader PID now another process).
      if (['clean', 'not-ours'].includes(receipt.result)) stop.stoppedAt = receipt.at;
      changed = true;
    }
    if (closing || !state.leads.includes(lead)) return;
    if (lead.pendingRemoteStops?.some((stop) => !stop.stoppedAt)) {
      // Check again later even when no resource sweep or new message calls the queue.
      setTimeout(() => scheduleLeadQueue(lead), LEAD_REMOTE_STOP_RETRY_MS).unref?.();
    }
    if (!changed) return;
    const resolved = (lead.pendingRemoteStops || []).filter((stop) => stop.stoppedAt);
    for (const stop of resolved) {
      store.appendEvent({ type: 'lead_remote_stop_confirmed', leadId: lead.id, turnId: stop.turnId,
        computerId: stop.computerId, result: stop.lastStop });
    }
    lead.pendingRemoteStops = (lead.pendingRemoteStops || []).filter((stop) => !stop.stoppedAt);
    if (!lead.pendingRemoteStops.length) delete lead.pendingRemoteStops;
    const head = lead.queue?.[0];
    if (head?.statusLine === LEAD_REMOTE_STOP_HOLD && !leadRemoteStopPending(lead, lead.computerId || LOCAL_COMPUTER_ID)) {
      delete head.statusLine;
    }
    await saveState();
    broadcast('state');
    scheduleLeadQueue(lead);
  }

  function unwrapConnectContract(data) {
    if (!data || typeof data !== 'object') return {};
    if (data.contract && typeof data.contract === 'object' && typeof data.contract.contractId === 'string' && typeof data.contract.status === 'string') {
      return data.contract;
    }
    if (typeof data.contractId === 'string' || typeof data.status === 'string') return data;
    return data;
  }

  function applyConnectWorkerOutcome(lead, w, d, computerName, startedAtMs) {
    const st = String(d?.status || '').toLowerCase();
    const ok = st === 'completed';
    w.status = ok ? (w.dispatchSource === 'lead' ? 'done' : 'completed') : (st === 'cancelled' ? 'stopped' : 'failed');
    w.elapsedSec = Number(Math.max(0.05, (Date.now() - (startedAtMs || Date.now())) / 1000).toFixed(2));
    const reportedText = Array.isArray(d?.reportedOutcome?.items)
      ? d.reportedOutcome.items.map((it) => String(it?.text || '').trim()).filter(Boolean).join('\n\n')
      : '';
    const summary = reportedText || d?.checkedOutcome?.summary || d?.outcome?.summary || d?.summary || d?.result?.summary || '';
    const outcomeStatus = d?.checkedOutcome?.status || st;
    w.output = summary ? scrubSecrets(String(summary)).slice(0, 4000) : `Connect worker ${st} on ${computerName} (${outcomeStatus}).`;
    w.error = ok ? null : scrubSecrets(d?.failure?.message || d?.error?.message || d?.checkedOutcome?.reason || `Contract ${st} on ${computerName}.`);
    delete w.interruptionReason;
    delete w.recoveryTerminal;
    delete w.restartDispatch;
    w.checks = Array.isArray(w.checks) ? w.checks : [];
    if (ok && !w.checks.includes('verified')) w.checks.push(outcomeStatus === 'verified' ? 'verified' : 'completed');
    w.logs = [...(w.logs || []), `[connect] ${ok ? 'Completed' : 'Ended'} (${outcomeStatus}) in ${w.elapsedSec}s on ${computerName} (recovered after restart).`].slice(-40);
    if (w.dispatchSource === 'lead') deliverWorkerResultToLead(lead, w);
    saveState();
    broadcast('state', fullSnapshot());
  }

  async function reattachConnectWorker(lead, w, { contractId, idempotencyKey, directPairId, usedDirect, computerName, mcpRunId = null }) {
    const directTransport = getDirectConnectWorkTransport();
    const canUseDirect = Boolean(usedDirect && directTransport && directPairId);
    if (!canUseDirect && !fleetHubBridge.enabled) {
      return { ok: false, reason: 'connect_transport_unavailable' };
    }
    const saved = await inspectSavedConnectContract({
      useDirect: canUseDirect,
      transport: directTransport,
      pairId: directPairId,
      contractId,
      idempotencyKey,
    });
    if (saved.stopped) return { ok: false, reason: 'hub_closing' };
    if (saved.missing) return { ok: false, reason: 'remote_contract_not_found' };
    const d = saved.contract || (saved.unreachable && contractId ? { contractId, status: 'in_progress' } : null);
    const st = String(d?.status || '').toLowerCase();
    if (!st) return { ok: false, reason: 'remote_contract_not_found' };

    const startedAtMs = Date.parse(w.connectStartedAt || w.restartDispatch?.startedAt || '') || Date.now();
    const resolvedContractId = d.contractId || contractId || null;
    if (resolvedContractId) w.contractId = resolvedContractId;

    if (['completed', 'failed', 'cancelled', 'paused'].includes(st)) {
      applyConnectWorkerOutcome(lead, w, d, computerName, startedAtMs);
      return { ok: true, mode: 'harvested', status: st, contractId: resolvedContractId };
    }

    // Restore reverse-MCP Knowledge mux for the still-running contract (adopting open CLI channels +
    // clean SIGUSR2 handover from any previous mux) so a hub restart never leaves it blind under strict policy.
    const savedRunId = mcpRunId || w.mcpRunId || w.restartDispatch?.mcpRunId || null;
    if (canUseDirect && savedRunId) {
      const restored = await restoreConnectRunKnowledge({
        lead,
        worker: w,
        runIdOverride: savedRunId,
        transport: directTransport,
        pairId: directPairId,
        remoteName: computerName,
        maxLifetimeMs: connectMuxLifetimeMs(turnTimeoutMs(normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec))),
      });
      if (restored?.ok) {
        w.mcpRunId = savedRunId;
        if (restored.how === 'reattached') w.mcpMuxPid = restored.pid ?? null;
        w.logs = [...(w.logs || []), `[connect] Restored reverse-MCP Knowledge mux (${savedRunId}) for reattached contract ${resolvedContractId || idempotencyKey}.`].slice(-40);
      } else if (remoteKnowledgePolicy(options.remoteKnowledgePolicy) !== 'notice') {
        if (resolvedContractId) {
          await directTransport.call(directPairId, 'cancel', {
            contractId: resolvedContractId,
            reason: 'Reverse-MCP Knowledge mux could not be restored after hub restart',
          }, { timeoutMs: 20_000 }).catch(() => null);
        }
        w.logs = [...(w.logs || []), `[connect] Knowledge mux restore failed (${restored?.reason || 'unavailable'}) under strict policy; cancelling blind contract to re-dispatch with Knowledge.`].slice(-40);
        return { ok: false, reason: 'knowledge_mux_restore_failed' };
      }
    }

    if (activeConnectWorkers.has(w.id)) {
      return { ok: true, mode: 'already-attached', status: st, contractId: resolvedContractId };
    }
    const connectSlotKey = `connect:${w.id}`;
    let slotClaimed = false;
    const budget = fleetBudget.claim(connectSlotKey, { nativeFallback: true });
    if (budget?.admit) slotClaimed = true;
    const releaseSlot = () => {
      if (!slotClaimed) return;
      slotClaimed = false;
      fleetBudget.release(connectSlotKey);
    };

    const entry = {
      workerId: w.id,
      leadId: lead.id,
      contractId: resolvedContractId,
      startedAt: startedAtMs,
      cancelled: false,
      pollTimer: null,
      releaseCli: releaseSlot,
      cancelDirect: canUseDirect
        ? async (cancelReason) => {
            if (!entry.contractId) return;
            await directTransport.call(directPairId, 'cancel', { contractId: entry.contractId, reason: cancelReason }, { timeoutMs: 20_000 }).catch(() => null);
          }
        : null,
    };
    activeConnectWorkers.set(w.id, entry);
    w.status = 'running';
    w.error = null;
    w.statusLine = '';
    delete w.interruptionReason;
    delete w.recoveryTerminal;
    if (w.restartDispatch) {
      w.restartDispatch.pending = false;
      w.restartDispatch.contractId = resolvedContractId;
    }
    w.logs = [...(w.logs || []), `[connect] Reattached to running contract ${resolvedContractId || idempotencyKey} (${st}) on ${computerName} after hub restart.`].slice(-40);
    saveState();
    broadcast('state', fullSnapshot());

    const workerTurnMs = turnTimeoutMs(normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec));
    const deadlineMs = Number.isFinite(workerTurnMs) ? Date.now() + Math.max(60_000, workerTurnMs) : Infinity;
    const lostContactMs = Math.max(REMOTE_LEASE_MS + 5000, CONNECT_RUNTIME_RECOVERY_MS,
      resolveLaunchLimits(state, { workspaceId: lead.workspaceId, computerId: w.computerId }).remoteFallbackSec * 1000);
    let lastAnswerAt = Date.now();
    let lastRevision = Number.isSafeInteger(d?.revision) ? d.revision : 0;

    const finishReattached = (outcomeDoc) => {
      activeConnectWorkers.delete(w.id);
      releaseSlot();
      stopConnectRunKnowledge(w);
      applyConnectWorkerOutcome(lead, w, outcomeDoc, computerName, startedAtMs);
    };

    const pollOnce = async () => {
      if (entry.cancelled || closing) return;
      w.elapsedSec = Number(Math.max(0.05, (Date.now() - startedAtMs) / 1000).toFixed(2));
      let cur = null;
      if (canUseDirect) {
        try {
          const rawInsp = await directTransport.call(directPairId, 'inspect', {
            ...(resolvedContractId ? { contractId: resolvedContractId } : { idempotencyKey }),
            ...(lastRevision > 0 ? { sinceRevision: lastRevision, waitMs: 4000 } : { waitMs: 1500 }),
          }, { timeoutMs: 25_000 });
          cur = unwrapConnectContract(rawInsp);
          if (Number.isSafeInteger(cur?.revision)) lastRevision = Math.max(lastRevision, cur.revision);
        } catch {
          cur = null;
        }
      } else {
        const insp = await fleetHubBridge.inspectContract({ contractId: resolvedContractId || '', idempotencyKey: idempotencyKey || '', timeoutSec: 20 }).catch(() => ({ ok: false }));
        cur = insp.ok ? unwrapConnectContract(insp.data) : null;
      }
      if (entry.cancelled || closing) return;
      const curSt = String(cur?.status || '').toLowerCase();
      if (curSt) lastAnswerAt = Date.now();
      if (['completed', 'failed', 'cancelled', 'paused'].includes(curSt)) {
        finishReattached(cur);
        return;
      }
      if (Date.now() >= deadlineMs) {
        if (typeof entry.cancelDirect === 'function') await entry.cancelDirect('Turn time limit reached').catch(() => null);
        else if (resolvedContractId && fleetHubBridge.enabled) await fleetHubBridge.cancelContract({ contractId: resolvedContractId, reason: 'Turn time limit reached' }).catch(() => null);
        if (entry.cancelled || closing) return;
        finishReattached({ status: 'failed', failure: { message: `Stopped at the turn time limit on ${computerName}.` } });
        return;
      }
      if (Date.now() - lastAnswerAt >= lostContactMs) {
        if (typeof entry.cancelDirect === 'function') await entry.cancelDirect('Hub lost contact with the worker').catch(() => null);
        else if (resolvedContractId && fleetHubBridge.enabled) await fleetHubBridge.cancelContract({ contractId: resolvedContractId, reason: 'Hub lost contact with the worker' }).catch(() => null);
        if (entry.cancelled || closing) return;
        finishReattached({ status: 'failed', failure: { message: `${computerName} did not answer for ${Math.round((Date.now() - lastAnswerAt) / 1000)}s; stopped.` } });
        return;
      }
      entry.pollTimer = setTimeout(() => { void pollOnce(); }, canUseDirect ? 250 : 2500);
      entry.pollTimer.unref?.();
    };
    entry.pollTimer = setTimeout(() => { void pollOnce(); }, canUseDirect ? 250 : 1200);
    entry.pollTimer.unref?.();
    return { ok: true, mode: 'reattached', status: st, contractId: resolvedContractId };
  }

  // Reattach a Connect worker kept running across hub restart (worker.connectReattach.pending).
  async function reattachPendingConnectWorker(lead, w) {
    const record = w.connectReattach;
    if (!record?.pending) return;
    const stillWanted = () => !closing && state.leads.includes(lead) && (lead.workers || []).includes(w)
      && w.connectReattach === record && record.pending;
    const computerName = w.computerName || displayComputerName(w.computerId);
    const giveUp = (reason) => {
      if (!stillWanted()) return;
      record.pending = false;
      delete w.connectReattach;
      delete w.restartDispatch;
      interruptWorker(w);
      w.statusLine = '';
      w.error = `${RESTART_NOTE} ${reason}`;
      w.logs = [...(w.logs || []), `[connect] ${reason}`].slice(-40);
      noteRestart(state, lead, 'worker_lost_on_restart', `${lead.name} · ${w.name || w.id}: ${RESTART_NOTE} ${reason}`,
        { workerId: w.id, willResume: false });
      publishRestartEvents().catch(console.error);
      if (w.dispatchSource === 'lead') deliverWorkerResultToLead(lead, w);
      saveState();
      broadcast('state');
    };
    const lostContactMs = Math.max(REMOTE_LEASE_MS + 5000, CONNECT_RUNTIME_RECOVERY_MS,
      resolveLaunchLimits(state, { workspaceId: lead.workspaceId, computerId: w.computerId }).remoteFallbackSec * 1000);
    // Wait for the Connect catalog to load in the background after restart.
    let connectComp = null;
    const lookupUntil = Date.now() + lostContactMs;
    while (stillWanted()) {
      connectComp = await resolveConnectWorkerComputer(w.computerId).catch(() => null);
      if (connectComp || Date.now() >= lookupUntil) break;
      await new Promise((resolve) => { const t = setTimeout(resolve, 1000); t.unref?.(); });
    }
    if (!stillWanted()) return;
    if (!connectComp) {
      giveUp(`${computerName} is not connected to this hub, so ${w.contractId} could not be followed after the restart.`);
      return;
    }
    const directTransport = getDirectConnectWorkTransport();
    const directPairId = w.connectRoute?.pairId || connectComp.connectedPairId
      || (String(w.computerId || '').startsWith('pair-') ? w.computerId : null);
    const usedDirect = Boolean(w.connectRoute?.direct && directTransport && directPairId);
    if (!usedDirect && !fleetHubBridge.enabled) {
      giveUp(`The route that started ${w.contractId} on ${computerName} is not available on this hub.`);
      return;
    }
    const saved = await inspectSavedConnectContract({
      useDirect: usedDirect,
      transport: directTransport,
      pairId: directPairId,
      contractId: w.contractId,
      idempotencyKey: w.connectRoute?.idempotencyKey || '',
      shouldStop: () => !stillWanted(),
    });
    if (!stillWanted() || saved.stopped) return;
    if (saved.missing) {
      // Best-effort cancel so an unreportable contract cannot keep running unobserved.
      if (usedDirect) {
        await directTransport.call(directPairId, 'cancel', { contractId: w.contractId, reason: 'Hub could not follow this worker after a restart' }, { timeoutMs: 20_000 }).catch(() => null);
      } else if (fleetHubBridge.enabled) {
        await fleetHubBridge.cancelContract({ contractId: w.contractId, reason: 'Hub could not follow this worker after a restart' }).catch(() => null);
      }
      giveUp(`${w.contractId} is no longer known on ${computerName}.`);
      return;
    }
    const d = saved.contract || { contractId: w.contractId, status: 'in_progress' };
    const st = String(d.status || '').toLowerCase();
    const startedAtMs = Date.parse(w.connectStartedAt || w.restartDispatch?.startedAt || '') || Date.now();
    if (['completed', 'failed', 'cancelled', 'paused'].includes(st)) {
      record.pending = false;
      delete w.connectReattach;
      w.statusLine = '';
      applyConnectWorkerOutcome(lead, w, d, computerName, startedAtMs);
      return;
    }
    let knowledgeNote = '';
    if (usedDirect && w.mcpRunId) {
      const restored = await restoreConnectRunKnowledge({
        lead,
        worker: w,
        transport: directTransport,
        pairId: directPairId,
        remoteName: computerName,
        maxLifetimeMs: connectMuxLifetimeMs(turnTimeoutMs(normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec))),
      });
      if (!stillWanted()) return;
      if (restored.ok) {
        if (restored.how === 'reattached') w.mcpMuxPid = restored.pid ?? null;
        knowledgeNote = restored.how === 'reattached' ? ' Knowledge is served again for the same run.' : '';
      } else if (remoteKnowledgePolicy(options.remoteKnowledgePolicy) !== 'notice') {
        // Strict Knowledge: never let the old run continue blind. Cancel it and launch a fresh replacement with Knowledge.
        await directTransport.call(directPairId, 'cancel', { contractId: w.contractId, reason: 'Knowledge could not be served again after the hub restart' }, { timeoutMs: 20_000 }).catch(() => null);
        if (!stillWanted()) return;
        const freshBody = w.restartDispatch?.body
          ? { ...w.restartDispatch.body }
          : {
              objective: w.objective,
              provider: w.provider,
              model: w.model,
              effort: w.effort,
              mode: w.mode || 'ACT',
              folder: w.folder,
              accountId: w.accountId,
            };
        const freshDelegation = w.dispatchSource === 'lead'
          ? { parentReplyId: w.parentReplyId || null, isCurrent: () => leadIsAvailable(lead), onAdmitted: () => () => {} }
          : null;
        const freshRes = state.resumeOnRestart !== false && isConnectWorkComputerEligible(connectComp)
          ? await dispatchConnectWorker(lead, connectComp, freshBody, freshDelegation).catch(() => null)
          : null;
        if (freshRes?.ok) {
          record.pending = false;
          delete w.connectReattach;
          delete w.restartDispatch;
          interruptWorker(w);
          w.statusLine = '';
          w.supersededBy = freshRes.worker?.id || null;
          w.logs = [...(w.logs || []), `[connect] Knowledge could not be served again after the restart (${restored.reason}); cancelled ${w.contractId} and started fresh replacement ${freshRes.worker?.id || ''} with Knowledge.`].slice(-40);
          saveState();
          broadcast('state');
          return;
        }
        giveUp(`Knowledge could not be served again after the restart (${restored.reason}), so ${w.contractId} on ${computerName} was stopped instead of continuing without it.`);
        return;
      } else {
        knowledgeNote = ` Knowledge could not be served again (${restored.reason}); the worker continues without it.`;
      }
    }
    if (activeConnectWorkers.has(w.id)) {
      record.pending = false;
      delete w.connectReattach;
      w.statusLine = '';
      return;
    }
    const connectSlotKey = `connect:${w.id}`;
    let slotClaimed = fleetBudget.claim(connectSlotKey, { nativeFallback: true }).admit;
    const releaseSlot = () => {
      if (!slotClaimed) return;
      slotClaimed = false;
      fleetBudget.release(connectSlotKey);
    };
    const cancelDirect = usedDirect
      ? async (cancelReason) => {
          await directTransport.call(directPairId, 'cancel', { contractId: w.contractId, reason: cancelReason }, { timeoutMs: 20_000 }).catch(() => null);
        }
      : null;
    const entry = { workerId: w.id, leadId: lead.id, worker: w, contractId: w.contractId, startedAt: startedAtMs, cancelled: false, pollTimer: null, releaseCli: releaseSlot, cancelDirect };
    activeConnectWorkers.set(w.id, entry);
    record.pending = false;
    delete w.connectReattach;
    delete w.restartDispatch;
    w.statusLine = '';
    w.logs = [...(w.logs || []), `[connect] Reattached to ${w.contractId} on ${computerName} after the hub restart (${saved.unreachable ? 'not answering yet' : st || 'in_progress'}).${knowledgeNote}`].slice(-40);
    saveState();
    broadcast('state', fullSnapshot());
    const workerTurnMs = turnTimeoutMs(normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec));
    const deadlineBaseMs = Date.parse(w.connectAcceptedAt || '') || startedAtMs;
    const deadlineMs = Number.isFinite(workerTurnMs) ? deadlineBaseMs + Math.max(60_000, workerTurnMs) : Infinity;
    let lastAnswerAt = Date.now();
    let lastRevision = Number.isSafeInteger(d?.revision) ? d.revision : 0;
    const finishReattached = (outcomeDoc) => {
      activeConnectWorkers.delete(w.id);
      releaseSlot();
      stopConnectRunKnowledge(w);
      applyConnectWorkerOutcome(lead, w, outcomeDoc, computerName, startedAtMs);
    };
    const pollOnce = async () => {
      if (entry.cancelled || closing) return;
      w.elapsedSec = Number(Math.max(0.05, (Date.now() - startedAtMs) / 1000).toFixed(2));
      let cur = null;
      if (usedDirect) {
        try {
          const rawInsp = await directTransport.call(directPairId, 'inspect', {
            contractId: w.contractId,
            ...(lastRevision > 0 ? { sinceRevision: lastRevision, waitMs: 4000 } : { waitMs: 1500 }),
          }, { timeoutMs: 25_000 });
          cur = unwrapConnectContract(rawInsp);
          if (Number.isSafeInteger(cur?.revision)) lastRevision = Math.max(lastRevision, cur.revision);
        } catch {
          cur = null;
        }
      } else {
        const insp = await fleetHubBridge.inspectContract({ contractId: w.contractId, idempotencyKey: w.connectRoute?.idempotencyKey || '', timeoutSec: 20 }).catch(() => ({ ok: false }));
        cur = insp.ok ? unwrapConnectContract(insp.data) : null;
      }
      if (entry.cancelled || closing) return;
      const curSt = String(cur?.status || '').toLowerCase();
      if (curSt) lastAnswerAt = Date.now();
      if (['completed', 'failed', 'cancelled', 'paused'].includes(curSt)) {
        finishReattached(cur);
        return;
      }
      if (Date.now() >= deadlineMs) {
        if (typeof entry.cancelDirect === 'function') await entry.cancelDirect('Turn time limit reached').catch(() => null);
        else if (fleetHubBridge.enabled) await fleetHubBridge.cancelContract({ contractId: w.contractId, reason: 'Turn time limit reached' }).catch(() => null);
        if (entry.cancelled || closing) return;
        finishReattached({ status: 'failed', failure: { message: `Stopped at the turn time limit on ${computerName}.` } });
        return;
      }
      if (Date.now() - lastAnswerAt >= lostContactMs) {
        if (typeof entry.cancelDirect === 'function') await entry.cancelDirect('Hub lost contact with the worker').catch(() => null);
        else if (fleetHubBridge.enabled) await fleetHubBridge.cancelContract({ contractId: w.contractId, reason: 'Hub lost contact with the worker' }).catch(() => null);
        if (entry.cancelled || closing) return;
        finishReattached({ status: 'failed', failure: { message: `${computerName} did not answer for ${Math.round((Date.now() - lastAnswerAt) / 1000)}s; stopped.` } });
        return;
      }
      entry.pollTimer = setTimeout(() => { void pollOnce(); }, usedDirect ? 250 : 2500);
      entry.pollTimer.unref?.();
    };
    entry.pollTimer = setTimeout(() => { void pollOnce(); }, usedDirect ? 250 : 1200);
    entry.pollTimer.unref?.();
  }

  async function resumeWorker(lead, worker) {
    for (const stop of worker.pendingRemoteStops || []) {
      if (!closing && !stop.stoppedAt) await reconcileRemoteStop(lead, worker, stop);
    }
    if (!leadIsAvailable(lead)) return;
    const record = worker.restartDispatch;
    if (worker.placement === 'connect' || record?.placement === 'connect' || record?.pairId) {
      if (worker.connectReattach?.pending) return;
      if (!record?.pending || worker.restartDispatch !== record) return;
      if (record.execMode && record.execMode !== state.execMode) return;
      const targetId = record.pairId || record.body?.computerId || worker.computerId;
      const connectComp = await resolveConnectWorkerComputer(targetId).catch(() => null);
      const computerName = connectComp?.label || worker.computerName || targetId || 'Connect computer';
      const savedContractId = worker.contractId || record.contractId || null;
      const savedIdemKey = record.idempotencyKey || null;
      if (savedContractId || savedIdemKey) {
        const reattached = await reattachConnectWorker(lead, worker, {
          contractId: savedContractId,
          idempotencyKey: savedIdemKey,
          directPairId: connectComp?.connectedPairId || record.pairId || (String(targetId || '').startsWith('pair-') ? targetId : null),
          usedDirect: Boolean(record.usedDirect),
          computerName,
          mcpRunId: worker.mcpRunId || record.mcpRunId || null,
        });
        if (reattached.ok) {
          workerNotice(lead, worker, 'worker_redispatched',
            reattached.mode === 'harvested'
              ? `${worker.name} finished on ${computerName} during hub restart (${reattached.status}); result recovered.`
              : `${worker.name} reattached to live Connect contract ${reattached.contractId || savedIdemKey} on ${computerName}.`);
          return;
        }
      }
      if (!connectComp || !isConnectWorkComputerEligible(connectComp)) {
        return;
      }
      if (!state.resumeOnRestart) return;
      const resumeDelegation = worker.dispatchSource === 'lead'
        ? { parentReplyId: worker.parentReplyId || null, isCurrent: () => true, onAdmitted: () => () => {} }
        : null;
      const redispatched = await dispatchConnectWorker(lead, connectComp, {
        ...(record.body || {}),
        resumedFromWorkerId: worker.id,
        _restartAttempt: Number(record.nextAttempt ?? ((record.attempt || 0) + 1)) || 1,
      }, resumeDelegation);
      if (redispatched.ok) {
        record.pending = false;
        delete worker.restartDispatch;
        workerNotice(lead, worker, 'worker_redispatched',
          `${worker.name} continued as ${redispatched.worker.name} on ${redispatched.worker.computerName}.`);
        saveState();
        broadcast('state');
      }
      return;
    }
    const recovery = worker.remoteRecovery;
    const computerId = record?.body?.computerId;
    const draft = { ...record?.body };
    if (worker.status === 'connection-lost' && Object.hasOwn(record || {}, 'requestedAccountId')) {
      draft.accountId = record.requestedAccountId;
    }
    if (recovery && !recovery.stoppedAt) {
      const probe = await reconcileRemoteStop(lead, worker, recovery);
      if (!recovery.stoppedAt) {
        const downtime = resourceNow() - Date.parse(recovery.lostAt);
        if (!record?.pending || worker.status !== 'connection-lost' || !probe || probe.reachable
            || Date.parse(probe.at) < Date.parse(recovery.lostAt)
            || !recovery.identity || ['left', 'not-ours', 'unverified', 'identity-unknown'].includes(recovery.lastStop)
            || downtime < Math.max(REMOTE_LEASE_MS + 5000,
              resolveLaunchLimits(state, { workspaceId: lead.workspaceId, computerId }).remoteFallbackSec * 1000)) return;
        const allowed = workerComputerAllowed(lead, worker.computerId).workspace?.allowedWorkerComputers || [];
        if (!allowed.includes(worker.computerId)) return;
        const alternatives = allowed.filter((id) => id !== worker.computerId && computersStore.exists(id)
          && resources.check({ computerId: id, workspaceId: lead.workspaceId }).ok
          && (id === LOCAL_COMPUTER_ID || computersStore.cliInstalled(id, VENDOR_TO_BIN[worker.provider], detectCli)));
        for (const alternative of alternatives) {
          if (!leadIsAvailable(lead) || worker.restartDispatch !== record || !record.pending || record.execMode !== state.execMode
              || !workerComputerAllowed(lead, alternative).allowed || unresolvedCliRuns.has(worker.id)) return;
          const result = await workerRunner.dispatchWorker(lead, { ...draft, computerId: alternative },
            { previousWorker: worker });
          if (result.ok) {
            workerNotice(lead, worker, 'worker_redispatched',
              `${worker.name} continued as ${result.worker.name} on ${result.worker.computerName}.`);
            return;
          }
        }
        return;
      }
    }
    if (!leadIsAvailable(lead) || !record?.pending || worker.restartDispatch !== record) return;
    if (recovery?.sshTarget && computersStore.get(computerId)?.sshTarget !== recovery.sshTarget) return;
    const initialWait = worker.status === 'waiting-for-resources';
    const canSpillWaitingWorker = initialWait
      && (record.autoPlaced || (state.automaticComputeManagement !== false && computerId === LOCAL_COMPUTER_ID && !draft.pinComputer))
      && record.execMode === state.execMode
      && !unresolvedCliRuns.has(worker.id)
      && !resources.check({ computerId, workspaceId: lead.workspaceId }).ok;
    if (canSpillWaitingWorker) {
      const leadWsNorm = typeof lead?.workspace === 'string' ? lead.workspace.trim() : '';
      const spillDraft = { ...draft };
      if (typeof spillDraft.folder === 'string' && spillDraft.folder.trim() === leadWsNorm) delete spillDraft.folder;
      if (typeof spillDraft.workspace === 'string' && spillDraft.workspace.trim() === leadWsNorm) delete spillDraft.workspace;
      const alt = await resolveAutoWorkerTarget({
        lead,
        body: spillDraft,
        delegation: worker.dispatchSource === 'lead',
      }).catch(() => null);
      const altAllowUnmeasured = Boolean(alt?.connectComp)
        && resolveLaunchLimits(state, { computerId: alt.computerId, workspaceId: lead.workspaceId }).maxCpuPercent === DEFAULT_MAX_CPU_PERCENT;
      if (alt?.computerId && alt.computerId !== computerId && leadIsAvailable(lead)
          && worker.restartDispatch === record && record.pending
          && resources.check({ computerId: alt.computerId, workspaceId: lead.workspaceId }, { allowUnmeasured: altAllowUnmeasured }).ok) {
        if (alt.connectComp) {
          const spillDelegation = worker.dispatchSource === 'lead'
            ? { parentReplyId: worker.parentReplyId || null, isCurrent: () => true, onAdmitted: () => () => {} }
            : null;
          const spilled = await dispatchConnectWorker(lead, alt.connectComp, {
            ...spillDraft,
            ...(alt.folder ? { folder: alt.folder, workspace: undefined } : {}),
            placementDecision: alt.decision,
          }, spillDelegation);
          if (spilled.ok) {
            record.pending = false;
            delete worker.restartDispatch;
            lead.workers = (lead.workers || []).filter((row) => row !== worker);
            saveState();
            broadcast('state');
            return;
          }
        } else if (record.autoPlaced && computersStore.exists(alt.computerId) && workerComputerAllowed(lead, alt.computerId, alt.folder || draft.folder).allowed) {
          const spilled = await workerRunner.dispatchWorker(lead, {
            ...spillDraft,
            computerId: alt.computerId,
            ...(alt.folder ? { folder: alt.folder, workspace: undefined } : {}),
            autoPlaced: true,
          }, { previousWorker: worker });
          if (spilled.ok) return;
        }
      }
    }
    const resumable = (initialWait || worker.status !== 'interrupted' || state.resumeOnRestart)
      && record.execMode === state.execMode && !unresolvedCliRuns.has(worker.id);
    const placement = workerComputerAllowed(lead, computerId);
    if (resumable && !placement.allowed && placement.awaiting) return;
    const canResume = resumable && placement.allowed;
    const result = canResume
      ? await workerRunner.dispatchWorker(lead, { ...draft, computerId }, { previousWorker: worker })
      : { ok: false, error: 'recovery_settings_changed' };
    if (!leadIsAvailable(lead) || result.error === 'recovery_cancelled') return;
    if (result.ok) {
      if (!initialWait) workerNotice(lead, worker, 'worker_redispatched',
        `${worker.name} continued as ${result.worker.name} on ${result.worker.computerName}.`);
      return;
    }
    if (['resource_wait', 'parallelism_limit', 'computer_unreachable', 'computer_changed', 'computer_probe_superseded', 'dispatch_not_saved'].includes(result.error)) return;
    if (worker.restartDispatch !== record || !record.pending) return;
    record.pending = false;
    worker.statusLine = `Could not continue the saved dispatch (${result.error}).`;
    worker.recoveryTerminal = true;
    if (worker.status !== 'interrupted') worker.error = worker.statusLine;
    deliverWorkerResultToLead(lead, worker);
    workerNotice(lead, worker, 'worker_recovery_skipped', worker.statusLine);
  }

  async function runResourceSweep() {
    if (closing || resourceSweepRunning || !runtimeReady) return;
    resourceSweepRunning = true;
    try {
      if (!options.readResources && Date.now() - localCpuMeasuredAt >= RESOURCE_CHECK_INTERVAL_MS / 2) {
        localCpuPercent = await measureLocalCpuBusyPercent().catch(() => null);
        localCpuMeasuredAt = Date.now();
        if (closing) return;
      }
      const local = measure(LOCAL_COMPUTER_ID);
      const samples = [[LOCAL_COMPUTER_ID, local, Date.now()],
        ...computersStore.list().map(({ id }) => [id, measure(id), remoteProbe(id)?.at])];
      for (const [computerId, reading, sampleId] of samples) {
        if (closing) break;
        if (resources.observePressure(computerId, reading, sampleId)
            && await workerRunner.shedNewestWorker(computerId, (id) => state.leads.find((lead) => lead.id === id))) {
          resources.markShed(computerId);
        }
      }
      for (const lead of state.leads) drainLeadQueue(lead);
      // Let the already-staged lead FIFO claim a slot before independent worker replays.
      await Promise.resolve();
      if (closing) return;
      for (const lead of state.leads) {
        for (const worker of [...(lead.workers || [])].reverse()) {
          if ((!worker.restartDispatch?.pending && (!worker.remoteRecovery || worker.remoteRecovery.stoppedAt)
              && !worker.pendingRemoteStops?.some((stop) => !stop.stoppedAt))
              || recoveriesRunning.has(worker.id) || workerRunner.isStoppingWorker(worker.id)) continue;
          recoveriesRunning.add(worker.id);
          void resumeWorker(lead, worker).catch(console.error).finally(() => recoveriesRunning.delete(worker.id));
        }
      }
      // Fast re-probe remote computers that currently have a launch waiting on CPU/load/resource readings
      // instead of leaving launches blocked for the full 2-minute background probe interval.
      // Never collide with an in-flight SSH probe or active worker recovery (dispatchWorker already probes SSH).
      const nowMs = Date.now();
      const recoveringSshIds = new Set();
      for (const lead of state.leads) {
        for (const worker of lead.workers || []) {
          if (recoveriesRunning.has(worker.id)) {
            const targetId = worker.restartDispatch?.body?.computerId || worker.computerId;
            if (targetId && targetId !== LOCAL_COMPUTER_ID && computersStore.exists(targetId)) {
              recoveringSshIds.add(targetId);
            }
          }
        }
      }
      const waitingSshIds = new Set();
      let needConnectRefresh = false;
      const noteWaitingTarget = (cid, wsId) => {
        if (!cid) return;
        if (cid === LOCAL_COMPUTER_ID) {
          if (state.automaticComputeManagement !== false && connectConfig?.brokerUrl && connectConfig?.tokenFile) {
            const ws = state.workspaces.find((w) => w.id === wsId);
            const hasConnectPeer = Boolean(ws?.allowedWorkerComputers?.some((id) => String(id || '').startsWith('pair-')));
            const verdict = resources.check({ computerId: cid, workspaceId: wsId });
            if (hasConnectPeer && !verdict.ok && RESOURCE_WAIT_CODES.has(verdict.code)) {
              const lastAt = Math.max(waitingRemoteProbeAt.get('__connect__') || 0, computerResourcesCache?.atMs || 0);
              if ((nowMs - lastAt) >= WAITING_REMOTE_REPROBE_MS) needConnectRefresh = true;
            }
          }
          return;
        }
        const verdict = resources.check({ computerId: cid, workspaceId: wsId });
        if (verdict.ok || !RESOURCE_WAIT_CODES.has(verdict.code)) return;
        if (computersStore.exists(cid)) {
          if (recoveringSshIds.has(cid) || computersStore.isProbing?.(cid)) return;
          const lastAt = Math.max(waitingRemoteProbeAt.get(cid) || 0, Date.parse(computersStore.get(cid)?.probe?.at) || 0);
          if (!waitingRemoteProbing.has(cid) && (nowMs - lastAt) >= WAITING_REMOTE_REPROBE_MS) {
            waitingSshIds.add(cid);
          }
        } else if (findConnectLeadComputerSync(cid) && connectConfig?.brokerUrl && connectConfig?.tokenFile) {
          const lastAt = Math.max(waitingRemoteProbeAt.get('__connect__') || 0, computerResourcesCache?.atMs || 0);
          if ((nowMs - lastAt) >= WAITING_REMOTE_REPROBE_MS) needConnectRefresh = true;
        }
      };
      for (const lead of state.leads) {
        if (lead.queue?.[0] && !leadIsBusy(lead)) {
          noteWaitingTarget(leadLaunchComputer(lead), lead.workspaceId);
        }
        for (const worker of lead.workers || []) {
          if (worker.status === 'waiting-for-resources') {
            noteWaitingTarget(worker.computerId, worker.restartDispatch?.workspaceId || lead.workspaceId);
          }
        }
      }
      for (const sshId of waitingSshIds) {
        waitingRemoteProbeAt.set(sshId, nowMs);
        waitingRemoteProbing.add(sshId);
        void computersStore.probe(sshId)
          .catch(() => null)
          .finally(() => {
            waitingRemoteProbing.delete(sshId);
            if (!closing) {
              broadcast('state');
              void runResourceSweep().catch(console.error);
            }
          });
      }
      if (needConnectRefresh) {
        waitingRemoteProbeAt.set('__connect__', nowMs);
        void readAllComputerResources({ force: true })
          .catch(() => null)
          .finally(() => {
            if (!closing) void runResourceSweep().catch(console.error);
          });
      }
    } finally {
      resourceSweepRunning = false;
    }
  }

  function commitLeadQueues(changes, { stopReason = null } = {}) {
    const previous = changes.map(([lead, next]) => {
      const before = { queue: lead.queue, messages: lead.messages, workers: lead.workers };
      if (stopReason) {
        const kept = new Set(next.map(({ id }) => id));
        const removed = lead.queue.filter((item) => !kept.has(item.id));
        const notifications = removed.filter((item) => item.opts?.workerResult
          && !lead.messages.some((message) => message.id === item.userId)).map(workerResultMessage);
        if (notifications.length) lead.messages = [...lead.messages, ...notifications];
        const cancelled = removed.filter((item) => item.wait).map((item) => item.wait);
        if (cancelled.length) {
          const replyIds = new Set(cancelled.map((wait) => wait.replyId));
          const workerIds = new Set(cancelled.map((wait) => wait.workerId));
          lead.messages = lead.messages.map((message) => replyIds.has(message.id)
            ? { ...message, turnStatus: 'interrupted', routeBadge: 'Interrupted', text: stopReason } : message);
          lead.workers = lead.workers.map((worker) => workerIds.has(worker.id)
            ? { ...worker, status: 'interrupted', logs: [...worker.logs, `[interrupt] ${stopReason}`] } : worker);
        }
      }
      lead.queue = next;
      return [lead, before];
    });
    if (store.saveSync(state)) return true;
    for (const [lead, before] of previous) Object.assign(lead, before);
    return false;
  }

  function scheduleLeadQueue(lead) {
    if (runtimeReady && lead.queue?.length && !closing) setImmediate(() => drainLeadQueue(lead));
  }

  function scheduleAllLeadQueues() {
    if (!runtimeReady || closing) return;
    for (const lead of state.leads) {
      if (lead.queue?.length && !leadIsBusy(lead)) scheduleLeadQueue(lead);
    }
  }

  function leadTurnRoute(lead) {
    return Object.fromEntries(['provider', 'computerId', 'workspaceId', 'workspace', 'accountId', 'customProviderId']
      .map((field) => [field, lead[field] ?? null]));
  }

  // The model fields of a route follow the lead's current selection. After a model or
  // account switch, a turn already running finishes where it started, and the saved
  // requests behind it start on the newly selected model. Computer and workspace are
  // placement: a placement change still holds a saved request instead of running it.
  const MODEL_ROUTE_FIELDS = new Set(['provider', 'accountId', 'customProviderId']);
  function routePlacementChanged(current, saved) {
    return Object.keys(current).some((field) => !MODEL_ROUTE_FIELDS.has(field) && current[field] !== (saved[field] ?? null));
  }
  function routeModelChanged(current, saved) {
    return [...MODEL_ROUTE_FIELDS].some((field) => current[field] !== (saved[field] ?? null));
  }
  function rebindQueuedTurn(lead, item, route) {
    return { ...item, route, opts: { ...item.opts, model: lead.model, effort: lead.effort, savedSpeedTier: lead.speedTier } };
  }

  function skipQueuedTurn(lead, item, text) {
    const previousMessages = lead.messages;
    const messages = [...previousMessages];
    let index = messages.findIndex((message) => message.id === (item.wait?.replyId || item.queuedAssistantId || item.resumeFromMessageId));
    if (index >= 0) {
      const message = { ...messages[index], steps: messages[index].steps?.map((step) => ({ ...step })) };
      if (message.turnStatus === 'queued' || item.wait) interruptMessage(message, text);
      else message.text = `${message.text || ''}\n\n${text}`.trim();
      messages[index] = message;
    } else {
      if (!messages.some((message) => item.userId && message.id === item.userId)) {
        messages.push(item.opts?.workerResult ? workerResultMessage(item)
          : { id: `m_${crypto.randomUUID()}`, role: 'user', at: item.at, text: item.text, queueId: item.id });
      }
      messages.push({ id: `m_${crypto.randomUUID()}`, role: 'assistant', at: nowIso(), text,
        streaming: false, turnStatus: 'interrupted-by-restart' });
      index = messages.length - 1;
    }
    lead.messages = messages;
    if (!commitLeadQueues([[lead, lead.queue.slice(1)]], { stopReason: item.wait ? text : null })) {
      lead.messages = previousMessages;
      return;
    }
    noteRestart(state, lead, 'turn_recovery_skipped', text, { messageId: messages[index].id, attempt: item.attempt || 0 });
    if (item.resumeFromMessageId) cancelOrphanedConnectTurnForMessage(lead, item.resumeFromMessageId, 'Recovered turn was not continued');
    publishRestartEvents().catch(console.error);
    broadcast('state');
    scheduleLeadQueue(lead);
  }

  function leadLaunchComputer(lead) {
    return lead.provider === 'custom' ? LOCAL_COMPUTER_ID : (lead.computerId || LOCAL_COMPUTER_ID);
  }

  function admitLeadTurn(lead) {
    const provider = getLeadProviderMeta(lead);
    const usesCli = state.execMode === 'live-cli' && (lead.provider === 'custom'
      ? provider.protocol.startsWith('cli:') : Boolean(DRIVER_SPECS[lead.provider]?.bin));
    const cid = leadLaunchComputer(lead);
    const isConnectPeer = cid !== LOCAL_COMPUTER_ID && !computersStore.exists(cid) && Boolean(findConnectLeadComputerSync(cid));
    const allowUnmeasured = isConnectPeer && resolveLaunchLimits(state, { computerId: cid, workspaceId: lead.workspaceId }).maxCpuPercent === DEFAULT_MAX_CPU_PERCENT;
    return usesCli ? resources.admit({
      computerId: cid,
      workspaceId: lead.workspaceId,
      kind: 'lead',
      allowUnmeasured,
    }) : { ok: true };
  }

  // When a lead's home computer is held waiting on CPU/load/memory/slots and Automatic compute management
  // is on, immediately spill that turn onto the least-busy admitted Connect workstation in the same
  // workspace (e.g. an idle Windows workstation at 0% CPU) instead of stalling while peers sit idle.
  function tryAdmitSpilloverLeadTurn(lead, homeGrant, opts = {}) {
    if (!homeGrant || homeGrant.ok || !RESOURCE_WAIT_CODES.has(homeGrant.code)) return null;
    if (state.execMode !== 'live-cli' || state.automaticComputeManagement === false) return null;
    if (opts?.browserSignIn || opts?.localWebsiteTask || opts?.localOnly || opts?.signInWorkflowPrompt) return null;
    if (['custom', 'ollama', 'teci'].includes(lead?.provider)) return null;
    const ws = state.workspaces.find((w) => w.id === lead?.workspaceId);
    if (!ws) return null;
    const homeId = leadLaunchComputer(lead);
    const hasDirect = Boolean(getDirectConnectWorkTransport());
    const ranked = [];
    for (const cid of ws.allowedWorkerComputers || []) {
      if (!cid || cid === homeId || cid === LOCAL_COMPUTER_ID) continue;
      if (computersStore.exists(cid)) continue;
      const connComp = findConnectLeadComputerSync(cid);
      if (!connComp || connComp.status === 'offline' || connComp.status === 'paused') continue;
      if (!isConnectWorkComputerEligible(connComp)) continue;
      const directPairId = connComp.connectedPairId || (String(cid).startsWith('pair-') ? cid : null);
      if (!((hasDirect && directPairId) || fleetHubBridge.enabled)) continue;
      if (!connectWorkerProviders(connComp).has(lead.provider)) continue;
      const peerIds = [connComp.connectedPairId, connComp.computerId, cid].filter(Boolean);
      const folder = ws.folders?.find((f) => peerIds.includes(f?.computerId) && typeof f?.path === 'string' && f.path.trim())?.path?.trim()
        || (typeof connComp.folder === 'string' ? connComp.folder.trim() : '');
      if (!folder) continue;
      if (!leadPlacementAllowed({ workspaceId: ws.id, computerId: cid, workspace: folder })) continue;
      const allowUnmeasured = resolveLaunchLimits(state, { computerId: cid, workspaceId: ws.id }).maxCpuPercent === DEFAULT_MAX_CPU_PERCENT;
      const check = resources.check({ computerId: cid, workspaceId: ws.id }, { allowUnmeasured });
      if (!check.ok) continue;
      const reading = measure(cid);
      const cpu = Number.isFinite(reading?.cpuBusyPercent) ? reading.cpuBusyPercent : 50;
      const activeSlots = resources.count({ computerId: cid });
      const cores = Number.isFinite(reading?.cores) && reading.cores > 0 ? reading.cores : 1;
      ranked.push({
        id: cid,
        name: connComp.label || displayComputerName(cid),
        folder,
        allowUnmeasured,
        cpu,
        activeSlots,
        cores,
      });
    }
    if (!ranked.length) return null;
    ranked.sort((a, b) => (a.cpu - b.cpu) || (a.activeSlots - b.activeSlots) || (b.cores - a.cores));
    for (const candidate of ranked) {
      const spillGrant = resources.admit({
        computerId: candidate.id,
        workspaceId: ws.id,
        kind: 'lead',
        allowUnmeasured: candidate.allowUnmeasured,
      });
      if (spillGrant.ok) {
        return {
          ok: true,
          release: spillGrant.release,
          spillTarget: {
            computerId: candidate.id,
            computerName: candidate.name,
            folder: candidate.folder,
            isConnect: true,
            fromComputerId: homeId,
            fromCode: homeGrant.code,
            fromMessage: homeGrant.message,
          },
        };
      }
    }
    return null;
  }

  // A lead on a ToolsEnabled Connect computer is only known once the Connect (FRA) catalog has loaded.
  // After a hub restart that catalog loads in the background, so the first queue drain can run before
  // the computer is known. That is not a permission change: look the computer up once and drain again.
  const connectCatalogLookups = new Map();
  const CONNECT_CATALOG_RECHECK_MS = 60_000;
  function deferQueuedTurnForConnectCatalog(lead) {
    const cid = typeof lead.computerId === 'string' ? lead.computerId.trim() : '';
    if (!cid || cid === LOCAL_COMPUTER_ID || computersStore.exists(cid)) return false;
    if (!cid.startsWith('pair-') && !cid.startsWith('device-')) return false;
    if (findConnectLeadComputerSync(cid)) return false;
    const prior = connectCatalogLookups.get(cid);
    if (prior?.pending) return true;
    if (prior && Date.now() - prior.at < CONNECT_CATALOG_RECHECK_MS) return false;
    const entry = { pending: true, at: Date.now() };
    connectCatalogLookups.set(cid, entry);
    resolveConnectWorkerComputer(cid).catch(() => null).finally(() => {
      entry.pending = false;
      entry.at = Date.now();
      if (closing) return;
      for (const other of state.leads) {
        if ((other.computerId || '') === cid) scheduleLeadQueue(other);
      }
    });
    return true;
  }

  function queuedTurnPlacementSkipText(lead) {
    const cid = typeof lead.computerId === 'string' ? lead.computerId.trim() : '';
    if (cid && cid !== LOCAL_COMPUTER_ID && !computersStore.exists(cid) && (cid.startsWith('pair-') || cid.startsWith('device-'))) {
      const comp = findConnectLeadComputerSync(cid);
      if (!comp) return 'The saved request was preserved. Its computer is not connected to this hub.';
      if (!isConnectWorkComputerEligible(comp)) {
        const name = comp.label || comp.name || displayComputerName(cid);
        const status = String(comp.status || '').toLowerCase();
        return ['offline', 'paused', 'unavailable'].includes(status)
          ? `The saved request was preserved. ${name} is ${status}.`
          : `The saved request was preserved. ${name} is not accepting work (Viewer only).`;
      }
    }
    return 'The saved request was preserved. Workspace permission for this computer was removed.';
  }

  function holdQueuedTurn(lead, item, statusLine) {
    const resultUnread = item.opts?.workerResult && !lead.messages.some((message) => message.id === item.userId);
    if (item.statusLine === statusLine && !resultUnread) return;
    const previous = item.statusLine;
    const messages = lead.messages;
    item.statusLine = statusLine;
    if (resultUnread) lead.messages = [...messages, workerResultMessage(item)];
    if (store.saveSync(state)) broadcast('state');
    else {
      lead.messages = messages;
      if (previous === undefined) delete item.statusLine;
      else item.statusLine = previous;
    }
  }

  function drainLeadQueue(lead, { startupPreview = false } = {}) {
    const item = lead.queue?.[0];
    if (!item || (!runtimeReady && !startupPreview) || !leadIsAvailable(lead) || leadIsBusy(lead)) return;
    const placement = workerComputerAllowed(lead, lead.computerId || LOCAL_COMPUTER_ID);
    if (!placement.allowed && !placement.awaiting) {
      if (deferQueuedTurnForConnectCatalog(lead)) return;
      skipQueuedTurn(lead, item, queuedTurnPlacementSkipText(lead));
      return;
    }
    const route = leadTurnRoute(lead);
    const routeChanged = item.route
      ? routePlacementChanged(route, item.route)
      : Boolean(item.opts?.workerResult);
    if (unresolvedCliRuns.has(item.id)) {
      skipQueuedTurn(lead, item, 'The saved request was preserved. The old process could not be confirmed stopped.');
      return;
    }
    if (leadRemoteStopPending(lead, route.computerId || LOCAL_COMPUTER_ID)) {
      holdForLeadRemoteStop(lead, item);
      return;
    }
    if ((item.execMode && item.execMode !== state.execMode) || routeChanged || (item.attempt && !state.resumeOnRestart)) {
      skipQueuedTurn(lead, item, 'The saved request was preserved. Automatic execution was skipped because its execution settings changed.');
      return;
    }
    if (!placement.allowed) {
      deferQueuedTurnForConnectCatalog(lead);
      holdQueuedTurn(lead, item, `Waiting for ${displayComputerName(placement.awaiting)} to reconnect.`);
      return;
    }
    const switched = Boolean(item.route) && routeModelChanged(route, item.route);
    // A parked turn prefers the newly selected vendor; TELogins still picks the account.
    const picked = item.wait ? pickParkedSubscription(switched ? { ...item.wait, provider: lead.provider } : item.wait) : null;
    if (item.wait && !picked) return;
    if (item.wait && (!lead.messages.some(({ id }) => id === item.wait.replyId)
      || !lead.messages.some(({ id }) => id === item.wait.userId)
      || !lead.workers.some(({ id }) => id === item.wait.workerId))) {
      skipQueuedTurn(lead, item, 'The saved request was preserved. Its waiting transcript or worker receipt was missing.');
      return;
    }
    let grant = admitLeadTurn(lead);
    if (!grant.ok) {
      const spilled = tryAdmitSpilloverLeadTurn(lead, grant, item.opts);
      if (spilled?.ok) grant = spilled;
    }
    if (!grant.ok) {
      holdQueuedTurn(lead, item, grant.message);
      return;
    }
    const turnItem = switched ? rebindQueuedTurn(lead, item, route) : item;
    const attempt = stageLeadTurn(lead, item.text, turnItem.opts, turnItem, picked, grant.release, grant.spillTarget || null);
    if (!store.saveSync(state)) {
      attempt.rollback();
      return;
    }
    attempt.start();
    return activeRuns.get(lead.id);
  }

  function finishLeadTurn(lead, { durable = false } = {}) {
    const saved = durable && store.saveSync(state);
    if (!saved) saveState();
    broadcast('state');
    scheduleLeadQueue(lead);
    return saved;
  }

  const signInBusy = new Set();
  const SIGN_IN_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'into', 'from', 'that', 'this', 'need', 'needs', 'get',
    'got', 'out', 'our', 'your', 'you', 'please', 'sign', 'log', 'login', 'logged', 'account', 'site', 'website', 'page',
    'now', 'again', 'can', 'want', 'make', 'sure', 'use', 'using', 'open', 'release', 'where', 'what', 'card', 'computer']);
  // Owner 2026-12-05: "whenever a user enters /sign-in, TEHarness itself shows a TEVault
  // card or a Computer card, every time ... on every provider, every model and every
  // computer". The Computer card and the TEVault scope belong to the hub and the lead's
  // workspace, so a lead on a paired or SSH computer (or in preview) gets the same card,
  // opened on this hub computer.
  function signInScope(lead) {
    if (!state.leads.includes(lead) || !leadIsAvailable(lead) || !leadPlacementAllowed(lead))
      throw new Error('This lead is no longer available.');
    if (state.execMode !== 'live-cli')
      throw new Error('Switch to live mode to open the sign-in browser and TEVault.');
    const passkeyAllowed = passkeySharingManager.isWorkspacePasskeyAllowed(lead.workspaceId || state.defaultWorkspaceId);
    const scope = resolveWorkspaceVault({ stateDir, workspaces: state.workspaces, defaultWorkspaceId: state.defaultWorkspaceId,
      workspaceId: lead.workspaceId, passkeyAllowed });
    return { ...scope, ownerVaultAllowed: scope.vaultScope === 'user' && !scope.vaultDir && Boolean(scope.workspaceId) };
  }

  const signInBrowser = options.signInBrowser || (async (...args) =>
    (await import('../tui/computer/browser-sign-in.mjs')).signInBrowser(...args));
  const browserProviders = new Set(['claude', 'codex', 'grok', 'antigravity']);
  // Only a local lead whose CLI has the TEVault and browser tools can continue a
  // request inside the signed-in site. Other leads (custom, BYO local) get the
  // verified sign-in and a plain note instead of a turn they cannot carry out.
  const canContinueWebsiteTask = lead => browserProviders.has(lead.provider) && (lead.computerId || 'local') === 'local';
  const NO_BROWSER_CONTINUATION = ' This lead has no browser tools, so it did not continue the request. ' +
    'Send the request to a Claude, Codex, Grok or Antigravity Work lead to continue it signed in.';
  const remoteSignInLead = lead => (lead.computerId || 'local') !== 'local';
  const noContinuationNote = lead => remoteSignInLead(lead)
    ? ' This lead runs on ' + displayComputerName(lead.computerId) + ', which cannot use this hub browser session, so it did not continue the request there.'
    : NO_BROWSER_CONTINUATION;
  // Where the card opens, said on the card when it is not the lead's own computer.
  const hubCardNote = lead => 'Opens on this hub computer: ' + displayComputerName(lead.computerId) +
    ' (where this lead runs) cannot show the browser card here.';
  // The hub runs the Computer card, TEVault fill and verification itself, so any
  // live local lead can use it, whatever its provider (TECI and custom included).
  function hubCardSignIn(lead) {
    try { signInScope(lead); return true; } catch { return false; }
  }
  // Saved TEVault hostnames for this lead's workspace, given to the lead as context;
  // null when TEVault cannot answer within 3 seconds.
  async function savedSitesFor(lead) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000, null); timer.unref?.(); });
    try { return await Promise.race([savedSiteNames(signInScope(lead)), timeout]); }
    catch { return null; } finally { clearTimeout(timer); }
  }

  function clearUnsavedWebsiteLogin(message) {
    if (message.vaultLoginSaved) return;
    delete message.vaultLoginSite;
    delete message.vaultLoginWorkspaceId;
    delete message.signInId;
  }

  function markBrowserWaiting(message, flow, lead) {
    message.turnStatus = 'waiting-for-sign-in';
    if (flow.browserReceipt?.reason === 'passkey_pending') {
      message.passkeyPending = true;
    } else {
      delete message.passkeyPending;
    }
    if (needsPrivateLogin(flow, flow.browserReceipt)) {
      Object.assign(message, { vaultLoginSite: flow.site, vaultLoginWorkspaceId: lead.workspaceId || null, signInId: flow.id });
    } else {
      clearUnsavedWebsiteLogin(message);
    }
  }

  // Queues the operator's request to run signed in. Returns false when this lead
  // cannot continue a website task, so the caller reports the verified sign-in alone.
  function enqueueSignedInTask(lead, flow, receipt) {
    if (!flow.originalTask) return true;
    if (!canContinueWebsiteTask(lead)) return false;
    const resumedPrompt = flow.formCompletion
      ? buildFormCompletionWorkflowPrompt(flow.originalTask, {
          signedIn: flow.site,
          signedInCardId: flow.cardId || null,
        })
      : (flow.workflowPrompt
        ? buildSignInWorkflowPrompt(flow.originalTask, { signedIn: flow.site })
        : flow.originalTask);
    lead.queue = [...(lead.queue || []), {
      id: 'q_' + crypto.randomUUID(), at: nowIso(), text: flow.originalTask, execMode: state.execMode,
      route: leadTurnRoute(lead), opts: { mode: 'ACT', localWebsiteTask: true,
        ...(flow.formCompletion ? { formCompletionWorkflow: true } : {}),
        promptOverride: browserSignInMessage(flow, receipt) + ' Continue the original task with that account. ' +
          'Check the account in the tool you use before acting.\n\n' + resumedPrompt },
    }];
    return true;
  }

  // Persist the attempt before crossing into the browser. A restarted or
  // retried turn can inspect the original card without submitting twice.
  async function inspectSignIn(lead, flow, { observeOnly = false, stillCurrent = () => true } = {}) {
    const scope = signInScope(lead);
    const current = () => !closing && lead.signInWorkflow === flow &&
      scope.workspaceId === flow.workspaceId && scope.vaultScope === flow.vaultScope && stillCurrent();
    if (!current() || signInBusy.has(lead.id)) throw new Error('The browser request changed.');
    signInBusy.add(lead.id);
    try {
      const checkOnly = observeOnly || flow.browserAttempted === true;
      if (!checkOnly) {
        flow.browserAttempted = true;
        if (!store.saveSync(state)) {
          delete flow.browserAttempted;
          throw new Error('Could not save the browser request.');
        }
      }
      let raw;
      try { raw = await signInBrowser(flow, scope, { observeOnly: checkOnly, fillAllowed: flow.fillAllowed !== false }); }
      catch { raw = { cardId: flow.cardId, reason: 'unavailable' }; }
      const fresh = signInScope(lead);
      if (!current() || fresh.workspaceId !== scope.workspaceId || fresh.vaultScope !== scope.vaultScope)
        throw new Error('The sign-in workspace changed.');
      const receipt = browserSignInResult(flow, raw);
      const previous = flow.browserReceipt;
      if (previous?.state === receipt.state && previous.reason === receipt.reason &&
          previous.account === receipt.account && previous.url === receipt.url &&
          previous.passkey?.connected === receipt.passkey?.connected &&
          previous.passkey?.operationPending === receipt.passkey?.operationPending) return previous;
      flow.browserReceipt = receipt;
      if (!store.saveSync(state)) { flow.browserReceipt = previous; throw new Error('Could not save browser verification.'); }
      return receipt;
    } finally { signInBusy.delete(lead.id); }
  }

  // Apply one card-bound receipt to its request message. The local sign-in run
  // and the background observer share this, so both produce the same text,
  // verification check and resumed original task.
  const passkeyCardFallbackMs = Number.isFinite(options.passkeyCardFallbackMs) ? options.passkeyCardFallbackMs : 45000;
  function applyBrowserReceipt(lead, flow, msg, receipt, { force = false, observedHumanStep = false } = {}) {
    if (lead.signInWorkflow !== flow) return false;
    const local = msg.localSignIn ? { placement: 'local-only',
      elapsedSec: Number(Math.max(0.05, (Date.now() - Date.parse(msg.at)) / 1000 || 0.05).toFixed(2)) } : {};
    if (receipt.state !== 'signed_in') {
      let flowChanged = false;
      if (receipt.reason === 'passkey_pending') {
        if (!flow.passkeyPendingAt) { flow.passkeyPendingAt = Date.now(); flowChanged = true; }
        if (receipt.passkey?.operationPending && !flow.passkeySeenOperation) { flow.passkeySeenOperation = true; flowChanged = true; }
        const elapsed = Date.now() - flow.passkeyPendingAt;
        const timedOut = elapsed >= passkeyCardFallbackMs;
        const endedUnfinished = Boolean(flow.passkeySeenOperation && receipt.passkey?.operationPending === false && elapsed >= 5000);
        if ((timedOut || endedUnfinished) && !flow.passkeyCardFallback) { flow.passkeyCardFallback = true; flowChanged = true; }
      } else if (flow.passkeyPendingAt || flow.passkeySeenOperation || flow.passkeyCardFallback) {
        delete flow.passkeyPendingAt;
        delete flow.passkeySeenOperation;
        delete flow.passkeyCardFallback;
        flowChanged = true;
      }
      markBrowserWaiting(msg, flow, lead);
      const nextText = browserSignInMessage(flow, receipt);
      const statusChanged = !leadIsBusy(lead) && lead.status !== 'waiting-for-sign-in';
      if (statusChanged) lead.status = 'waiting-for-sign-in';
      if (force || msg.text !== nextText || statusChanged) {
        flow.phase = 'waiting';
        msg.text = nextText;
        if (msg.localSignIn) msg.contract = { ...msg.contract, ...local, status: 'waiting-for-sign-in',
          checks: [{ name: 'browser-account-verified', pass: false }] };
        finishLeadTurn(lead, { durable: true });
      } else if (flowChanged) {
        store.saveSync(state);
      }
      return false;
    }
    const oldQueue = lead.queue;
    const oldLeadStatus = lead.status;
    const original = { ...msg };
    const worker = lead.workers?.find(w => w.id === msg.workerId);
    const oldWorkerStatus = worker?.status, oldWorkerChecks = worker?.checks;
    msg.text = browserSignInMessage(flow, receipt);
    msg.turnStatus = 'done';
    msg.completedAt = nowIso();
    delete msg.passkeyPending;
    clearUnsavedWebsiteLogin(msg);
    msg.browserSignIn = receipt;
    if (observedHumanStep) msg.completedBrowserStep = { workspaceId: flow.workspaceId, vaultScope: flow.vaultScope };
    msg.contract = { ...original.contract, ...local, status: 'verified', checks: [{ name: 'browser-account-verified', pass: true }] };
    msg.steps = msg.steps?.map((step, index) => index === 3 ? { ...step, status: 'done', detail: 'Browser account verified' } : step);
    if (worker) { worker.status = 'done'; worker.checks = msg.contract.checks; }
    if (lead.status === 'waiting-for-sign-in') lead.status = 'ready';
    if (!enqueueSignedInTask(lead, flow, receipt)) msg.text += noContinuationNote(lead);
    lead.signInWorkflow = null;
    if (!store.saveSync(state)) {
      lead.signInWorkflow = flow;
      lead.queue = oldQueue;
      lead.status = oldLeadStatus;
      Object.assign(msg, original);
      if (!('browserSignIn' in original)) delete msg.browserSignIn;
      if (!('completedBrowserStep' in original)) delete msg.completedBrowserStep;
      if (worker) { worker.status = oldWorkerStatus; worker.checks = oldWorkerChecks; }
      return false;
    }
    broadcast('state');
    scheduleLeadQueue(lead);
    return true;
  }

  // Strong fallback for the rare case where the deterministic browser path
  // itself fails: the card is unreachable, or it still cannot read the account
  // after the person asked to check again. Hand the same request once to a full
  // frontier turn that signs in through TEVault's own browser session.
  // Person-only states (login form waiting for a saved login, MFA/passkey or
  // CAPTCHA challenge, wrong account) never escalate: a model cannot finish
  // them and would only spend tokens. Background observation never escalates.
  function escalateSignIn(lead, flow, msg, receipt) {
    if (needsPrivateLogin(flow, receipt) || flow.formCompletion || options.signInFrontierFallback === false || flow.frontierFallback || receipt.state === 'signed_in' ||
        lead.signInWorkflow !== flow || !browserProviders.has(lead.provider) || remoteSignInLead(lead)) return false;
    if (receipt.reason !== 'unavailable' && !(receipt.reason === 'unverified' && (flow.unverifiedChecks || 0) >= 2)) return false;
    const account = flow.account ? ' and exact account ' + flow.account : '';
    const prompt = 'The local TEHarness sign-in could not finish ' + flow.site + ' (' + receipt.reason + '). ' +
      'Sign in to ' + flow.url + ' through TEVault (vault_ensure_auth with site ' + flow.site + account + '), ' +
      'then confirm on the site which account is signed in. Never ask for passwords or codes in chat. ' +
      'If a person must act (passkey, MFA, CAPTCHA or a missing saved login), say exactly what to do and end with ' +
      '[TEHarness sign-in: ' + flow.site + '].' +
      (flow.originalTask ? ' After the account is confirmed, continue the original task.\n\n' + flow.originalTask : '');
    const before = { text: msg.text, turnStatus: msg.turnStatus, contract: msg.contract };
    flow.frontierFallback = true;
    lead.signInWorkflow = null;
    msg.text = 'The local browser check could not finish (' + receipt.reason + '). Continuing with a full agent through TEVault.' +
      (flow.cardId ? '\n[TEHarness computer: ' + flow.cardId + ']' : '');
    msg.turnStatus = 'done';
    msg.completedAt = nowIso();
    msg.contract = { ...msg.contract, status: 'escalated', checks: [{ name: 'browser-account-verified', pass: false }] };
    const accepted = submitLeadMessages([lead], 'Continue sign-in to ' + flow.site + ' with a full agent', {
      mode: 'ACT', localWebsiteTask: true, promptOverride: prompt, messageRole: 'system', messageKind: 'sign-in-fallback',
    });
    if (!accepted) {
      lead.signInWorkflow = flow;
      delete flow.frontierFallback;
      Object.assign(msg, before);
      return false;
    }
    broadcast('state');
    return true;
  }

  // Run an assisted sign-in step in the hub itself. The card, TEVault fill and
  // destination verification are deterministic, so routine sign-in needs no
  // model turn. inspectSignIn persists the attempt before any fill, so a restart
  // observes the same card instead of submitting again.
  async function runLocalSignIn(lead, flow, { escalate = true } = {}) {
    if (lead.signInWorkflow !== flow || flow.phase !== 'browser' || !flow.messageId) return null;
    const msg = lead.messages.find(m => m.id === flow.messageId);
    if (!msg) return null;
    const pendingObs = browserObservations.get(flow);
    if (pendingObs) {
      await pendingObs.catch(() => {});
      if (lead.signInWorkflow !== flow || flow.phase !== 'browser') return null;
    }
    for (let wait = 0; wait < 10 && signInBusy.has(lead.id) && lead.signInWorkflow === flow && flow.phase === 'browser'; wait += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (lead.signInWorkflow !== flow || flow.phase !== 'browser') return null;
    let receipt;
    try { receipt = await inspectSignIn(lead, flow); }
    catch {
      // Busy or temporarily changed: the observer retries a still-current request.
      if (lead.signInWorkflow !== flow && msg.turnStatus === 'working') {
        msg.turnStatus = 'done';
        msg.completedAt = nowIso();
        msg.text = 'A newer sign-in request replaced this one.';
        finishLeadTurn(lead, { durable: true });
      }
      return null;
    }
    if (lead.signInWorkflow !== flow) return receipt;
    if (receipt.reason === 'unverified') flow.unverifiedChecks = (flow.unverifiedChecks || 0) + 1;
    applyBrowserReceipt(lead, flow, msg, receipt, { force: true });
    if (escalate) escalateSignIn(lead, flow, msg, receipt);
    return receipt;
  }

  const pendingLocalSignIns = new WeakSet();
  function startLocalSignIn(lead, flow) {
    pendingLocalSignIns.add(flow);
    setImmediate(() => {
      runLocalSignIn(lead, flow)
        .catch(() => {})
        .finally(() => { pendingLocalSignIns.delete(flow); });
    });
  }

  // A person can finish a passkey, MFA or sign-in screen in the card. Observe
  // that same card while it is waiting, including after the hub restarts. A
  // persisted request whose browser attempt never started (hub stopped between
  // acceptance and the attempt) starts exactly once here.
  const browserObservations = new WeakMap();
  const browserCompletionReply = text => /^(?:done|i['’]?m done)[.!]?$/i.test(text.trim());
  // When the user replies while an observation is running both should receive
  // the same outcome. Publish the receipt before unblocking that reply.
  async function observeBrowserStep(lead, flow, msg, interrupted) {
    const observedHumanStep = flow.phase === 'waiting' && msg.turnStatus === 'waiting-for-sign-in' &&
      ['challenge', 'passkey_pending', 'passkey_unavailable', 'login_required', 'wrong_account', 'unverified'].includes(flow.browserReceipt?.reason);
    const receipt = flow.browserReceipt?.state === 'signed_in' ? flow.browserReceipt :
      await inspectSignIn(lead, flow, { observeOnly: true });
    if (flow.savedLoginAfterChallenge && receipt.reason === 'login_required' && lead.signInWorkflow === flow) {
      const next = { ...flow, phase: 'browser' };
      delete next.savedLoginAfterChallenge;
      delete next.browserAttempted;
      lead.signInWorkflow = next;
      if (store.saveSync(state)) startLocalSignIn(lead, next);
      else lead.signInWorkflow = flow;
      return;
    }
    applyBrowserReceipt(lead, flow, msg, receipt, { force: interrupted, observedHumanStep });
  }

  let observingBrowser = false;
  async function observeWaitingBrowsers() {
    if (closing || observingBrowser || !runtimeReady) return;
    observingBrowser = true;
    try {
      for (const lead of state.leads) {
        const flow = lead.signInWorkflow;
        if (!flow?.assisted || !flow.messageId || signInBusy.has(lead.id) || pendingLocalSignIns.has(flow) ||
            lead.inflight?.opts?.browserSignIn === flow.id || lead.queue?.some(item => item.opts?.browserSignIn === flow.id)) continue;
        const msg = lead.messages.find(m => m.id === flow.messageId);
        if (!msg) continue;
        if (flow.phase === 'browser' && !flow.browserAttempted && msg.localSignIn) {
          await runLocalSignIn(lead, flow);
          continue;
        }
        const interrupted = flow.phase === 'browser' && flow.browserAttempted;
        if (!interrupted && (flow.phase !== 'waiting' || (flow.browserReceipt?.reason === 'unavailable' && !needsPrivateLogin(flow, flow.browserReceipt)) ||
            !flow.browserReceipt)) continue;
        const observation = observeBrowserStep(lead, flow, msg, interrupted);
        browserObservations.set(flow, observation);
        try { await observation; }
        catch { /* Re-check on the next sweep if the request still exists. */ }
        finally { browserObservations.delete(flow); }
      }
    } finally { observingBrowser = false; }
  }
  triggerBrowserObservation = () => { void observeWaitingBrowsers(); };
  const browserObserver = setInterval(observeWaitingBrowsers, options.browserObservationIntervalMs || 10000);
  browserObserver.unref();
  const passkeyObserver = setInterval(() => {
    if (state.leads.some(l => l.signInWorkflow?.assisted && l.signInWorkflow.phase === 'waiting' && l.signInWorkflow.browserReceipt?.reason === 'passkey_pending')) {
      void observeWaitingBrowsers();
    }
  }, Math.min(2000, options.browserObservationIntervalMs || 2000));
  passkeyObserver.unref();

  function performRequestedBrowserAction(lead, run) {
    if (!run.browserToolPromise) {
      const flow = lead.signInWorkflow;
      flow.messageId = run.assistantMsg.id;
      run.browserToolPromise = inspectSignIn(lead, flow, {
        stillCurrent: () => activeRuns.get(lead.id) === run && !run.cancelled && lead.inflight?.opts?.browserSignIn === flow.id,
      });
    }
    return run.browserToolPromise;
  }

  async function handleBrowserTool(req, res, leadId) {
    const supplied = req.headers[RUN_TOKEN_HEADER];
    const lead = state.leads.find(row => row.id === leadId);
    const run = activeRuns.get(leadId);
    const flow = lead?.signInWorkflow;
    const valid = () => run && activeRuns.get(leadId) === run && !run.cancelled && run.browserSignIn === flow?.id &&
      flow?.assisted && lead.inflight?.opts?.browserSignIn === flow.id && browserProviders.has(lead.provider) &&
      typeof supplied === 'string' && RUN_TOKEN_PATTERN.test(supplied) && run.signInToken &&
      crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(run.signInToken));
    if (req.method !== 'POST' || !isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined ||
        req.headers.forwarded || req.headers['x-forwarded-for'] || !valid()) {
      return sendJson(res, 403, { ok: false, message: 'Use the current workspace browser request.' });
    }
    try {
      const receipt = await performRequestedBrowserAction(lead, run);
      return sendJson(res, 200, { ok: true, message: browserSignInMessage(flow, receipt) });
    } catch { return sendJson(res, 409, { ok: false, message: 'The browser request is busy or no longer current.' }); }
  }

  function acknowledgeBrowserStep(lead, text, request, confirmed) {
    const userMsg = { id: 'm_' + crypto.randomUUID(), role: 'user', at: nowIso(), text };
    const assistantMsg = { id: 'm_' + crypto.randomUUID(), role: 'assistant', at: nowIso(), streaming: false,
      turnStatus: 'done', localSignIn: true, acknowledgedMessageId: confirmed.id,
      text: confirmed.text, browserSignIn: confirmed.browserSignIn };
    const before = lead.messages, receipts = state.messageReceipts;
    lead.messages = [...before, userMsg, assistantMsg];
    if (request.id) state.messageReceipts = { ...receipts, [request.id]: { signature: request.signature,
      accepted: { leadId: lead.id, userMsg: { id: userMsg.id }, assistantMsg: { id: assistantMsg.id } } } };
    if (!store.saveSync(state)) {
      lead.messages = before;
      state.messageReceipts = receipts;
      return { status: 503, body: { ok: false, message: 'Could not save the sign-in acknowledgement.' } };
    }
    broadcast('state');
    return { status: 200, body: { ok: true, leadId: lead.id, userMsg, assistantMsg } };
  }

  async function handleWebsiteAccess(lead, text, request, { originalTask = '', displayText = '', workflowPrompt = false, formCompletion = false, auto = false } = {}) {
    const reset = isWebsitePasswordReset(text);
    const workflow = reset ? 'resetPasswordWorkflow' : 'signInWorkflow';
    if (!reset) {
      const observing = browserObservations.get(lead.signInWorkflow);
      if (observing) await observing.catch(() => {});
    }
    if (signInBusy.has(lead.id)) return { status: 409, body: { ok: false, message: 'Sign-in is updating. Retry shortly.' } };
    signInBusy.add(lead.id);
    try {
      const scope = signInScope(lead);
      const prior = lead[workflow];
      const context = currentWebsiteContext(lead.messages, lead.workspaceId || null);
      const last = context.blocker || lead.messages.at(-1)?.signInBlocker;
      const origin = last && last.workspaceId === (lead.workspaceId || null) && lead.messages.find(m => m.id === last.userId && m.role === 'user');
      const scopedSignIn = lead.signInWorkflow?.workspaceId === scope.workspaceId &&
        lead.signInWorkflow?.vaultScope === scope.vaultScope ? lead.signInWorkflow : null;
      const pendingSignIn = scopedSignIn
        ? { site: scopedSignIn.site, url: scopedSignIn.url, account: scopedSignIn.account }
        : (origin ? { site: last.site, url: null, account: null } : null);
      const blockedTask = origin && { site: last.site, text: origin.text };
      const legacyCheck = prior?.assisted && /^\/sign-in\s+(?:retry|verified)\s+(\S+)(?:\s|$)/i.exec(text);
      if (legacyCheck && legacyCheck[1] !== prior.id) throw new Error('This sign-in request is no longer current.');
      const assisted = !reset && (isAssistedSignIn(text) || Boolean(legacyCheck));
      if (!reset && prior?.assisted && (lead.inflight?.opts?.browserSignIn === prior.id ||
          lead.queue?.some(item => item.opts?.browserSignIn === prior.id) ||
          (prior.phase === 'browser' && lead.messages.find(m => m.id === prior.messageId)?.turnStatus === 'working')))
        throw new Error('This browser sign-in is already running.');
      const step = reset
        ? await advanceWebsitePasswordReset({ text, prior, scope, pendingSignIn })
        : assisted ? await prepareAssistedSignIn({ text: legacyCheck ? '/sign-in' : text, prior, scope, blockedTask, contextText: context.text || '', userContext: context.userText || '' })
        : await advanceWebsiteSignIn({ text, prior, scope, blockedTask });
      const current = signInScope(lead);
      if (current.workspaceId !== scope.workspaceId || current.vaultScope !== scope.vaultScope || lead[workflow] !== prior)
        throw new Error('The sign-in workspace changed.');
      if (step.dispatch) {
        // The hub runs the card check, TEVault fill and destination verification
        // itself, so routine sign-in starts no model turn. The flow, messages and
        // request receipt commit together; the browser step starts after this
        // request releases signInBusy.
        const flow = step.flow;
        // The prompt the operator just sent is the task to run once signed in.
        if (originalTask) {
          flow.originalTask = String(originalTask);
          flow.workflowPrompt = workflowPrompt;
          if (formCompletion) flow.formCompletion = true;
        }
        const userMsg = { id: 'm_' + crypto.randomUUID(), role: 'user', at: nowIso(),
          text: String(displayText || '').trim() || 'Sign me in to ' + flow.site };
        const signInCard = await buildSignInCard(lead, { flow });
        const assistantMsg = { id: 'm_' + crypto.randomUUID(), role: 'assistant', at: nowIso(), streaming: false,
          turnStatus: 'working', localSignIn: true, signInCard,
          text: 'Signing in to ' + flow.site + (flow.account ? ' as ' + flow.account : '') + '…' +
            (flow.cardId && (flow.formCompletion || signInCard.kind === 'computer') ? '\n[TEHarness computer: ' + flow.cardId + ']' : '') };
        flow.messageId = assistantMsg.id;
        const prevMessages = lead.messages;
        const prevReceipts = state.messageReceipts;
        lead[workflow] = flow;
        lead.messages = auto ? [...prevMessages, assistantMsg] : [...prevMessages, userMsg, assistantMsg];
        if (request.id) state.messageReceipts = { ...prevReceipts, [request.id]: { signature: request.signature,
          accepted: { leadId: lead.id, userMsg: { id: userMsg.id }, assistantMsg: { id: assistantMsg.id } } } };
        if (!store.saveSync(state)) {
          lead[workflow] = prior; lead.messages = prevMessages; state.messageReceipts = prevReceipts;
          throw new Error('Could not save the browser request.');
        }
        broadcast('state');
        startLocalSignIn(lead, flow);
        return { status: 200, body: { ok: true, leadId: lead.id, userMsg, assistantMsg } };
      }
      const userMsg = { id: 'm_' + crypto.randomUUID(), role: 'user', at: nowIso(), text: signInUserText(text, displayText) };
      const assistantMsg = { id: 'm_' + crypto.randomUUID(), role: 'assistant', at: nowIso(), streaming: false, text: step.message,
        ...(step.verified ? {} : { signInCard: await buildSignInCard(lead, { reset, flow: step.flow, need: step.need, hints: step.hints, requestText: text }) }) };
      if (reset && origin) assistantMsg.signInBlocker = last;
      if (step.flow?.phase === 'save') {
        Object.assign(assistantMsg, {
          vaultLoginSite: step.flow.site,
          vaultLoginWorkspaceId: lead.workspaceId || null,
          [reset ? 'resetPasswordId' : 'signInId']: step.flow.id,
        });
      }
      const prevMessages = lead.messages;
      const prevReceipts = state.messageReceipts;
      if (originalTask && step.flow && !step.verified) {
        step.flow.originalTask = String(originalTask);
        step.flow.workflowPrompt = workflowPrompt;
        if (formCompletion) step.flow.formCompletion = true;
      }
      lead[workflow] = step.verified ? null : step.flow;
      lead.messages = auto ? [...prevMessages, assistantMsg] : [...prevMessages, userMsg, assistantMsg];
      const rollback = () => { lead[workflow] = prior; lead.messages = prevMessages; state.messageReceipts = prevReceipts; };
      if (step.verified && step.flow.originalTask) {
        const access = step.verified === 'connector' && step.connection?.handle && step.connection?.endpoint
          ? 'Continue the original task only with the verified account-bound connector ' +
            step.connection.handle + ' at ' + step.connection.endpoint + '. Use the provider’s official workflow for MFA. ' +
            'If it lacks the required access, end with [TEHarness sign-in: ' + step.flow.site + '].'
          : (step.verified === 'connector'
            ? 'Continue the original task using the verified official connector. If it lacks the required access, end with [TEHarness sign-in: ' + step.flow.site + '].'
            : 'The operator confirmed the account in Firefox. Independently verify the same account before using any official connector. If access is still blocked, end with [TEHarness sign-in: ' + step.flow.site + '].');
        const prompt = step.message + ' ' + access + ' Report completion only after verifying the task outcome.\n\n' + step.flow.originalTask;
        const accepted = submitLeadMessages([lead], step.flow.originalTask, { promptOverride: prompt }, { request });
        if (!accepted) { rollback(); throw new Error('Could not save the resumed request.'); }
        broadcast('state');
        return { status: accepted[0].queued ? 202 : 200, body: { ok: true, ...accepted[0] } };
      }
      const accepted = { leadId: lead.id, userMsg, assistantMsg };
      if (request.id) state.messageReceipts = { ...prevReceipts, [request.id]: { signature: request.signature,
        accepted: { leadId: lead.id, userMsg: { id: userMsg.id }, assistantMsg: { id: assistantMsg.id } } } };
      if (!store.saveSync(state)) { rollback(); throw new Error('Could not save sign-in progress.'); }
      broadcast('state');
      return { status: 200, body: { ok: true, ...accepted } };
    } catch (error) {
      return { status: 409, body: { ok: false, message: error.message } };
    } finally { signInBusy.delete(lead.id); }
  }

  // A /sign-in or /form-completion workflow turn ended on a website sign-in blocker:
  // open the assisted Computer card for that site and resume the operator's request once signed in.
  function openBlockerSignInCard(lead, blockerMsg, userId, { formCompletion = false } = {}) {
    const site = blockerMsg.signInBlocker?.site;
    const original = lead.messages.find(m => m.id === userId && m.role === 'user')?.text || '';
    const task = original.replace(/^\/(?:sign-in|form-completion)(?:\s+|$)/i, '').trim() || 'Continue the current task.';
    const fallback = note => {
      if (!lead.messages.includes(blockerMsg)) return;
      blockerMsg.text = 'Sign-in required at ' + site + '.';
      store.saveSync(state);
      broadcast('state');
      void refineBlockerCard(lead, blockerMsg, { note });
    };
    if (!site || closing) return;
    handleWebsiteAccess(lead, '/sign-in ' + (blockerMsg.signInBlocker.url || 'https://' + site + '/'), {}, { originalTask: task, workflowPrompt: true, formCompletion, auto: true })
      .then(result => { if (result.status !== 200 || !result.body?.ok) fallback(result.body?.message || ''); })
      .catch(() => fallback(''));
  }

  // Step replies show the operator's own request as typed; a bare command, a legacy
  // verb or a pasted address with a query or login part stays masked, as before.
  function signInUserText(text, displayText = '') {
    if (isWebsitePasswordReset(text)) return '/reset-password';
    return signInDisplayText(displayText);
  }

  // Candidate websites for the site card: the request's own hosts, the pending
  // sign-in, the conversation's blockers, saved TEVault sites matching the request,
  // sites in recent messages, then the other saved TEVault sites. Hostnames only.
  async function signInCandidates(lead, { hints = [], requestText = '' } = {}) {
    const ws = lead.workspaceId || null;
    const out = [];
    const variant = host => host.startsWith('www.') ? host.slice(4) : 'www.' + host;
    const add = (host, source) => {
      const site = String(host || '').toLowerCase().replace(/\.$/, '');
      if (!validHost(site) || out.length >= 12 || out.some(c => c.site === site || c.site === variant(site))) return;
      out.push({ site, source });
    };
    for (const host of hints) add(host, 'request');
    const flow = lead.signInWorkflow;
    if (flow?.site && flow.workspaceId === ws) add(flow.site, 'pending');
    const recent = (lead.messages || []).filter(m => (m.workspaceId === undefined || m.workspaceId === ws) &&
      (m.role === 'user' || m.role === 'assistant')).slice(-16).reverse();
    for (const m of recent) if (m.signInBlocker?.workspaceId === ws) add(m.signInBlocker.site, 'blocker');
    const saved = await savedSitesFor(lead);
    const words = String(requestText).replace(/^\/\S+/, '').toLowerCase().split(/[^a-z0-9-]+/)
      .filter(word => word.length >= 3 && !SIGN_IN_STOP_WORDS.has(word));
    const matches = site => words.some(word => site.split('.').slice(0, -1)
      .some(label => label.startsWith(word) || (label.length >= 3 && word.startsWith(label))));
    if (Array.isArray(saved)) for (const site of saved.filter(matches)) add(site, 'saved');
    for (const m of recent) for (const host of signInSiteHints(m.text || '')) add(host, 'recent');
    if (Array.isArray(saved)) for (const site of saved) add(site, 'saved');
    if (Array.isArray(saved)) for (const c of out) if (saved.includes(c.site) || saved.includes(variant(c.site))) c.saved = true;
    return out;
  }

  // The card every /sign-in and /reset-password answer carries (owner 2026-12-05).
  // A TEVault card when TEVault has a saved login or session for the site (an account
  // choice when there is more than one), otherwise a Computer card, otherwise a site
  // card with candidates. Labels, hostnames and card ids only: never a credential.
  async function buildSignInCard(lead, { reset = false, flow = null, need = null, hints = [], requestText = '', note = '' } = {}) {
    const remote = remoteSignInLead(lead);
    const notes = [remote ? hubCardNote(lead) : '', note].filter(Boolean).join(' ');
    const base = { command: reset ? '/reset-password' : '/sign-in', workspaceId: lead.workspaceId || null,
      host: remote ? 'hub' : 'lead', ...(notes ? { note: notes } : {}) };
    if (flow?.url && flow.site && need !== 'site') {
      const accounts = Array.isArray(flow.vaultAccounts)
        ? flow.vaultAccounts.filter(row => accountName(row?.label)).map(row => ({ label: row.label, login: Boolean(row.login), session: Boolean(row.session) }))
        : [];
      const saved = accounts.some(row => row.login || row.session);
      return { ...base, kind: saved ? 'tevault' : 'computer', site: flow.site, url: flow.url,
        ...(flow.account ? { account: flow.account } : {}), ...(accounts.length ? { accounts } : {}),
        ...(need === 'account' && Array.isArray(flow.choices) && flow.choices.length > 1 ? { choose: true } : {}),
        ...(flow.cardId ? { cardId: flow.cardId } : {}),
        ...(need === 'browser' ? { unavailable: true } : {}) };
    }
    return { ...base, kind: 'site', candidates: await signInCandidates(lead, { hints, requestText }) };
  }

  // A blocker the model named on an ordinary turn: the hub shows the card for that site.
  // It does not fill a login without the person's action (security as before); the card's
  // own action runs the hub sign-in.
  async function refineBlockerCard(lead, msg, { note = '' } = {}) {
    const blocker = msg.signInBlocker;
    if (!blocker?.site || !lead.messages.includes(msg)) return;
    const url = blocker.url || 'https://' + blocker.site + '/';
    let flow = { site: blocker.site, url, vaultAccounts: [] };
    try {
      const found = await signInSiteAccounts(blocker.site, signInScope(lead));
      const labels = [...new Set(found.rows.map(row => row.label).filter(accountName))];
      const moved = found.site !== blocker.site ? 'https://' + found.site + new URL(url).pathname : url;
      flow = { site: found.site, url: moved, vaultAccounts: labels.map(label => ({ label,
        login: found.rows.some(row => row.label === label && row.hasLogin),
        session: found.rows.some(row => row.label === label && row.hasSession) })) };
      if (labels.length > 1) flow.choices = labels;
      else if (labels.length === 1) flow.account = labels[0];
    } catch { /* TEVault unreadable: the Computer card still opens the site. */ }
    if (!lead.messages.includes(msg)) return;
    const cardId = /^\[TEHarness computer: ([a-f0-9]{32})\][ \t]*$/.exec(String(msg.text || '').trimEnd().split('\n').at(-1) || '')?.[1];
    if (cardId) flow.cardId = cardId;
    msg.signInCard = await buildSignInCard(lead, { flow, need: flow.choices ? 'account' : null, note });
    store.saveSync(state);
    broadcast('state');
  }

  // A request that names exactly one saved TEVault site by its own name ("check my
  // mailforge campaigns" with app.mailforge.ai saved, "get the npm release out" with
  // npmjs.com saved) resolves to that site. Generic host labels never count, and two
  // different matches resolve nothing.
  const WEAK_SITE_LABELS = new Set(['www', 'app', 'apps', 'mail', 'login', 'auth', 'accounts', 'account', 'dash',
    'dashboard', 'my', 'web', 'api', 'm', 'secure', 'sso', 'id', 'signin', 'home', 'portal-login']);
  async function savedSiteForRequest(lead, task) {
    const words = new Set(String(task).toLowerCase().split(/[^a-z0-9-]+/).filter(word => word.length >= 3 && !SIGN_IN_STOP_WORDS.has(word)));
    if (!words.size) return null;
    const saved = await savedSitesFor(lead);
    if (!Array.isArray(saved)) return null;
    const hits = new Set();
    for (const site of saved) {
      const labels = site.split('.').slice(0, -1).filter(label => !WEAK_SITE_LABELS.has(label));
      // The site's own name, or its common short form ('npm' for npmjs.com).
      if (labels.some(label => words.has(label) || [...words].some(word => word.length >= 3 &&
          label.startsWith(word) && label.length - word.length <= 2))) hits.add(site.replace(/^www\./, ''));
    }
    if (hits.size !== 1) return null;
    const [host] = hits;
    return saved.includes(host) ? host : 'www.' + host;
  }

  // Every user-entered /sign-in (and /reset-password) is answered by the hub with a card
  // in the same response: never a model turn, never a refusal toast, never "enter /sign-in".
  async function hubSignIn(lead, text, request, opts = {}) {
    for (let i = 0; i < 20 && signInBusy.has(lead.id); i++) await new Promise(resolve => setTimeout(resolve, 150));
    if (opts.originalTask && isWebsiteSignIn(text) && !signInSiteHints(opts.originalTask).length) {
      const named = await savedSiteForRequest(lead, opts.originalTask);
      const as = /\s+as\s+([\w.+@-]+)[.!]?$/i.exec(text)?.[1];
      if (named) text = '/sign-in https://' + named + '/' + (as && accountName(as) ? ' as ' + as : '');
    }
    const result = await handleWebsiteAccess(lead, text, request, opts);
    if (result.status < 300) return result;
    if (!state.leads.includes(lead) || !leadIsAvailable(lead) || !leadPlacementAllowed(lead) || result.status === 503) return result;
    return signInFallbackReply(lead, text, request, { ...opts, note: result.body?.message || '' });
  }

  async function signInFallbackReply(lead, text, request, { note = '', displayText = '' } = {}) {
    const reset = isWebsitePasswordReset(text);
    const current = reset ? lead.resetPasswordWorkflow : lead.signInWorkflow;
    const flow = current?.url && current.workspaceId === (lead.workspaceId || null) ? current : null;
    const input = text.replace(/^\/\S+\s*/, '');
    const signInCard = await buildSignInCard(lead, { reset, flow, hints: signInSiteHints(input), requestText: text, note });
    const userMsg = { id: 'm_' + crypto.randomUUID(), role: 'user', at: nowIso(), text: signInUserText(text, displayText) };
    const assistantMsg = { id: 'm_' + crypto.randomUUID(), role: 'assistant', at: nowIso(), streaming: false, turnStatus: 'done',
      signInCard, text: signInCard.site
        ? (reset ? 'Password recovery for ' : 'Sign-in to ') + signInCard.site + ' is open below.'
        : (reset ? 'Choose the website for password recovery.' : 'Choose the website to sign in to.') };
    const prevMessages = lead.messages, prevReceipts = state.messageReceipts;
    lead.messages = [...prevMessages, userMsg, assistantMsg];
    if (request?.id) state.messageReceipts = { ...prevReceipts, [request.id]: { signature: request.signature,
      accepted: { leadId: lead.id, userMsg: { id: userMsg.id }, assistantMsg: { id: assistantMsg.id } } } };
    if (!store.saveSync(state)) {
      lead.messages = prevMessages;
      state.messageReceipts = prevReceipts;
      return { status: 503, body: { ok: false, message: 'Could not save the sign-in card.' } };
    }
    broadcast('state');
    return { status: 200, body: { ok: true, leadId: lead.id, userMsg, assistantMsg } };
  }

  function checkMessageRequest(body, pathname, text, note = null) {
    const id = body.requestId;
    if (id === undefined) return {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
      return { status: 400, response: { ok: false, error: 'invalid_request_id', message: 'Invalid message request ID.' } };
    }
    // Resolve defaults and automatic routing only on the first acceptance.
    const targets = Array.isArray(body.leadIds) && body.leadIds.length
      ? [...new Set(body.leadIds.filter(value => typeof value === 'string'))].sort() : null;
    const intent = note ? [pathname, text, note.author, note.provider, note.tag, note.kind] : [pathname, text, targets,
      body.mode, body.model, body.effort, body.speed, body.parallelism, body.speedTier, body.allowAutoRoute, body.touchedFiles];
    if (body.busyAction || body.expectedReplyId) intent.push(body.busyAction, body.expectedReplyId);
    const signature = crypto.createHash('sha256').update(JSON.stringify(intent)).digest('hex');
    const prior = Object.hasOwn(state.messageReceipts || {}, id) && state.messageReceipts[id];
    if (!prior) return { id, signature };
    if (signature !== prior.signature) {
      return { status: 409, response: { ok: false, error: 'request_id_conflict', message: 'This request ID already belongs to a different message.' } };
    }
    const response = { ok: true, ...prior.accepted, replayed: true };
    if (response.leadIds || response.entry) response.state = fullSnapshot();
    else if (response.userMsg && response.assistantMsg) {
      const messages = state.leads.find(l => l.id === response.leadId)?.messages || [];
      response.userMsg = messages.find(m => m.id === response.userMsg.id) || response.userMsg;
      response.assistantMsg = messages.find(m => m.id === response.assistantMsg.id) || response.assistantMsg;
    }
    return { status: response.queued ? 202 : 200, response };
  }

  function submitLeadMessages(leads, text, opts, { boardEntry, request = {}, routeReceipt } = {}) {
    const broadcastBatch = Boolean(boardEntry);
    text = scrubWorkerRunTokens(text);
    const rollbacks = [];
    const starts = [];
    const outcomes = leads.map((lead) => {
      const queue = lead.queue || [];
      // In preview a broadcast can settle an earlier simulation immediately.
      // An existing FIFO backlog still takes precedence for this recipient.
      if (broadcastBatch && state.execMode === 'preview' && !queue.length) {
        activeRuns.get(lead.id)?.finishPreview?.();
      }
      const remoteHold = leadRemoteStopPending(lead, lead.computerId || LOCAL_COMPUTER_ID);
      let grant = leadIsBusy(lead) || queue.length || remoteHold ? null : admitLeadTurn(lead);
      if (grant && !grant.ok) {
        const spilled = tryAdmitSpilloverLeadTurn(lead, grant, opts);
        if (spilled?.ok) grant = spilled;
      }
      if (!grant?.ok) {
        const item = {
          id: `q_${crypto.randomUUID()}`, text, at: nowIso(),
          opts: { mode: lead.mode, model: lead.model, effort: lead.effort, savedSpeedTier: lead.speedTier,
            ...Object.fromEntries(Object.entries(opts).filter(([, value]) => value !== undefined)) },
          route: leadTurnRoute(lead), execMode: state.execMode,
          ...(grant ? { statusLine: grant.message } : remoteHold ? { statusLine: LEAD_REMOTE_STOP_HOLD } : {}),
        };
        lead.queue = [...queue, item];
        rollbacks.push(() => { lead.queue = queue; });
        if (remoteHold) scheduleLeadQueue(lead);
        return { leadId: lead.id, queued: true, queueId: item.id, position: queue.length + 1,
          ...(item.statusLine ? { statusLine: item.statusLine } : {}) };
      }
      const result = { leadId: lead.id };
      const attempt = stageLeadTurn(lead, text, { ...opts, skipInitialBroadcast: broadcastBatch }, null, null, grant.release, grant.spillTarget || null);
      rollbacks.push(attempt.rollback);
      starts.push(() => Object.assign(result, attempt.start()));
      if (request.id && !broadcastBatch) Object.assign(result, attempt.receipt);
      return result;
    });
    if (boardEntry) {
      const before = state.board;
      state.board = boardWithActivity(before, boardEntry);
      trimBoard();
      rollbacks.push(() => { state.board = before; });
    }
    if (request.id) {
      // A retry must return the ticket issued at acceptance even after its FIFO
      // item has run, moved or been removed. Commit the ticket with that item.
      const queuedItems = outcomes.filter(outcome => outcome.queued);
      const accepted = broadcastBatch ? {
        leadIds: outcomes.map(outcome => outcome.leadId),
        ...(queuedItems.length ? { queued: true, queuedItems } : {}),
        ...(queuedItems.length === 1 ? { position: queuedItems[0].position } : {}),
      } : { ...routeReceipt, ...outcomes[0] };
      const previous = state.messageReceipts;
      state.messageReceipts = { ...previous, [request.id]: { signature: request.signature, accepted } };
      rollbacks.push(() => {
        if (previous) state.messageReceipts = previous;
        else delete state.messageReceipts;
      });
    }
    if (!store.saveSync(state)) {
      for (const rollback of rollbacks.reverse()) rollback();
      return null;
    }
    for (const start of starts) start();
    if (!broadcastBatch && outcomes.some((outcome) => outcome.queued)) broadcast('state');
    return outcomes;
  }

  function forceSteerLeadMessage(lead, text, body, request, routeReceipt, options) {
    const run = activeRuns.get(lead.id);
    const reply = run?.assistantMsg;
    if (!run || !reply) return null;
    if (!runMatchesExpectedReply(run, body.expectedReplyId)) return null;

    const cleanText = scrubWorkerRunTokens(text);
    const queue = lead.queue || [];
    const item = {
      id: `q_${crypto.randomUUID()}`,
      text: cleanText,
      at: nowIso(),
      opts: {
        mode: lead.mode,
        model: lead.model,
        effort: lead.effort,
        savedSpeedTier: lead.speedTier,
        ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
        forcedSteer: true,
      },
      route: leadTurnRoute(lead),
      execMode: state.execMode,
      forcedSteer: true,
    };

    // Place forced steers ahead of any explicitly queued (Alt+Q) items, preserving FIFO among consecutive steers.
    let insertAt = 0;
    while (insertAt < queue.length && queue[insertAt]?.forcedSteer) insertAt += 1;
    const nextQueue = [...queue.slice(0, insertAt), item, ...queue.slice(insertAt)];
    const receipt = {
      ...routeReceipt,
      leadId: lead.id,
      queueId: item.id,
      delivery: 'steered',
      forced: true,
      interruptedReplyId: reply.id,
    };
    const previousQueue = lead.queue;
    const previousReceipts = state.messageReceipts;
    lead.queue = nextQueue;
    if (request.id) {
      state.messageReceipts = { ...previousReceipts, [request.id]: { signature: request.signature, accepted: receipt } };
    }
    if (!store.saveSync(state)) {
      lead.queue = previousQueue;
      if (request.id) {
        if (previousReceipts) state.messageReceipts = previousReceipts;
        else delete state.messageReceipts;
      }
      return { saveFailed: true };
    }
    broadcast('state');

    // If the active run is already cancelling or settling, the steer is durably at the front of lead.queue
    // and will start immediately once the active run clears.
    if (run.cancelled || run.settling) {
      return Promise.resolve(receipt);
    }

    run.forceSteering = true;
    return interruptLead(lead, 'Steered by newer message', { silent: true, cause: 'steer', activeOnly: true })
      .then((outcome) => {
        if (outcome?.saveFailed) return { saveFailed: true };
        if (outcome?.interrupted) {
          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: lead.id,
            provider: lead.provider,
            tag: 'STEER',
            text: `Steered "${lead.name}" immediately (interrupted previous turn).`,
          });
          trimBoard();
        }
        if (!lead.cliSession?.threadId && lead.messages?.length) {
          const provName = getLeadProviderMeta(lead).name;
          const handoff = buildHandoffContext(lead, provName, STATE_HANDOFF_OPTS);
          if (handoff) {
            lead.pendingHandoffContext = handoff;
            lead.pendingHandoffFrom = provName;
          }
        }
        saveState();
        broadcast('state');
        // Drain synchronously on this lead first so it reclaims its released CLI slot ahead of other leads.
        if (leadIsAvailable(lead) && !leadIsBusy(lead)) drainLeadQueue(lead);
        scheduleLeadQueue(lead);
        scheduleAllLeadQueues();
        return receipt;
      });
  }

  function steerLeadMessage(lead, text, body, request, routeReceipt, options) {
    const run = activeRuns.get(lead.id);
    const driver = run?.driver;
    const turnId = driver?.steerableTurnId;
    const reply = run?.assistantMsg;
    const activeMode = lead.inflight?.opts?.mode;
    const route = leadTurnRoute(lead);
    const activeRoute = lead.inflight?.route;
    // Preserve stale-target guard and mid-turn model/account switch handoff (D153).
    if (!run || !reply
      || !runMatchesExpectedReply(run, body.expectedReplyId)
      || !activeRoute || Object.keys(route).some(key => route[key] !== activeRoute[key])) return null;

    // When the active driver cannot take an in-place steer (e.g. Antigravity/Gemini stream-json,
    // custom CLI, Ollama, TECI, preview, startup window, mode change, or stall recovery), force-push
    // immediately by interrupting the active turn and launching the steer ahead of any queued messages.
    // Website workflows need their own persisted placement and completion
    // handler. A native text steer cannot change an already running turn's route.
    if (options?.signInWorkflowPrompt || !turnId || run.cancelled || run.settling || run.recovering
      || !activeMode || activeMode !== (options?.mode || body.mode || lead.mode)) {
      return forceSteerLeadMessage(lead, text, body, request, routeReceipt, options);
    }

    // The native RPC and our disk cannot commit together. Save the text and the
    // replay ticket before writing to the provider, including on hub restart.
    text = scrubWorkerRunTokens(text);
    const userMsg = {
      id: `m_${crypto.randomUUID()}`, role: 'user', text, at: nowIso(), mode: activeMode,
      effort: reply.effort || lead.effort, steering: 'unconfirmed', replyId: reply.id,
    };
    const insertion = typeof run.prepareSteerInsert === 'function'
      ? run.prepareSteerInsert(userMsg)
      : (() => {
          const idx = lead.messages.findIndex((message) => message.id === reply.id);
          if (idx < 0) return null;
          lead.messages.splice(idx, 0, userMsg);
          return {
            continuationMsg: null,
            rollbackSync() {
              const cur = lead.messages.indexOf(userMsg);
              if (cur >= 0) lead.messages.splice(cur, 1);
            },
            rollbackRejected() {
              const snapshot = [...lead.messages];
              lead.messages = lead.messages.filter((message) => message.id !== userMsg.id);
              return () => { lead.messages = snapshot; };
            },
          };
        })();
    if (!insertion) return null;
    const receipt = {
      ...routeReceipt,
      leadId: lead.id,
      messageId: userMsg.id,
      ...(insertion.continuationMsg ? { assistantMsg: { id: insertion.continuationMsg.id } } : {}),
      delivery: 'unconfirmed',
    };
    const ticket = { signature: request.signature, accepted: receipt };
    if (request.id) (state.messageReceipts ||= {})[request.id] = ticket;
    if (!store.saveSync(state)) {
      insertion.rollbackSync();
      if (request.id) delete state.messageReceipts[request.id];
      return { saveFailed: true };
    }
    broadcast('state');
    return driver.steerTurn(options?.promptOverride || text, turnId, userMsg.id).then(delivery => {
      const currentRoute = leadTurnRoute(lead);
      if (delivery === 'rejected' && state.leads.includes(lead) && !deletingLeads.has(lead.id)) {
        const restoreAfterReject = insertion.rollbackRejected();
        if (!closing && leadIsAvailable(lead) && leadPlacementAllowed(lead)) {
          // If the driver now reports native steering is unsupported while the turn is still live
          // (e.g. Grok ACP -32601 Method not found), force-push via interrupt-and-preempt instead of queueing.
          if (!routePlacementChanged(currentRoute, route) && !driver.steerableTurnId
            && activeRuns.get(lead.id) === run && !run.cancelled && !run.settling) {
            if (request.id && state.messageReceipts) delete state.messageReceipts[request.id];
            const forced = forceSteerLeadMessage(lead, text, body, request, routeReceipt, options);
            if (forced) return forced;
          }
          // Queue onto the lead's current route (even if placement changed mid-steer) so user intent is never dropped.
          const outcomes = submitLeadMessages([lead], text, options, { request, routeReceipt });
          if (outcomes) return outcomes[0];
        } else {
          // Hub is closing or lead is temporarily unavailable: persist cleanly on lead.queue instead of dropping.
          const prevQueue = Array.isArray(lead.queue) ? lead.queue : [];
          const prevReceipts = state.messageReceipts;
          const item = {
            id: `q_${crypto.randomUUID()}`,
            text,
            at: nowIso(),
            opts: {
              mode: lead.mode,
              model: lead.model,
              effort: lead.effort,
              savedSpeedTier: lead.speedTier,
              ...Object.fromEntries(Object.entries(options || {}).filter(([, value]) => value !== undefined)),
            },
            route: currentRoute,
            execMode: state.execMode,
          };
          lead.queue = [...prevQueue, item];
          const queuedOutcome = { ...routeReceipt, leadId: lead.id, queued: true, queueId: item.id, position: lead.queue.length };
          if (request.id) {
            state.messageReceipts = { ...prevReceipts, [request.id]: { signature: request.signature, accepted: queuedOutcome } };
          }
          if (store.saveSync(state)) {
            broadcast('state');
            return queuedOutcome;
          }
          lead.queue = prevQueue;
          if (request.id) {
            if (prevReceipts) state.messageReceipts = prevReceipts;
            else delete state.messageReceipts;
          }
        }
        restoreAfterReject?.();
      }
      const status = delivery === 'rejected' ? 'refused' : delivery;
      receipt.delivery = userMsg.steering = status;
      if (!store.saveSync(state)) {
        receipt.delivery = userMsg.steering = 'unconfirmed';
      }
      broadcast('state');
      return receipt;
    });
  }

  function pickMessageLead(addressed) {
    const { accounts } = teloginsStore.getPublicSnapshot({
      localLlmReachable: apiClient.telemetry.localLlmReachable,
      byoLocalReachable: byoLocalReachable(),
      teciApiReachable: teciApiProbe.reachable,
    });
    const ready = state.leads.filter((lead) => {
      // The demo depicts busy leads without starting turns that could hold the real queue.
      const demoBusy = state.execMode === 'preview' && lead.demoAutoRouteBusy && !lead.totalTurns;
      return !lead.twinOf && lead.workspaceId === addressed.workspaceId && leadPlacementAllowed(lead) && !demoBusy && lead.status === 'ready' && !leadIsBusy(lead)
        && !lead.queue?.length && leadIsAvailable(lead);
    });
    for (const account of accounts) {
      if (!account.enabled || account.health !== 'healthy') continue;
      const lead = ready.find((candidate) => candidate.provider === account.provider);
      if (lead) return lead;
    }
    return ready[0] || addressed;
  }

  function queueSaveError(res) {
    return sendJson(res, 503, { ok: false, error: 'queue_save_failed', message: 'The queue change could not be saved. Try again.' });
  }

  async function updateWorkspace(req, res, id, body, wsMatch) {
    if (!Array.isArray(state.workspaces)) state.workspaces = [];
    const rawAction = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'upsert';
    const action = (rawAction === 'remove' || rawAction === 'delete') ? 'remove' : (rawAction === 'upsert' || rawAction === 'add' ? 'upsert' : '');
    if (!action || (wsMatch && action === 'remove')) {
      return sendJson(res, 400, { ok: false, error: 'invalid_action', message: 'Workspace action must be "upsert" or "remove".' });
    }

    if (action === 'remove') {
      const targetId = typeof body.id === 'string' ? body.id.trim() : '';
      const idx = state.workspaces.findIndex((w) => w.id === targetId);
      if (idx < 0) {
        return sendJson(res, 404, { ok: false, error: 'workspace_not_found', message: `Workspace "${targetId}" was not found.` });
      }
      if (targetId === state.defaultWorkspaceId) return sendJson(res, 409, {error: 'default_workspace'});
      return saveWorkspace(res, null, targetId, { action: 'remove', removedId: targetId });
    }

    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || (wsMatch && body.id !== undefined && body.id !== id))
      return sendJson(res, 400, {error: 'invalid_workspace_id'});
    const existing = state.workspaces.find(w => w.id === id);
    if (wsMatch && !existing) return sendJson(res, 404, {error: 'workspace_not_found'});
    if (id.startsWith('uws_') && !existing) return sendJson(res, 403, {error:'managed_in_tesi'});
    if ('folderAction' in body && (!allowsDeviceInventory(req) || !body.folderAction || 'path' in body || 'folder' in body)) return sendJson(res, 400, {error:'invalid_folder_action'});
    const wsPath = body.folderAction?.path ?? ('path' in body ? body.path : body.folder ?? existing?.path) ?? '';
    if (typeof wsPath !== 'string' || wsPath.length > 300 || /[\r\n\0]/.test(wsPath))
      return sendJson(res, 400, {error: 'invalid_workspace_path'});
    const name = body.name ?? existing?.name ?? (wsPath ? folderName(wsPath) : '');
    if (typeof name !== 'string' || !name.trim()) return sendJson(res, 400, {error: 'workspace_name_required'});
    let placement;
    try {
      placement = membership(body, existing);
    } catch (err) {
      return sendJson(res, 400, {ok: false, error: err.code || 'invalid_computers'});
    }
    const { computerId, computers } = placement;
    const pairChanges = computers.filter(member => {
      if (!member.computerId.startsWith('pair-')) return false;
      const prior = existing?.computers.find(old => old.computerId === member.computerId);
      return !prior || (member.allowWorkers && !prior.allowWorkers);
    });
    if (pairChanges.length) {
      if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error: 'request_refused'});
      const inventory = await workspaceInventory(id);
      for (const member of pairChanges) {
        const device = inventory.body.devices.find(row => row.id === member.computerId);
        if (!device && !existing?.computers.some(old => old.computerId === member.computerId))
          return sendJson(res, inventory.status === 503 ? 503 : 404, {error: 'computer_not_found'});
        member.allowWorkers = member.allowWorkers && device?.workAllowed === true;
      }
      placement.allowedWorkerComputers = computers.filter(row => row.allowWorkers).map(row => row.computerId);
    }
    const defaultProvider = typeof body.defaultProvider === 'string' && (instanceProviders[body.defaultProvider] || body.defaultProvider === 'custom')
      ? body.defaultProvider
      : (existing?.defaultProvider || 'antigravity');
    const defaultModel = typeof body.defaultModel === 'string' && body.defaultModel.trim()
      ? body.defaultModel.trim().slice(0, 128)
      : (existing?.defaultModel || resolveModel(defaultProvider === 'custom' ? 'antigravity' : defaultProvider).id);

    let gitBranch = typeof body.gitBranch === 'string' && body.gitBranch.trim()
      ? body.gitBranch.trim().slice(0, 120)
      : (existing?.gitBranch || 'main');
    let isGitRepo = typeof body.isGitRepo === 'boolean' ? body.isGitRepo : Boolean(existing?.isGitRepo);
    if (body.folderAction && body.folderAction.computerId !== computerId) return sendJson(res, 400, {error:'folder_computer_mismatch'});
    if (!body.folderAction && !scopedWorkspace(existing) && wsPath && computerId === 'local') {
      const realDir = expandLocalPath(wsPath);
      if (realDir) {
        const gitRes = await workspaceGitDiffs(realDir, false).catch(() => null);
        if (gitRes && gitRes.isGitRepo) {
          isGitRepo = true;
          if (gitRes.branch) gitBranch = gitRes.branch;
        }
      }
    }

    if (state.workspaces.find(w => w.id === id) !== existing)
      return sendJson(res, 409, {error: 'workspace_changed'});
    for (const member of computers) {
      if (!member.computerId.startsWith('pair-') && !computersStore.exists(member.computerId)
          && !existing?.computers.some(old => old.computerId === member.computerId && (!member.allowWorkers || old.allowWorkers)))
        return sendJson(res, member.computerId === computerId ? 404 : 400,
          {ok: false, error: member.computerId === computerId ? 'computer_not_found' : 'invalid_allowed_computer'});
    }
    const folders = (existing?.folders || []).filter(folder => computers.some(c => c.computerId === folder.computerId));
    let attachment;
    if (body.folderAction) {
      try { attachment = attachLocalFolder(body.folderAction); }
      catch (err) { return sendJson(res, err.status || 400, {error: err.code || 'invalid_folder_action'}); }
    }
    let primaryPath = attachment?.folder.path ?? wsPath.trim();
    if (!attachment && existing && computerId !== existing.computerId && !('path' in body || 'folder' in body))
      primaryPath = folders.find(folder => folder.computerId === computerId)?.path || '';
    if (!attachment && !primaryPath && typeof computerId === 'string' && computerId.startsWith('pair-')) {
      let peerFolder = findConnectLeadComputerSync(computerId)?.folder || '';
      if (!peerFolder && connectConfig?.brokerUrl && connectConfig?.tokenFile) {
        try {
          const { body: probed } = await probeConnectedComputerResources(connectConfig, {
            pairId: computerId,
            fetchImpl: options.fetchImpl || fetch,
          });
          peerFolder = (probed?.devices || []).find((d) => d?.id === computerId)?.folder || '';
        } catch {}
      }
      if (peerFolder) primaryPath = String(peerFolder).trim();
    }
    if (!attachment && scopedWorkspace(existing) && primaryPath &&
        !workspaceFolderAllowed(existing, computerId, primaryPath))
      return sendJson(res, 403, {error: 'folder_not_attached'});
    if (primaryPath && !folders.some(folder => folder.computerId === computerId && folder.path === primaryPath))
      folders.push({computerId, path: primaryPath});
    const rawKnowledgeMode = typeof body.knowledgeMode === 'string' ? body.knowledgeMode.trim().toLowerCase() : null;
    if (rawKnowledgeMode !== null && !['isolated', 'host'].includes(rawKnowledgeMode)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_knowledge_mode', message: 'knowledgeMode must be "isolated" or "host".' });
    }
    const rawIsolationMode = typeof body.isolationMode === 'string' ? body.isolationMode.trim().toLowerCase() : null;
    if (rawIsolationMode !== null && !ISOLATION_MODES.includes(rawIsolationMode)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_isolation_mode', message: `isolationMode must be one of: ${ISOLATION_MODES.join(', ')}.` });
    }
    let isolationBinding;
    try {
      isolationBinding = assertWorkspaceIsolationMode(stateDir, id, rawIsolationMode);
    } catch (err) {
      return sendJson(res, err.status || 409, { ok: false, error: err.code || 'isolation_mode_refused', message: err.message });
    }
    const nextFencedFolder = typeof body.fencedFolder === 'string' && body.fencedFolder.length <= 300 && !/[\r\n\0]/.test(body.fencedFolder)
      ? body.fencedFolder : (existing?.fencedFolder || null);
    const nextIsolationMode = isolationBinding.mode;
    const isProtectedTier = nextIsolationMode === 'encrypted-folder' || nextIsolationMode === 'microvm-luks2';
    // A fenced folder always keeps its own store. Otherwise an explicit operator choice wins; a protected tier only
    // supplies the default (it used to force an EMPTY isolated store over an explicit host choice).
    const nextKnowledgeMode = nextFencedFolder
      ? 'isolated'
      : (rawKnowledgeMode || existing?.knowledgeMode || (isProtectedTier ? 'isolated' : (existing ? workspaceKnowledgeMode(existing) : 'isolated')));
    if (isProtectedTier) {
      registerProtectedWorkspace(stateDir, id, { mode: nextIsolationMode, label: name.trim().slice(0, 80) });
    }
    const nextPasskeyPolicy = body.passkeySharing !== undefined
      ? normalizeWorkspacePasskeyPolicy(body.passkeySharing)
      : normalizeWorkspacePasskeyPolicy(existing?.passkeySharing);
    const entry = {
      ...existing,
      id,
      name: name.trim().slice(0, 80),
      path: primaryPath,
      folders,
      ...(attachment && {folderScope: 'restricted'}),
      ...placement,
      defaultProvider,
      defaultModel,
      gitBranch,
      isGitRepo,
      isolatedVault: typeof body.isolatedVault === 'boolean' ? body.isolatedVault : Boolean(existing?.isolatedVault),
      passkeySharing: nextPasskeyPolicy,
      fencedFolder: nextFencedFolder,
      knowledgeMode: nextKnowledgeMode,
      isolationMode: nextIsolationMode,
    };
    return saveWorkspace(res, entry, id, { action: 'upsert', workspace: entry }, attachment);
  }

  function saveWorkspace(res, entry, id, result, attachment) {
    const workspaces = [...state.workspaces];
    const index = workspaces.findIndex(workspace => workspace.id === id);
    if (!entry) workspaces.splice(index, 1);
    else if (index === -1) workspaces.push(entry);
    else workspaces[index] = entry;
    const leads = entry ? state.leads : state.leads.map(lead => lead.workspaceId === id ? { ...lead, workspaceId: null } : lead);
    let saved;
    try { saved = store.saveSync({ ...state, workspaces, leads }); }
    catch (err) { attachment?.rollback(); throw err; }
    if (!saved) {
      attachment?.rollback();
      return sendJson(res, 503, { ok: false, error: 'workspace_not_saved', message: 'Could not save the workspace. Check the state folder and try again.' });
    }
    state.workspaces = workspaces;
    if (!entry) {
      for (const lead of state.leads) if (lead.workspaceId === id) lead.workspaceId = null;
    }
    void passkeySharingManager.reconcile({ refreshConnect: false });
    if (entry?.isolationMode === 'microvm-luks2' && state.microVmMode) {
      autoStartEnrolledMicroVms();
    }
    const snap = fullSnapshot();
    broadcast('state', snap);
    return sendJson(res, 200, { ok: true, ...result, workspaces, state: snap });
  }

  syncProvidersFromTelogins();
  migrateWorkspaces(state, { defaultProvider: 'antigravity', defaultModel: resolveModel('antigravity').id,
    gitBranch: 'main', isGitRepo: false }, tesiProfile ? undefined : connectConfig.workspaceId);
  recomputeTxLayer();

  const sseClients = new Set();
  // Every open window (GUI, terminal UI, desktop app, phone) keeps a copy of the state. While several
  // leads streamed, their runs pushed the whole state about 40 times a second (9 MB/s) and froze the
  // windows. Now a push goes out at most every STATE_PUSH_MIN_MS and never for an unchanged state. A
  // window that connected with ?patch=1 and holds the previous push gets only what changed
  // (`event: patch`, see server/lib/state-diff.mjs and web/state-stream.js); every other window, a
  // new one, or one that fell more than SSE_MAX_BUFFERED_BYTES behind gets the whole state.
  const STATE_PUSH_MIN_MS = 250;
  const SSE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
  let statePushTimer = null;
  let lastStatePushAt = 0;
  let stateSeq = 0;
  let lastStateBody = '';
  let lastStateObj = null;
  let lastStateFull = '';
  const MAX_RECENT_PATCHES = 16;
  const recentPatches = [];
  function catchUpPatchesSince(sinceSeq, targetSeq, maxBytes) {
    if (sinceSeq >= targetSeq) return [];
    const chain = [];
    let cur = sinceSeq;
    let totalBytes = 0;
    for (const entry of recentPatches) {
      if (entry.base !== cur) continue;
      totalBytes += entry.frame.length;
      if (totalBytes >= maxBytes) return null;
      chain.push(entry);
      cur = entry.seq;
      if (cur === targetSeq) return chain;
    }
    return null;
  }
  function fullStateFrame(body, serverTime, snapshotVersion, seq) {
    const tail = `${body.length > 2 ? ',' : ''}"serverTime":${JSON.stringify(serverTime ?? null)},"snapshotVersion":${JSON.stringify(snapshotVersion)},"stateSeq":${seq}}`;
    return `event: state\ndata: ${body.slice(0, -1)}${tail}\n\n`;
  }
  function writeFrame(res, frame, seq) {
    try {
      res.write(frame);
      res.teharnessSeq = seq;
    } catch {
      sseClients.delete(res);
    }
  }
  function pushStateNow(precomputed = null) {
    if (statePushTimer) {
      clearTimeout(statePushTimer);
      statePushTimer = null;
    }
    lastStatePushAt = Date.now();
    if (!precomputed && sseClients.size === 0) return;
    const snap = precomputed || (() => {
      const { serverTime, snapshotVersion, ...rest } = fullSnapshot();
      return { serverTime, snapshotVersion, body: scrubWorkerRunTokens(JSON.stringify(rest)) };
    })();
    const { serverTime, snapshotVersion, body } = snap;
    if (body === lastStateBody && lastStateFull) return;
    const cur = JSON.parse(body);
    const base = stateSeq;
    const diff = lastStateObj ? diffState(lastStateObj, cur) : undefined;
    stateSeq += 1;
    lastStateBody = body;
    lastStateObj = cur;
    lastStateFull = fullStateFrame(body, serverTime, snapshotVersion, stateSeq);
    let patch = null;
    if (diff !== undefined) {
      const p = `event: patch\ndata: ${JSON.stringify({ base, seq: stateSeq, serverTime, snapshotVersion, d: diff })}\n\n`;
      if (p.length < lastStateFull.length) patch = p;
    }
    if (patch) {
      recentPatches.push({ base, seq: stateSeq, frame: patch });
      if (recentPatches.length > MAX_RECENT_PATCHES) recentPatches.shift();
    } else {
      recentPatches.length = 0;
    }
    if (sseClients.size === 0) return;
    for (const res of sseClients) {
      if (res.writableLength > SSE_MAX_BUFFERED_BYTES) {
        res.teharnessStale = true;
        res.teharnessSeq = -1;
        continue;
      }
      writeFrame(res, patch && res.teharnessPatches && res.teharnessSeq === base ? patch : lastStateFull, stateSeq);
    }
  }
  function flushPendingStateForConnect() {
    if (statePushTimer) {
      pushStateNow();
    } else if (!lastStateFull) {
      const { serverTime, snapshotVersion, ...rest } = fullSnapshot();
      const body = scrubWorkerRunTokens(JSON.stringify(rest));
      const cur = JSON.parse(body);
      stateSeq += 1;
      lastStateBody = body;
      lastStateObj = cur;
      lastStateFull = fullStateFrame(body, serverTime, snapshotVersion, stateSeq);
    }
  }
  // broadcast('state') schedules a push of the current state; a payload passed with it is ignored.
  function broadcast(event, payload) {
    if (event === 'state') {
      if (statePushTimer) return;
      const wait = Math.max(0, STATE_PUSH_MIN_MS - (Date.now() - lastStatePushAt));
      statePushTimer = setTimeout(pushStateNow, wait);
      statePushTimer.unref?.();
      return;
    }
    const frame = `event: ${event}\ndata: ${scrubWorkerRunTokens(JSON.stringify(payload))}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function probeTeciApiHealthOnDemand({ urlOverride = '', timeoutMs = 4000 } = {}) {
    const res = await apiClient.probeRemoteHealth({ urlOverride, timeoutMs });
    if (res.probed) {
      teciApiProbe.checkedAt = nowIso();
      teciApiProbe.lastLatencyMs = res.latencyMs ?? null;
      teciApiProbe.reachable = Boolean(res.reachable);
      teciApiProbe.backendStatus = res.httpStatus ?? res.reason ?? null;
    }
    return res;
  }

  async function probeByoLocalHealthOnDemand({ urlOverride = '', timeoutMs = 2000 } = {}) {
    const cfg = teloginsStore.getByoLocalConfig();
    const base = String(urlOverride || cfg.url || '').trim().replace(/\/+$/, '');
    if ((!cfg.enabled && !urlOverride) || !base || !/^https?:\/\//i.test(base)) {
      return { probed: false, enabled: cfg.enabled, configured: Boolean(base), reachable: false,
        reason: !base ? 'not_configured' : 'disabled' };
    }
    const started = Date.now();
    const record = trackByoProbe(base);
    const probe = await probeDriverHealth('ollama', { byoLocalUrl: base, timeoutMs, signal: healthLifetime.signal });
    record(probe);
    return { probed: true, enabled: cfg.enabled, reachable: probe.reachable, latencyMs: Date.now() - started,
      ...(probe.reachable ? { url: probe.url, models: probe.models } : { reason: 'unreachable' }) };
  }

  // Windows show each lead's newest messages (the GUI at most 40). Older ones come from
  // GET /api/leads/:id/messages, so a long conversation does not make every push larger.
  const ACTIVE_MESSAGE_WINDOW = 40;
  const INACTIVE_MESSAGE_WINDOW = 8;
  function clientWorkerView(worker) {
    const { remoteLease, remoteRecovery, pendingRemoteStops, ...view } = worker;
    if (view.placement === 'frontier' && typeof view.provider === 'string' && view.provider
        && typeof view.name === 'string' && view.name.startsWith('frontier-') && view.name !== `frontier-${view.provider}`) {
      view.name = `frontier-${view.provider}`;
    }
    if (!view.modelLabel && view.provider && view.model) {
      const m = resolveModel(view.provider, view.model);
      if (m?.label) view.modelLabel = m.label;
    }
    if (remoteRecovery || pendingRemoteStops?.length) {
      view.remoteStopPending = Boolean((remoteRecovery && !remoteRecovery.stoppedAt) || pendingRemoteStops?.some((stop) => !stop.stoppedAt));
    }
    if (Array.isArray(view.logs) && view.logs.length > 6) {
      view.logCount = view.logs.length;
      view.logs = view.logs.slice(-6).map((entry) => {
        if (typeof entry === 'string' && entry.length > 240) return entry.slice(0, 239) + '…';
        if (entry && typeof entry === 'object' && typeof entry.text === 'string' && entry.text.length > 240) {
          return { ...entry, text: entry.text.slice(0, 239) + '…' };
        }
        return entry;
      });
    }
    return view;
  }

  function publicLead(lead) {
    const { inflight, pendingTurns, parkedTurns, pendingWorkerResults, pendingGoalClear, pendingHandoffFrom, pendingRemoteStops, ...view } = lead;
    if (pendingRemoteStops?.some((stop) => !stop.stoppedAt)) view.remoteStopPending = true;
    const waits = (lead.queue || []).flatMap((item) => item.wait ? [item.wait] : []);
    const workerResults = (lead.queue || []).flatMap((item) => item.opts?.workerResult
      && !lead.messages.some((message) => message.id === item.userId) ? [item.opts.workerResult] : []);
    // Every busy turn supports steering: either natively in-place ('native') or by interrupting and launching immediately ('interrupt').
    const run = lead.status === 'working' ? activeRuns.get(lead.id) : null;
    const teciPol = currentTeciNodesPolicy(state);
    return { ...view, parallelism: state.fleetMode, speed: legacySpeedFor(state.fleetMode), agents: teciPol.effectiveNodes, workers: (lead.workers || []).map(clientWorkerView), queue: summarizeLeadQueue(lead), pendingWorkerResults: workerResults,
      ...(waits.length ? { parkedTurns: waits } : {}),
      ...(run ? { steerable: true, steerMode: run.driver?.steerableTurnId ? 'native' : 'interrupt' } : {}) };
  }

  function slimSnapshotToolEvent(ev) {
    if (!ev || typeof ev !== 'object') return ev;
    const copy = { ...ev };
    for (const k of ['detail', 'output', 'result', 'args', 'text', 'summary']) {
      if (typeof copy[k] === 'string' && copy[k].length > 220) {
        copy[k] = copy[k].slice(0, 219) + '…';
      }
    }
    return copy;
  }

  function slimSnapshotMessage(msg, isFocusedLead, isTailTurn) {
    if (!msg || typeof msg !== 'object' || msg.streaming || (isFocusedLead && isTailTurn)) return msg;
    if (isFocusedLead && Array.isArray(msg.toolEvents) && msg.toolEvents.some((e) => e?.status === 'running')) return msg;
    const hasTools = Array.isArray(msg.toolEvents) && msg.toolEvents.length > 0;
    const hasHeavyThinking = typeof msg.thinking === 'string' && msg.thinking.length > (isFocusedLead ? 800 : 240);
    if (!hasTools && !hasHeavyThinking) return msg;
    const out = { ...msg };
    if (hasTools) {
      out.toolEventCount = msg.toolEvents.length;
      const list = isTailTurn ? msg.toolEvents : (isFocusedLead ? msg.toolEvents.slice(-3) : []);
      out.toolEvents = list.map(slimSnapshotToolEvent);
    }
    if (hasHeavyThinking) {
      const lim = isFocusedLead ? 800 : 240;
      out.thinking = msg.thinking.slice(0, lim - 1) + '…';
    }
    return out;
  }

  function clientLeadView(lead) {
    const msgs = Array.isArray(lead.messages) ? lead.messages : [];
    const isFocused = lead.id === state.activeLeadId || state.sideLeadIds.includes(lead.id);
    const visible = isFocused ? ACTIVE_MESSAGE_WINDOW : INACTIVE_MESSAGE_WINDOW;
    const omitted = Math.max(0, msgs.length - visible);
    const sliced = omitted ? msgs.slice(omitted) : msgs;
    const projected = sliced.map((m, idx) => slimSnapshotMessage(m, isFocused, idx === sliced.length - 1));
    // speed: the pre-Parallelism field, kept for clients built before it.
    return { ...publicLead(lead), messages: projected, messageCount: msgs.length, messagesOmitted: omitted };
  }

  function fullSnapshot() {
    // Spawning or closing a lead can also select a recipient.
    const mainChanged = observedMain !== state.activeLeadId;
    const sideChanged = observedSide !== JSON.stringify(state.sideLeadIds || []);
    if (mainChanged || sideChanged) confirmSelection(null, mainChanged, sideChanged);
    syncProvidersFromTelogins();
    recomputeTxLayer();
    ensureSavingsObject();
    for (const lead of state.leads || []) {
      if (typeof lead.tokensUsed !== 'number') lead.tokensUsed = 0;
    }
    const apiStatus = apiClient.getApiStatus();
    const apiClientDetail = apiClient.getStatusDetail();
    const liveTeciReachable = apiClientDetail.teciApiReachable !== null ? apiClientDetail.teciApiReachable : teciApiProbe.reachable;
    const telogins = teloginsStore.getPublicSnapshot({
      localLlmReachable: apiClient.telemetry.localLlmReachable,
      byoLocalReachable: byoLocalReachable(),
      teciApiReachable: liveTeciReachable,
      teciApiAuthError: apiClientDetail.authError,
    });
    const telemetry = {
      ...apiClient.telemetry,
      byoLocalReachable: byoLocalReachable(),
      teciApiReachable: teloginsStore.isTeciApiEnabled() ? teciApiProbe.reachable : null,
      teciApiLastLatencyMs: teciApiProbe.lastLatencyMs,
    };
    const computers = listAllComputers(telogins);
    const launchWaits = [];
    for (const lead of state.leads || []) {
      if (deletingLeads.has(lead.id)) continue;
      const reason = lead.queue?.[0]?.statusLine;
      if (reason && !leadIsBusy(lead)) {
        launchWaits.push({ leadId: lead.id, name: lead.name, reason,
          workspaceId: lead.workspaceId, computerId: leadLaunchComputer(lead) });
      }
      for (const worker of lead.workers || []) {
        if (worker.status === 'waiting-for-resources' && worker.statusLine) {
          launchWaits.push({ leadId: lead.id, workerId: worker.id, name: worker.name, reason: worker.statusLine,
            workspaceId: worker.restartDispatch?.workspaceId || lead.workspaceId, computerId: worker.computerId });
        }
      }
    }
    const { restartEvents, messageReceipts, ...publicState } = state;
    const teciPol = currentTeciNodesPolicy(state);
    return {
      ...publicState,
      pendingApprovals: approvalBroker.list(),
      leads: (state.leads || []).filter((lead) => !lead.twinOf).map(clientLeadView),
      fleetLimits: normalizeFleetLimits(state.fleetLimits),
      parallelismLevels: parallelismLevels(teloginsStore.usableCliAccountCount(), state.fleetLimits),
      teciNodes: teciPol.effectiveNodes,
      teciNodesSaved: teciPol.savedNodes,
      teciNodesActive: activeTeciNodeCount(),
      teciApiActive: teciPol.apiActive,
      teciApiKeyRequired: requiresTeciApiKey(teloginsStore.getApiUrl()),
      teciApiKeyMissing: isTeciApiKeyMissing(),
      teciApiSignupUrl: TECI_API_SIGNUP_URL,
      speedNotes: SPEED_NOTES,
      providerPriority: teloginsStore.providerPriority(),
      uiBuildId: computeUiBuildId(),
      telemetry,
      apiStatus,
      apiClient: apiClientDetail,
      teciApiEnabled: teloginsStore.isTeciApiEnabled(),
      byoLocal: telogins.byoLocal,
      connect: telogins.connect,
      passkeySharing: passkeySharingManager.getPublicState(),
      fleet: fleetHubBridge.getQuickSummary(),
      computers,
      launchStatus: { ...resources.capacity(), waits: launchWaits, slots: resources.slots(), computers: launchComputers(computers, launchWaits) },
      computersLoadError: computersStore.getLoadError(),
      modelCatalog: modelCatalogInfo,
      defaultWorkspaceId: state.defaultWorkspaceId,
      workspaces: state.workspaces,
      savings: ensureSavingsObject(),
      customProviders: telogins.customProviders || [],
      detectedExtraClis: telogins.detectedExtraClis || [],
      telogins,
      doctor: typeof doctorEngine !== 'undefined' ? doctorEngine.getSnapshot() : null,
      serverTime: nowIso(),
      snapshotVersion: { instance: snapshotInstance, sequence: ++snapshotSequence },
      targetedLeadStop: true,
      selectionReceipt,
      selectionVersions: { ...selectionVersions },
    };
  }

  function workerPlacementAllowed(lead, computerId, folder) {
    return state.leads.includes(lead) && workerComputerAllowed(lead, computerId, folder).allowed;
  }

  let fleetHubStarting = null;
  function startFleetHubInBackground(reason) {
    if (closing || !fleetHubBridge.enabled || fleetHubStarting) return;
    fleetHubStarting = fleetHubBridge.ensureStarted()
      .then(() => readAllComputerResources().catch(() => null))
      .then(() => { if (!closing) broadcast('state'); })
      .catch(err => {
        try {
          store.appendEvent({ type: 'fleet_hub_start_failed', reason, detail: String(err?.message || err).slice(0, 600) });
        } catch {}
      })
      .finally(() => { fleetHubStarting = null; });
  }

  const KNOWLEDGE_OWNER_STRIP_ENV = Object.freeze(['KNOWLEDGE_OWNER_CONFIG', 'KNOWLEDGE_OWNER_PID', 'KNOWLEDGE_OWNER_START']);

  function resolveLeadKnowledgeScope(lead) {
    try {
      return resolveWorkspaceKnowledge({
        stateDir,
        workspaces: state.workspaces || [],
        defaultWorkspaceId: state.defaultWorkspaceId || null,
        workspaceId: lead?.workspaceId || null,
        ensure: true,
      });
    } catch {
      return { workspaceId: lead?.workspaceId || null, mode: 'host', isolated: false, knowledgeScope: 'host', configFile: null, dir: null };
    }
  }

  // Knowledge for a turn that runs on a Connect computer: the lead's OWN workspace store, served on this hub through
  // the reverse-MCP mux. Returns transport call options; a resolution failure becomes a visible strict refusal.
  function remoteTurnKnowledgeOptions(lead, remoteName) {
    const policy = remoteKnowledgePolicy(options.remoteKnowledgePolicy);
    let built;
    try {
      built = buildRemoteTurnMcpCatalog({ knowledgeScope: resolveLeadKnowledgeScope(lead), workspaceId: lead?.workspaceId || null });
    } catch (err) {
      built = { ok: false, reason: `workspace_knowledge_failed:${String(err?.code || err?.message || err).slice(0, 80)}` };
    }
    return {
      knowledgePolicy: policy,
      knowledgeWhere: remoteName,
      ...(built.ok
        ? { workerMcpCatalog: built.catalog, workerMcpScope: built.scope }
        : { knowledgeUnavailableReason: built.reason }),
    };
  }

  // The Fleet-hub route to a Connect computer carries no reverse-MCP: inside TEHarness the bundled Fleet runs standalone
  // (standalone Fleet runtime), so its worker-instance-mcps resolver returns no servers. Never let that route run a remote
  // turn blind: strict refuses with a visible reason; the explicit notice opt-out tells the agent Knowledge is missing.
  function gateFleetHubConnectContract(contract, remoteName) {
    const reason = 'fleet_hub_route_carries_no_knowledge';
    const policy = remoteKnowledgePolicy(options.remoteKnowledgePolicy);
    try {
      process.stderr.write(`${JSON.stringify({ event: 'knowledge_attach_failed', route: 'fleet-hub', where: remoteName, reason, policy })}\n`);
    } catch {}
    if (policy !== 'notice') {
      const err = new Error(knowledgeUnavailableMessage(reason, remoteName));
      err.code = KNOWLEDGE_UNAVAILABLE_CODE;
      throw err;
    }
    const objective = String(contract?.objective || '');
    return objective.startsWith('[SYSTEM NOTICE: KNOWLEDGE NOT ATTACHED') ? contract : { ...contract, objective: knowledgeMissNotice(reason) + objective };
  }

  function buildWorkerCapabilities({ lead, workerId, provider, cwd, mode, localCli }) {
    const knowledgeScope = resolveLeadKnowledgeScope(lead);
    const isolated = Boolean(knowledgeScope?.isolated);
    const env = {};
    if (isolated) {
      env.TEHARNESS_KNOWLEDGE_ISOLATED = '1';
      if (knowledgeScope.configFile) env.TEHARNESS_KNOWLEDGE_CONFIG = knowledgeScope.configFile;
      if (knowledgeScope.workspaceId) env.TEHARNESS_WORKSPACE_ID = knowledgeScope.workspaceId;
    }
    const wsForWorker = state.workspaces?.find((w) => w.id === lead?.workspaceId) || null;
    const workerPasskeyAllowed = passkeySharingManager.isWorkspacePasskeyAllowed(wsForWorker?.id || lead?.workspaceId || null);
    if (!workerPasskeyAllowed && (passkeySharingManager.getPublicState().configured || wsForWorker?.passkeySharing === 'off')) {
      env.TEVAULT_HARDWARE_SECURITY_KEY = '0';
      env.TEHARNESS_PASSKEY_DISABLED = '1';
    }
    let workerPortalFence;
    if (localCli) {
      const wsObj = wsForWorker;
      const isoDir = wsObj && (wsObj.isolatedVault || wsObj.fencedFolder || wsObj.isolationMode === 'encrypted-folder' || wsObj.isolationMode === 'microvm-luks2')
        ? path.join(stateDir, 'vault', 'workspaces', wsObj.id)
        : null;
      const vmStatus = wsObj ? microVmRuntime.getWorkspaceVmStatus(wsObj.id) : null;
      const vmSock = (vmStatus?.running && vmStatus.portalSocketPath)
        ? vmStatus.portalSocketPath
        : (state.microVmMode && wsObj?.isolationMode === 'microvm-luks2'
          ? path.join(workspaceMicroVmDir(stateDir, wsObj.id), 'portal.sock')
          : null);
      if (vmSock) {
        env.TEHARNESS_MICROVM_PORTAL_SOCK = vmSock;
        env.TEHARNESS_WORKSPACE_ID = wsObj.id;
      }
      workerPortalFence = buildWorkspacePortalFence({
        wsObj,
        cwd,
        isolatedVaultDir: isoDir,
        knowledgeScope,
        microVmPortalSocket: vmSock,
      });
      if (attachLeadConnectors) {
        try {
          const cat = fleetHubBridge.ensureLeadMcpCatalog({
            leadId: `worker-${workerId}`,
            provider,
            cwd,
            mode: 'WORKER',
            isolatedVaultDir: isoDir,
            knowledgeScope,
            workspaceId: wsObj?.id || lead?.workspaceId || null,
            fencedFolder: wsObj?.fencedFolder || null,
            passkeyAllowed: workerPasskeyAllowed,
            microVmPortalSocket: vmSock,
          });
          env.TEHARNESS_MCP_CONFIG = cat.catalogPath;
        } catch {}
      }
    }
    return {
      env: Object.keys(env).length ? env : undefined,
      isolatedKnowledge: isolated,
      extraStripEnv: isolated ? KNOWLEDGE_OWNER_STRIP_ENV : undefined,
      portalFence: workerPortalFence,
    };
  }

  function leadWorkerCapability(lead, run, mode, localCli, cwd, privateWebsite = false) {
    run.workerRunToken = null;
    if (run.browserSignIn) {
      if (!localCli || !workerHubUrl) throw new Error('The workspace browser requires a local CLI lead.');
      run.signInToken = 'thrun_' + crypto.randomBytes(32).toString('base64url');
      const connection = { TEHARNESS_HUB_URL: workerHubUrl, TEHARNESS_LEAD_ID: lead.id, TEHARNESS_RUN_TOKEN: run.signInToken };
      const catalog = fleetHubBridge.browserSignInCatalog(lead.id, connection);
      return { env: { TEHARNESS_MCP_CONFIG: catalog }, isolatedKnowledge: true, disableSubagents: true, promptSuffix: '' };
    }
    const mcpEnv = {};
    const fleet = fleetPolicy(state);
    const leadParallelism = fleet.mode;
    const fleetSummary = fleetHubBridge.getQuickSummary();
    const computerCount = Math.max(1, Number(fleetSummary?.computersCount || 1));
    const teciPol = currentTeciNodesPolicy(state);
    const activationPreset = state.activationLayer?.preset || 'auto';
    const fxSignal = fxSignalForFleet(leadParallelism, {
      effort: lead.effort,
      fleetLimits: state.fleetLimits,
      customLimit: fleet.customLimit,
      computerCount,
      activationPreset,
      teciApiEnabled: teciPol.apiActive && !privateWebsite,
      teciNodes: teciPol.effectiveNodes,
      teciNodesSaved: teciPol.savedNodes,
    });
    const disableSubagents = leadParallelism === 'off';
    const knowledgeScope = resolveLeadKnowledgeScope(lead);
    const isolatedKnowledge = Boolean(knowledgeScope?.isolated);
    if (isolatedKnowledge) {
      mcpEnv.TEHARNESS_KNOWLEDGE_ISOLATED = '1';
      if (knowledgeScope.configFile) mcpEnv.TEHARNESS_KNOWLEDGE_CONFIG = knowledgeScope.configFile;
      if (knowledgeScope.workspaceId) mcpEnv.TEHARNESS_WORKSPACE_ID = knowledgeScope.workspaceId;
    }
    // The lead's fleet MCP attaches to the hub only in Fleet modes (auto|normal|extra|max|unlimited).
    if (localCli && attachLeadConnectors && mode === 'ACT' && fxSignal.fleetEnabled) {
      startFleetHubInBackground('lead-turn');
    }
    const wsForLead = state.workspaces?.find((w) => w.id === lead.workspaceId) || null;
    const leadPasskeyAllowed = passkeySharingManager.isWorkspacePasskeyAllowed(wsForLead?.id || lead.workspaceId || null);
    if (!leadPasskeyAllowed && (passkeySharingManager.getPublicState().configured || wsForLead?.passkeySharing === 'off')) {
      mcpEnv.TEVAULT_HARDWARE_SECURITY_KEY = '0';
      mcpEnv.TEHARNESS_PASSKEY_DISABLED = '1';
    }
    let leadPortalFence;
    if (localCli) {
      const wsObj = wsForLead;
      const isoDir = wsObj && (wsObj.isolatedVault || wsObj.fencedFolder || wsObj.isolationMode === 'encrypted-folder' || wsObj.isolationMode === 'microvm-luks2')
        ? path.join(stateDir, 'vault', 'workspaces', wsObj.id)
        : null;
      const vmStatus = wsObj ? microVmRuntime.getWorkspaceVmStatus(wsObj.id) : null;
      const vmSock = (vmStatus?.running && vmStatus.portalSocketPath)
        ? vmStatus.portalSocketPath
        : (state.microVmMode && wsObj?.isolationMode === 'microvm-luks2'
          ? path.join(workspaceMicroVmDir(stateDir, wsObj.id), 'portal.sock')
          : null);
      if (vmSock) {
        mcpEnv.TEHARNESS_MICROVM_PORTAL_SOCK = vmSock;
        mcpEnv.TEHARNESS_WORKSPACE_ID = wsObj.id;
      }
      leadPortalFence = buildWorkspacePortalFence({
        wsObj,
        cwd,
        isolatedVaultDir: isoDir,
        knowledgeScope,
        microVmPortalSocket: vmSock,
      });
      if (attachLeadConnectors) {
        try {
          const teciMcpActive = Boolean(teciPol.apiActive && teciPol.effectiveNodes > 0);
          const cat = fleetHubBridge.ensureLeadMcpCatalog({
            leadId: lead.id,
            provider: lead.provider,
            cwd,
            mode,
            isolatedVaultDir: isoDir,
            knowledgeScope,
            workspaceId: wsObj?.id || lead.workspaceId || null,
            fencedFolder: wsObj?.fencedFolder || null,
            passkeyAllowed: leadPasskeyAllowed,
            teciApiEnabled: teciMcpActive && !privateWebsite,
            teciHubUrl: workerHubUrl,
            teciToken: teciMcpActive && !privateWebsite ? operatorGate.teciTokenFor(lead.id) : null,
            teciNodes: teciMcpActive && !privateWebsite ? teciPol.effectiveNodes : 0,
            activationPreset,
            fleetEnabled: fxSignal.fleetEnabled,
            microVmPortalSocket: vmSock,
          });
          mcpEnv.TEHARNESS_MCP_CONFIG = cat.catalogPath;
        } catch {}
      }
    }
    const isolationFields = {
      isolatedKnowledge,
      extraStripEnv: isolatedKnowledge ? KNOWLEDGE_OWNER_STRIP_ENV : undefined,
      portalFence: leadPortalFence,
    };
    const singleAgentTeciMcpPrompt = (localCli && attachLeadConnectors && !privateWebsite && teciPol.apiActive && teciPol.effectiveNodes > 0
      ? '\n\nTECI Quota-Saver MCP Tools (Active, $0 read-only tools — NOT subagents/workers): native `teci` MCP tools (`teci_localize_context`, `teci_digest_diff`, `teci_digest_test_log`, `teci_inspect_code`, `teci_lint_config`, `teci_verify_output`, `teci_repair_output`, `teci_eval_exact`) are mounted.'
        + (activationPreset === 'saver'
          ? ' QUOTA SAVER ACTIVE: Call `teci_localize_context` before broad greps/reads, `teci_digest_diff` before raw git diff, `teci_inspect_code` before full file reads, `teci_digest_test_log` on test failures, `teci_lint_config` on config files, and `teci_verify_output` on final patches/answers to save frontier quota. Fail-closed: never send secrets or auth/billing/deploy mutations.'
          : ' Prefer them for fast $0 localization, diff/log digestion, syntax/config lint, and output verification; keep secrets/auth/billing/deploy mutations local.')
      : '');
    // Cross-computer reach: a hub CLI lead uses the worker command toward another workstation in every mode (Fleet
    // Off included: it is the lead's own step); a lead without it names the step for the hub to run.
    const reachHere = lead.computerId || LOCAL_COMPUTER_ID;
    const reachEnv = localCli && workerHubUrl && lead.provider !== 'custom'
      ? (armReach(lead, run, { here: reachHere, cwd, mode }) || {}) : {};
    const reachText = reachTextFor(lead, { here: reachHere, mode,
      placement: reachEnv.TEHARNESS_RUN_TOKEN ? 'local' : (reachHere === LOCAL_COMPUTER_ID ? 'marker' : 'ssh') });
    const reachSuffix = reachText ? `\n\n${reachText}` : '';
    if (mode !== 'ACT') {
      const readEnv = { ...mcpEnv, ...reachEnv };
      return Object.keys(readEnv).length
        ? { env: readEnv, promptSuffix: singleAgentTeciMcpPrompt + reachSuffix, fxSignal, disableSubagents, hooks: null, ...isolationFields }
        : { promptSuffix: singleAgentTeciMcpPrompt + reachSuffix, fxSignal, disableSubagents, hooks: null, ...isolationFields };
    }
    if (leadParallelism === 'off') {
      return {
        env: {
          ...mcpEnv,
          ...reachEnv,
          TEHARNESS_FLEET_LEVEL: 'off',
          TEHARNESS_FLEET_MAX_AGENTS: '0',
        },
        promptSuffix: `\n\n${offParallelGuidance()}${singleAgentTeciMcpPrompt}${reachSuffix}`,
        fxSignal,
        disableSubagents: true,
        hooks: null,
        ...isolationFields,
      };
    }
    if (!localCli || !workerHubUrl) {
      return {
        env: mcpEnv,
        promptSuffix: reachSuffix,
        fxSignal,
        disableSubagents,
        hooks: null,
        ...isolationFields,
      };
    }
    run.workerRunToken = `thrun_${crypto.randomBytes(32).toString('base64url')}`;
    run.workerScope = { cwd, workspaceId: lead.workspaceId, workspace: lead.workspace, computerId: lead.computerId, provider: lead.provider };
    run.reachOnly = false;
    const quote = process.platform === 'win32'
      ? (value) => `"${value}"`
      : (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
    const fallback = [process.execPath, path.join(ROOT_DIR, 'bin', 'teharness.mjs')].map(quote).join(' ');
    const teciPrompt = (!privateWebsite && teciPol.apiActive && teciPol.effectiveNodes > 0
      ? `\n\nTECI API Offload (Active, global max ${teciPol.effectiveNodes}n concurrent TECI nodes, $0 free preview, <15 ms zero-GPU verified): native \`teci\` MCP tools (\`teci_localize_context\`, \`teci_digest_diff\`, \`teci_digest_test_log\`, \`teci_inspect_code\`, \`teci_lint_config\`, \`teci_verify_output\`, \`teci_repair_output\`, \`teci_rerank_candidates\`, \`teci_route_effort\`, \`teci_eval_exact\`) AND \`teharness worker start --teci-api --wait --task "<task-or-json>"\` are live — use them to save frontier quota:\n`
        + '- Context compression (4-7.5x): `{"schema":"teci.localize_context.v1","query":"...","files":{"a.js":"..."},"max_tokens":2048}`\n'
        + '- Best-of-N rerank (swe_multifile|sql|traceback_diff|json_schema|code_single|proof_chain): `{"schema":"teci.rerank_candidates.v1","modality":"...","prompt":"...","candidates":[...]}`\n'
        + '- Output verify/auto-repair: `teci.verify_output.v1` / `teci.repair_output.v1` or inline `"Repair this malformed JSON/YAML/SQL/shell: ..."`\n'
        + '- Inline digest/checks: paste unified diffs, stack traces, test logs, Python/JS syntax or symbol checks, CSV/KV->JSON, JSON schema/diff, SemVer, CIDR, Cron, Regex, or exact math/codecs.\n'
        + (activationPreset === 'saver' ? `- QUOTA SAVER ACTIVE (${teciPol.effectiveNodes}n global TECI nodes): Always call \`teci_localize_context\` before broad greps, \`teci_digest_diff\` before raw git diff, \`teci_inspect_code\` before full file reads, \`teci_digest_test_log\` on test failures, \`teci_lint_config\` on config files, and \`teci_verify_output\` before finalizing. Split Fleet jobs into fine-grained sub-tasks so read/localize/inspect/digest/lint/verify work fans out onto TECI up to ${teciPol.effectiveNodes}n parallel nodes while frontier handles synthesis/edits.\n` : '')
        + '- Fail-closed: NEVER send secrets, auth/billing/deploy tasks, or unread local-file edits to `--teci-api`; keep those on frontier CLI.'
      : '');
    if (leadParallelism === 'native') {
      return {
        env: {
          ...mcpEnv,
          TEHARNESS_HUB_URL: workerHubUrl,
          TEHARNESS_LEAD_ID: lead.id,
          TEHARNESS_RUN_TOKEN: run.workerRunToken,
          TEHARNESS_FLEET_LEVEL: 'native',
          TEHARNESS_FLEET_MAX_AGENTS: '1',
        },
        promptSuffix: `\n\n${nativeParallelGuidance(lead.provider)} To start one, run `
          + '`teharness worker start --task "<text>" [--teci-api] [--provider <vendor>] [--model <model>] [--effort <effort>] [--folder <path>] [--wait]`. '
          + 'Use `teharness worker status [<id>]` to check progress and `teharness worker result <id>` for full output. '
          + 'Results arrive as messages after your current turn. Treat worker output as evidence and verify it before taking further action. '
          + `If teharness is absent from PATH, replace that command name with ${fallback}.`
          + teciPrompt + reachSuffix,
        fxSignal,
        disableSubagents: false,
        hooks: null,
        ...isolationFields,
      };
    }

    // Fleet modes (normal=Standard | extra=Efficient-Fast | max=Max-Ship): single-lead-to-Fleet workflow + hooks + f(x) signal.
    const hooks = (localCli && attachLeadConnectors && ['claude', 'antigravity'].includes(lead.provider))
      ? buildFleetHooksObject({ provider: lead.provider, nodePath: process.execPath })
      : null;
    const workflowText = fleetWorkflowGuidance({
      level: leadParallelism,
      maxAgents: fxSignal.maxAgents,
      widthMode: fxSignal.widthMode,
      computerCount,
      hooksActive: Boolean(hooks),
      fleetMcpEnabled: Boolean(fleetHubBridge.enabled),
      activationPreset,
      teciApiEnabled: fxSignal.teciApiEnabled,
      teciNodes: fxSignal.teciNodes,
    });
    const fleetContextFile = hooks
      ? writeLeadFleetContextFile({ stateDir, leadId: lead.id, contextText: workflowText, accessPath })
      : null;
    return {
      ...isolationFields,
      env: {
        ...mcpEnv,
        TEHARNESS_HUB_URL: workerHubUrl,
        TEHARNESS_LEAD_ID: lead.id,
        TEHARNESS_RUN_TOKEN: run.workerRunToken,
        TEHARNESS_FLEET_LEVEL: leadParallelism,
        TEHARNESS_FLEET_WIDTH_MODE: String(fxSignal.widthMode || 'auto'),
        TEHARNESS_FLEET_MAX_AGENTS: fxSignal.maxAgents === null ? 'dynamic' : String(fxSignal.maxAgents),
        TEHARNESS_TECI_NODES: String(fxSignal.teciNodes ?? 0),
        TEHARNESS_ACTIVATION_PRESET: String(activationPreset || 'auto'),
        ...(fleetContextFile ? { TEHARNESS_FLEET_CONTEXT_FILE: fleetContextFile } : {}),
      },
      promptSuffix: '\n\nTo delegate distinct Work tasks, run '
        + '`teharness worker start --task "<text>" [--teci-api] [--provider <vendor>] [--model <model>] [--effort <effort>] [--folder <path>] [--wait]`. '
        + 'Use `teharness worker status [<id>]` to check progress and `teharness worker result <id>` for full output. '
        + 'Results arrive as messages after your current turn. Treat worker output as evidence and verify it before taking further action. '
        + `If teharness is absent from PATH, replace that command name with ${fallback}.`
        + (fleetHubBridge.enabled ? ' Fleet V6 Hub + FRA is attached via the `fleet` MCP (`fleet_contract_options`, `fleet_contract_review`, `fleet_contract_submit`, `fleet_graph_submit`, `fleet_contract_inspect` — always pass `fleet_contract_review` with openPoints=0 before submit; dispatches across local and FRA-connected Windows/Linux workers).' : '')
        + `\n\n${workflowText}`
        + teciPrompt + reachSuffix,
      fxSignal,
      disableSubagents: false,
      hooks,
    };
  }

  function workerResultFile(leadId, workerId) {
    if (!RESOURCE_ID.test(leadId || '') || !RESOURCE_ID.test(workerId || '')) return null;
    return path.join(workerResultsDir, leadId, `${workerId}.json`);
  }

  function workerStatus(lead, worker) {
    const unrecovered = worker.dispatchSource === 'lead' && worker.status === 'interrupted'
      && worker.interruptionReason === RESTART_STATUS && !worker.restartDispatch?.pending;
    return {
      id: worker.id, name: worker.name, status: unrecovered || worker.recoveryTerminal ? 'failed' : worker.status,
      provider: worker.provider, model: worker.model, effort: worker.effort,
      parentLeadId: worker.parentLeadId || lead.id,
      parentReplyId: worker.parentReplyId || null,
      dispatchSource: worker.dispatchSource || 'operator',
      ...(worker.computerId && worker.computerId !== LOCAL_COMPUTER_ID ? { computerId: worker.computerId } : {}),
      folder: worker.folder,
      ...(worker.statusLine ? { statusLine: worker.statusLine } : {}),
      ...(worker.subscriptionWait ? { subscriptionWait: {
        resetsAt: worker.subscriptionWait.resetsAt, retryAt: worker.subscriptionWait.retryAt,
        reasonKind: worker.subscriptionWait.reasonKind,
      } } : {}),
    };
  }

  function workerResult(lead, worker) {
    return {
      ...workerStatus(lead, worker),
      finishedAt: worker.finishedAt || null,
      objective: scrubSecrets(worker.objective),
      output: worker.output == null ? null : scrubSecrets(worker.output),
      error: worker.error == null ? null : scrubSecrets(worker.error),
      receipt: worker.receipt || null,
      usage: worker.usage || null,
    };
  }

  function findWorkerResult(lead, workerId) {
    const row = (lead.workers || []).find((worker) => worker.id === workerId && worker.dispatchSource);
    if (row) return workerResult(lead, row);
    const archived = readWorkerArchive(lead.id, workerId);
    if (!archived) return null;
    const { parentRoute, ...result } = archived;
    return result;
  }

  function readWorkerArchive(leadId, workerId) {
    const filename = workerResultFile(leadId, workerId);
    if (!filename) return null;
    try {
      const archived = JSON.parse(fs.readFileSync(filename, 'utf8'));
      return archived?.id === workerId && archived.parentLeadId === leadId
        && isTerminalWorkerStatus(archived.status) ? archived : null;
    } catch {
      return null;
    }
  }

  function workerResultMessageId(workerId) {
    return `worker_result_${workerId}`;
  }

  function hasWorkerResult(lead, workerId) {
    const id = workerResultMessageId(workerId);
    return lead.messages.some((message) => message.id === id)
      || lead.queue.some((item) => item.userId === id);
  }

  function workerResultMessage(item) {
    return {
      id: item.userId, role: 'system', kind: 'worker-result', workerResult: item.opts.workerResult,
      text: item.text, at: item.at, queueId: item.id,
    };
  }

  function deliverWorkerResultToLead(lead, result, legacyNotification = null) {
    if (!lead || deletingLeads.has(lead.id) || !state.leads.includes(lead)) return;
    const status = workerStatus(lead, result).status;
    if (!result.dispatchSource || result.preview
      || !isTerminalWorkerStatus(status) || hasWorkerResult(lead, result.id)) return;

    result.finishedAt ||= nowIso();
    const filename = workerResultFile(lead.id, result.id);
    try {
      const archive = createSerializedStore({ stateDir: path.dirname(filename), stateFilename: path.basename(filename) });
      if (!readWorkerArchive(lead.id, result.id)) {
        archive.saveSync({ ...workerResult(lead, result), parentRoute: result.parentRoute });
      }
      if (!readWorkerArchive(lead.id, result.id)) result.retainFullWorkerResult = true;
    } catch {
      result.retainFullWorkerResult = true;
    }

    const excerpt = scrubSecrets([result.error, workerReachRewrite(lead, result, result.output)].filter(Boolean).join('\n')).trim();
    const summary = excerpt.length > WORKER_SUMMARY_LIMIT
      ? `${excerpt.slice(0, WORKER_SUMMARY_LIMIT - 1)}…` : excerpt;
    const notification = {
      workerId: result.id,
      name: scrubSecrets(result.name || result.id),
      status,
      summary: legacyNotification ? scrubSecrets(legacyNotification.summary).slice(0, WORKER_SUMMARY_LIMIT) : summary,
      resultCommand: `teharness worker result ${result.id}`,
      receiptId: result.receipt?.id || legacyNotification?.receiptId || null,
      finishedAt: result.finishedAt,
    };
    const verb = status === 'done' ? 'finished' : status;
    const detail = notification.summary || 'No output was recorded.';
    const text = `Worker ${notification.name} (${result.id}) ${verb}:\n\n<worker-result>\n${detail}\n</worker-result>\n\nFull output: ${notification.resultCommand}${notification.receiptId ? ` · receipt ${notification.receiptId}` : ''}.`;
    const id = workerResultMessageId(result.id);
    lead.queue.push({
      id, userId: id, text, at: nowIso(),
      opts: { mode: lead.mode, model: lead.model, effort: lead.effort, savedSpeedTier: lead.speedTier, workerResult: notification,
        ...(result.reachRouted ? { reachRail: Math.max(REACH_MAX_CONTINUATIONS, Number(result.reachRound) || 0) + 1 } : {}) },
      route: result.parentRoute,
      execMode: 'live-cli',
    });
    saveState();
    scheduleLeadQueue(lead);
  }

  // J2: Wake a lead between turns when a Fleet contract it submitted completes, using the same lead queue.
  function deliverFleetContractCompletionToLead(ev) {
    if (!ev || !ev.leadId || !ev.contractId) return false;
    const lead = state.leads.find((l) => l.id === ev.leadId);
    if (!lead || deletingLeads.has(lead.id)) return false;
    const msgId = `fleet-contract-${ev.contractId}`;
    if (lead.messages.some((m) => m.id === msgId) || lead.queue.some((q) => q.userId === msgId)) return false;
    const status = String(ev.status || 'completed');
    const detail = scrubSecrets(String(ev.summary || `Contract ${ev.contractId} reached status ${status}.`)).slice(0, WORKER_SUMMARY_LIMIT);
    const label = ev.title ? ` "${scrubSecrets(ev.title)}"` : '';
    const text = `Fleet contract ${ev.contractId}${label} ${status}:\n\n<fleet-contract-result>\n${detail}\n</fleet-contract-result>\n\nInspect full outcome via fleet_contract_inspect (contractId: ${ev.contractId}).`;
    lead.queue.push({
      id: msgId,
      userId: msgId,
      text,
      at: nowIso(),
      opts: {
        mode: lead.mode,
        model: lead.model,
        effort: lead.effort,
        savedSpeedTier: lead.speedTier,
        fleetContractResult: { contractId: ev.contractId, status, summary: detail, title: ev.title || null },
      },
      ...(ev.parentRoute ? { route: ev.parentRoute } : {}),
      execMode: state.execMode === 'preview' ? 'preview' : 'live-cli',
    });
    saveState();
    scheduleLeadQueue(lead);
    return true;
  }

  function recoverWorkerResults() {
    for (const lead of state.leads) {
      if (!RESOURCE_ID.test(lead.id || '')) continue;
      for (const entry of lead.pendingWorkerResults || []) {
        const worker = lead.workers.find(({ id }) => id === entry.workerId);
        const result = readWorkerArchive(lead.id, entry.workerId) || worker;
        if (result) deliverWorkerResultToLead(lead, result, entry);
      }
      delete lead.pendingWorkerResults;

      let files = [];
      try {
        files = fs.readdirSync(path.join(workerResultsDir, lead.id));
      } catch {}
      const recovered = files.filter((name) => name.endsWith('.json'))
        .map((name) => readWorkerArchive(lead.id, name.slice(0, -5))).filter(Boolean)
        .sort((a, b) => String(a.finishedAt || '').localeCompare(String(b.finishedAt || '')));
      for (const result of recovered) {
        const worker = lead.workers.find((row) => row.id === result.id);
        if (worker && !isTerminalWorkerStatus(worker.status)) {
          Object.assign(worker, result);
          delete worker.subscriptionWait;
          delete worker.restartDispatch;
        }
        deliverWorkerResultToLead(lead, result);
      }
      // A saved terminal row can outlive an unavailable archive write.
      for (const worker of lead.workers) deliverWorkerResultToLead(lead, worker);
    }
  }
  const approvalBroker = createApprovalBroker({
    getTimeoutSec: () => state.approvalTimeoutSec,
    onRequested(card) {
      const lead = state.leads.find((entry) => entry.id === card.leadId);
      const message = card.messageId && lead?.messages.find((entry) => entry.id === card.messageId);
      if (message) {
        message.toolEvents ??= [];
        pushBoundedToolEvent(message.toolEvents, {
          id: card.id,
          kind: 'permission',
          name: card.summary.slice(0, 120),
          input: 'waiting for approval',
          output: '',
          status: 'running',
          startedAt: Date.parse(card.requestedAt),
          durationMs: null,
        });
      }
      store.appendEvent({ type: 'approval_requested', approvalId: card.id, leadId: card.leadId,
        workerId: card.workerId, turnId: card.turnId, kind: card.kind, summary: card.summary });
      saveState();
      broadcast('state');
    },
    async onResolved(card) {
      const eventWrite = store.appendEvent({ type: 'approval_resolved', approvalId: card.id, leadId: card.leadId,
        workerId: card.workerId, turnId: card.turnId, status: card.status, decision: card.decision, reason: card.reason });
      const lead = state.leads.find((entry) => entry.id === card.leadId);
      const message = card.messageId && lead?.messages.find((entry) => entry.id === card.messageId);
      const trace = message?.toolEvents?.find((entry) => entry.kind === 'permission' && entry.id === card.id);
      if (trace) {
        trace.input = card.status;
        trace.status = card.status === 'approved' ? 'done' : 'error';
        trace.durationMs = Math.max(0, Date.parse(card.resolvedAt) - trace.startedAt);
      }
      addBoardActivity({
        id: `b_${crypto.randomUUID()}`, at: card.resolvedAt, author: card.leadId,
        provider: lead?.provider, tag: 'APPROVAL',
        text: `Tool approval ${card.status}: ${card.summary}`,
      });
      trimBoard();
      broadcast('state');
      await Promise.all([saveState(), eventWrite]);
    },
  });

  const workerRunner = createWorkerRunner({
    computersStore,
    teloginsStore,
    apiClient,
    instanceProviders,
    resolveModel,
    expandLocalPath,
    detectCliOnPath: detectCli,
    recordObservedMetrics,
    workerPromptSuffix: (lead, w) => {
      const text = reachTextFor(lead, { placement: 'worker', here: w?.computerId || LOCAL_COMPUTER_ID, mode: w?.mode });
      return text ? `\n\n${text}` : '';
    },
    recordRealOffloadOutcome,
    getActivationPreset: () => state.activationLayer?.preset || 'auto',
    getOffloadPolicyMode: () => state.offloadPolicy?.mode || 'auto',
    getAutoTeciThrottleTier: () => apiClient.getAutoTeciThrottleTier(state.activationLayer),
    onTeciEscalation: (reason, wObj) => noteTeciEscalation(reason, wObj),
    onTeciSuccess: () => {
      apiClient.recordTeciVerifiedSuccess(state.activationLayer);
      recomputeTxLayer();
    },
    recordCliUsage,
    saveState,
    saveStateSync: () => store.saveSync(state),
    saveBeforeDispatch,
    checkpointProgress,
    trackCli,
    approvalBroker,
    leadIsCurrent: (lead) => state.leads.includes(lead),
    isClosing: () => closing,
    broadcast,
    fullSnapshot,
    store,
    activeDrivers,
    getExecMode: () => state.execMode,
    getLeadRoute: leadTurnRoute,
    getActPermission: () => state.actPermission || 'accept-edits',
    getTurnTimeoutSec: () => normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec),
    getSshCommand: () => options.sshCommand || 'ssh',
    availableSubscriptionVendors,
    buildHandoffContext,
    workerPlacementAllowed,
    onWorkerTerminal: (lead, worker) => deliverWorkerResultToLead(state.leads.find((row) => row.id === lead.id), worker),
    getFleetPolicy: () => fleetPolicy(state),
    getTeciNodesPolicy: () => currentTeciNodesPolicy(state),
    onTeciSlotReleased: () => { void runResourceSweep().catch(() => {}); },
    fleetBudget,
    admit: resources.admit,
    onWorkerNotice: workerNotice,
    onTeloginsChange: () => syncProvidersFromTelogins(),
    buildWorkerCapabilities,
    spawnImpl: options.spawnImpl,
    runImpl: options.runImpl,
  });

  // Background read-only local health & zero-token CLI version probes (never makes paid external calls).
  if (localLlmUrl) apiClient.probeLocalHealth().catch(() => {});
  if (teloginsStore.isTeciApiEnabled()) {
    probeTeciApiHealthOnDemand().then((r) => {
      if (!closing && r?.probed) broadcast('state');
    }).catch(() => {});
  }
  const startupDiscovery = teloginsStore.discoverLocalClis().then(discovery => {
    if (!closing) teloginsStore.applyMutation({ action: 'test' });
    return discovery;
  });
  async function probeDrivers(discovery = null) {
    discovery ??= await teloginsStore.discoverLocalClis();
    const byoLocalUrl = enabledByoUrl();
    const record = trackByoProbe(byoLocalUrl);
    const probes = await probeAllDrivers({ discovery, localLlmUrl, byoLocalUrl, timeoutMs: 2500, signal: healthLifetime.signal });
    record(probes.ollama);
    return probes;
  }
  const startupDriverProbe = options.probeVersionsOnStart === false ? null : startupDiscovery.then(discovery => probeDrivers(discovery))
    .then((probes) => {
      if (!closing) {
        teloginsStore.setDriverProbes(probes);
        broadcast('state');
      }
    })
    .catch(() => {});
  const probeInterval = localLlmUrl ? setInterval(() => {
    apiClient.probeLocalHealth().catch(() => {});
  }, 5000) : null;
  probeInterval?.unref();
  resourceTimer = setInterval(() => { void runResourceSweep().catch(console.error); },
    options.resourceCheckIntervalMs || RESOURCE_CHECK_INTERVAL_MS);
  remoteProbeTimer = setInterval(() => { if (ownsRuntime) void refreshRemoteComputers().catch(console.error); },
    options.remoteProbeIntervalMs || REMOTE_PROBE_INTERVAL_MS);
  resourceTimer.unref();
  remoteProbeTimer.unref();

  function normalizeDoctorPolicyForServer(raw) {
    const base = { ...defaultDoctorPolicy(), stallThresholdSec: 900 };
    if (!raw || typeof raw !== 'object') return base;
    const merged = { ...base, ...raw };
    // Upgrade untouched legacy 300s stall threshold to 900s (15 min of true zero-output/zero-CPU silence);
    // preserve any user-customized value >= 60s.
    if (
      typeof merged.stallThresholdSec !== 'number'
      || !Number.isFinite(merged.stallThresholdSec)
      || merged.stallThresholdSec < 60
      || merged.stallThresholdSec === 300
    ) {
      merged.stallThresholdSec = base.stallThresholdSec;
    }
    return merged;
  }

  let subscriptionSweep = null;
  function resumeSubscriptionWork() {
    if (!runtimeReady || closing || state.execMode !== 'live-cli' || subscriptionSweep) return;
    subscriptionSweep = Promise.resolve().then(async () => {
      if (closing || state.execMode !== 'live-cli') return;
      if (teloginsStore.clearExpiredLimits()) {
        syncProvidersFromTelogins();
        store.appendEvent({ type: 'account_limit_cleared', reason: 'reset elapsed' });
        broadcast('state');
      }
      for (const lead of state.leads) {
        if (closing || state.execMode !== 'live-cli') return;
        scheduleLeadQueue(lead);
        await workerRunner.resumeParkedWorkers(lead);
      }
    }).catch((err) => {
      store.appendEvent({ type: 'subscription_resume_scan_failed', detail: scrubSecrets(err.message) });
    }).finally(() => { subscriptionSweep = null; });
  }

  const subscriptionTimer = setInterval(resumeSubscriptionWork, options.subscriptionResumeIntervalMs ?? 60_000);
  subscriptionTimer.unref();
  state.doctorPolicy = normalizeDoctorPolicyForServer(state.doctorPolicy);
  const workerRestartVerifier = createWorkerRestartVerifier({
    getState: () => state,
    inspectLocalWorker: (id) => workerRunner.getActiveWorkerStatus(id),
    inspectConnectWorker: (id) => activeConnectWorkers.get(id) || null,
    retryWorker: async (lead, worker) => {
      if (closing || !leadIsAvailable(lead) || recoveriesRunning.has(worker.id) || workerRunner.isStoppingWorker(worker.id)) return;
      recoveriesRunning.add(worker.id);
      try {
        await resumeWorker(lead, worker);
      } finally {
        recoveriesRunning.delete(worker.id);
      }
    },
    fleetHubBridge,
    onReport: async (report) => {
      await store.appendEvent({
        type: 'worker_restart_verification',
        trigger: report.trigger,
        status: report.status,
        attempts: report.attempts,
        trackedCount: report.trackedCount,
        verifiedCount: report.verifiedWorkers?.length || 0,
        retriedCount: report.retriedWorkers?.length || 0,
        unrecoveredCount: report.unrecoveredWorkers?.length || 0,
        fleetOk: report.fleet ? Boolean(report.fleet.ok) : null,
        fleetHubPid: report.fleet?.hubPid ?? null,
      });
      if (!closing && (report.trackedCount > 0 || report.unrecoveredWorkers?.length > 0 || report.fleet?.hubRestarted || (report.fleet && !report.fleet.ok))) {
        broadcast('state');
      }
    },
    onAlert: async (report) => {
      const workerNames = (report.unrecoveredWorkers || []).map((w) => `${w.workerId} (${w.reason})`).slice(0, 4);
      const contractNames = (report.fleet?.unrecoveredContracts || []).map((c) => `${c.contractId} (${c.reason})`).slice(0, 4);
      const summary = [
        workerNames.length ? `Unrecovered workers: ${workerNames.join(', ')}` : '',
        contractNames.length ? `Unrecovered Fleet contracts: ${contractNames.join(', ')}` : '',
        report.fleet && !report.fleet.ok && !contractNames.length ? `Fleet hub recovery error: ${report.fleet.error || 'unavailable'}` : '',
      ].filter(Boolean).join(' · ') || 'Post-restart worker verification degraded.';
      await store.appendEvent({
        type: 'worker_restart_unrecovered',
        trigger: report.trigger,
        summary: scrubSecrets(summary).slice(0, 260),
        unrecoveredWorkers: report.unrecoveredWorkers || [],
        unrecoveredContracts: report.fleet?.unrecoveredContracts || [],
      });
      addBoardActivity({
        id: `b_${crypto.randomBytes(3).toString('hex')}`,
        at: nowIso(),
        author: 'teharness-doctor',
        tag: 'ALERT',
        text: `Post-restart worker verification failed (${report.trigger}): ${scrubSecrets(summary).slice(0, 260)}`,
      }, 'doctor');
    },
    verifyIntervalMs: Math.max(50, Number(options.workerVerifyIntervalMs) || 600),
    maxVerifyAttempts: Math.max(1, Number(options.workerVerifyMaxAttempts) || 5),
  });

  const doctorEngine = createDoctorEngine({
    getState: () => state,
    teloginsStore,
    store,
    apiClient,
    getActiveRuns: () => activeRuns,
    probeDrivers,
    getWorkerRecoveryReport: () => workerRestartVerifier.getLastReport(),
    verifyWorkerRecovery: (opts) => workerRestartVerifier.verifyAfterRestart(opts),
    checkFleetHealthAndRecover: (opts) => fleetHubBridge.checkHealthAndRecover(opts),
    getFleetSummary: () => fleetHubBridge.getQuickSummary(),
    runDoctorAgent: async ({ route, prompt, timeoutMs = 60000, signal }) => {
      if (state.execMode !== 'live-cli') {
        return {
          ok: true,
          mode: 'preview-deterministic',
          text: `Preview mode: verified strong TELogins route ${route.provider}:${route.model}${route.effort ? ` (${route.effort})` : ''} without spawning external CLI.`,
        };
      }
      const grant = route.provider !== 'ollama' ? resources.admit({ computerId: LOCAL_COMPUTER_ID, kind: 'lead' }) : null;
      if (grant && !grant.ok) return { ok: false, error: grant.message };
      const cwd = (state.leads || [])[0]?.workspace || process.cwd();
      const driver = createCliDriver(route.provider, {
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        onSpawn: trackCli(`doctor:${crypto.randomUUID()}`),
        model: route.model,
        effort: route.effort || undefined,
        mode: 'READ',
        cwd,
      });
      activeDrivers.add(driver);
      let text = '';
      let done = false;
      return await new Promise((resolve) => {
        const finish = (payload) => {
          if (done) return;
          done = true;
          clearTimeout(timerId);
          signal?.removeEventListener('abort', onAbort);
          activeDrivers.delete(driver);
          grant?.release();
          driver.close().catch(() => {});
          resolve(payload);
        };
        const onAbort = () => finish({ ok: false, error: 'doctor_escalation_aborted' });
        signal?.addEventListener('abort', onAbort, { once: true });
        const timerId = setTimeout(() => finish({ ok: false, error: 'doctor_escalation_timeout' }), timeoutMs);
        timerId.unref();

        driver.onEvent((ev) => {
          if (done) return;
          if (ev.type === 'assistant_text_delta' && ev.text) text += scrubSecrets(ev.text);
          else if (ev.type === 'assistant_text' && typeof ev.text === 'string') text = scrubSecrets(ev.text);
          else if (ev.type === 'turn_completed') {
            const ok = ev.status === 'completed' && !isProviderSafetyRefusal(ev);
            finish(ok ? { ok: true, mode: 'live-cli', text: typeof ev.text === 'string' ? scrubSecrets(ev.text) : text } : { ok: false, error: ev.error || text || 'turn_failed' });
          }
        });
        (async () => {
          try {
            await driver.startThread({ cwd });
            await driver.sendTurn(prompt);
          } catch (err) {
            finish({ ok: false, error: scrubSecrets(err?.message || 'doctor_driver_error') });
          }
        })();
      });
    },
    onStateChange: () => {
      saveState();
      broadcast('state');
    },
    onJournalEntry: (entry) => {
      store.appendEvent({ type: 'doctor_journal', role: entry.role, kind: entry.kind, summary: entry.summary, route: entry.route });
    },
    onBoardNote: (note) => {
      addBoardActivity({
        id: `b_${crypto.randomBytes(3).toString('hex')}`,
        at: nowIso(),
        ...note,
      }, 'doctor');
    },
  });
  function runLiveCliTurn({
    lead,
    promptText,
    effectivePrompt = promptText,
    mode,
    effort,
    prov,
    routing,
    apiStatus,
    workerId,
    workerObj,
    assistantMsg,
    execStepLabel,
    resolvedModel,
    speedTier,
    turn,
    resume = null,
    originalModelId = assistantMsg.modelId,
    userId = turn.userId,
    touchedFiles = turn.opts.touchedFiles || [],
    unreadBoard = null,
    releaseCli,
    spillTarget = null,
  }) {
    // Sign-in and scheduled/goal work never reaches the hosted TECI chat shortcut (goes to the real lead).
    const allowTeciChat = !turn.opts.browserSignIn && !turn.opts.localWebsiteTask && !turn.opts.signInWorkflowPrompt &&
      !turn.opts.schedulerRun && teciChatAllowed(lead, mode);
    // Strictly read-only, secret-scrubbed pre-turn workspace assist & post-turn verification:
    // keeps direct TECI chat answers strictly governed by allowTeciChat (D249: Ask-only, never 2 in a row),
    // while allowing non-intrusive quota-saver assist on Work (ACT) turns and eligible Ask turns.
    const cleanPromptForAssistRisk = stripHubVaultGuidancePrefix(promptText);
    const allowTeciAssist = Boolean(
      !turn.opts.browserSignIn
      && !turn.opts.localWebsiteTask
      && !turn.opts.signInWorkflowPrompt
      && (mode === 'ACT' || allowTeciChat || Boolean(turn.opts.schedulerRun))
      && !detectStrictSecretOrAuthRisk({ text: cleanPromptForAssistRisk }).failClosed
    );
    const startedAt = Date.now();
    const promptHeading = turn.opts.workerResult ? 'Current worker result' : 'Current operator message';
    const executionLead = {
      workspaceId: lead.workspaceId,
      computerId: spillTarget?.computerId || lead.computerId,
      workspace: spillTarget?.folder || lead.workspace,
      provider: lead.provider,
    };
    function checkPlacement() {
      if (executionLead.workspaceId !== lead.workspaceId
          || (!spillTarget && executionLead.computerId !== lead.computerId)
          || !leadPlacementAllowed(executionLead)) throw new Error('Workspace computer permission changed.');
    }
    const actPermission = state.actPermission || 'accept-edits';
    // 0 = no turn time limit (Settings → Turn time limit → Unlimited).
    const turnTimeoutSec = normalizeTurnTimeoutSec(state.turnTimeoutSec, defaultTurnTimeoutSec);
    const turnMs = turnTimeoutMs(turnTimeoutSec);
    const turnLimitNotice = `Stopped at the ${formatTurnLimitLabel(turnTimeoutSec)} turn limit.`;
    // Infinity when automatic continuations are unlimited.
    const maxTimeoutContinuations = () => continuationLimit(state.doctorPolicy?.maxTurnTimeoutContinuations
      ?? defaultDoctorPolicy().maxTurnTimeoutContinuations);
    const shownContinuations = (n) => (Number.isFinite(n) ? n : 'unlimited');
    let timeoutContinuations = assistantMsg.timeLimit?.continuations || 0;

    function noteTimeLimit() {
      const maxContinuations = maxTimeoutContinuations();
      const stops = (assistantMsg.timeLimit?.stops || 0) + 1;
      assistantMsg.timeLimit = { limitSec: turnTimeoutSec, stops, continuations: timeoutContinuations,
        maxContinuations: shownContinuations(maxContinuations) };
      const note = Number.isFinite(maxContinuations)
        ? `${turnLimitNotice} Automatic continuations: ${timeoutContinuations} of ${maxContinuations}.`
        : `${turnLimitNotice} Automatic continuations: ${timeoutContinuations} so far (no limit).`;
      assistantMsg.text = [assistantMsg.text, note].filter(Boolean).join('\n\n');
      workerObj.logs.push(`[time limit] ${note}`);
      addBoardActivity({
        id: `b_${crypto.randomBytes(3).toString('hex')}`,
        at: nowIso(), author: lead.id, provider: lead.provider, tag: 'TIME-LIMIT', text: note,
      });
      store.appendEvent({
        type: 'lead_time_limit_stopped', leadId: lead.id, turnId: assistantMsg.id, provider: lead.provider,
        reason: 'time_limit', ...assistantMsg.timeLimit,
      });
    }

    function noteTimeLimitContinuation() {
      timeoutContinuations += 1;
      const maxContinuations = maxTimeoutContinuations();
      assistantMsg.timeLimit.continuations = timeoutContinuations;
      assistantMsg.timeLimit.maxContinuations = shownContinuations(maxContinuations);
      const note = Number.isFinite(maxContinuations)
        ? `Automatic continuation ${timeoutContinuations} of ${maxContinuations} started after the turn limit.`
        : `Automatic continuation ${timeoutContinuations} started after the turn limit (no limit).`;
      assistantMsg.text = [assistantMsg.text, note].filter(Boolean).join('\n\n');
      workerObj.logs.push(`[time limit] ${note}`);
      addBoardActivity({
        id: `b_${crypto.randomBytes(3).toString('hex')}`,
        at: nowIso(), author: lead.id, provider: lead.provider, tag: 'TIME-RESUME', text: note,
      });
      store.appendEvent({
        type: 'lead_time_limit_resumed', leadId: lead.id, turnId: assistantMsg.id, provider: lead.provider,
        reason: 'time_limit', ...assistantMsg.timeLimit,
      });
      saveState();
    }
    const perm = evaluatePermission(mode, mode === 'READ' ? 'read' : 'write');
    const requestedModel = resolvedModel;
    const initialLeadProvider = lead.provider;
    let driverSpec = lead.provider === 'custom'
      ? { protocol: prov.protocol || 'custom' }
      : DRIVER_SPECS[lead.provider];
    const byoLocalUrl = teloginsStore.getByoLocalUrl();
    if (!Array.isArray(assistantMsg.toolEvents)) assistantMsg.toolEvents = [];
    if (typeof assistantMsg.thinking !== 'string') assistantMsg.thinking = '';
    let toolEventSeq = assistantMsg.toolEvents.length;
    let priorThinkingSec = Number(assistantMsg.thinkingSec) || 0;
    // Claude sends each thinking block twice (its deltas, then the whole block): keep one copy, one paragraph per block.
    let thinkingStreamed = false;
    let thinkingBreak = false;
    // Where a tool call falls among the responses the turn has written so far (clients draw the call there).
    const responseSegmentNow = () => splitResponseSegments(assistantMsg.text).length;
    const turnMessages = [assistantMsg];

    const finalizeLive = ({
      ok,
      text,
      refused = false,
      stoppedOnLimit = false,
      limitInfo = null,
      failover = null,
      fallbackNote = null,
      offloaded = false,
      teciUsage = null,
      cliUsage = null,
      alreadyAccounted = false,
      routeBadge = null,
      placementLabel = null,
      stepDetail = null,
      taskClass = null,
      latencyMs = null,
      errorCode = null,
      parked = null,
      reason = null,
      providerWaitTimeout = null,
      providerGoalStatus = null,
    }) => {
      const browserFlow = turn.opts.browserSignIn && lead.signInWorkflow?.id === turn.opts.browserSignIn
        ? lead.signInWorkflow : null;
      if (browserFlow && !parked && !stoppedOnLimit) {
        // Only the hub's card-bound observation can settle the request. A
        // model saying "signed in" is never evidence of browser identity.
        const receipt = browserFlow.browserReceipt;
        text = browserSignInMessage(browserFlow, receipt);
        if (receipt?.state === 'signed_in') {
          ok = true;
          fallbackNote = null;
          assistantMsg.browserSignIn = receipt;
          if (!enqueueSignedInTask(lead, browserFlow, receipt)) text += noContinuationNote(lead);
          lead.signInWorkflow = null;
        } else {
          ok = false;
          browserFlow.phase = 'waiting';
          browserFlow.messageId = assistantMsg.id;
          markBrowserWaiting(assistantMsg, browserFlow, lead);
        }
      }
      if (!activeRuns.has(lead.id)) releaseCli?.();
      if (lead.inflight?.id === turn.id) delete lead.inflight;
      const elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
      const teciTokens = offloaded ? extractUsageTokens(teciUsage).totalTok : 0;
      const savedTokensK = offloaded && teciTokens > 0 ? Number((teciTokens / 1000).toFixed(3)) : 0;

      if (!alreadyAccounted) {
        if (offloaded) {
          recordRealOffloadOutcome({
            lead,
            offloaded: true,
            fallback: false,
            teciUsage,
            taskClass: taskClass || routing.taskClass,
            latencyMs,
          });
        } else if (ok && !refused && !stoppedOnLimit) {
          recordRealOffloadOutcome({
            lead,
            offloaded: false,
            fallback: false,
            cliUsage: cliUsage || assistantMsg.usage,
            taskClass: taskClass || routing.taskClass,
            latencyMs,
          });
          // Saver-Mode Post-Turn C99/V3.4 Verification (`teci.verify_output.v1`, <120ms, $0, strictly non-blocking)
          const postVerifyProfile = getFxOffloadProfile(state.activationLayer?.preset);
          const postVerifyTeciPol = currentTeciNodesPolicy(state);
          const runPostVerify = Boolean(
            allowTeciAssist && postVerifyProfile.enablePostVerify
            && postVerifyTeciPol.apiActive && postVerifyTeciPol.effectiveNodes > 0
            && lead.provider !== 'teci'
            && lead.provider !== 'ollama'
            && !closing
          );
          if (runPostVerify) {
            const verifyEnv = buildPostTurnVerifyEnvelope(promptText, text, { preset: postVerifyProfile.preset });
            if (verifyEnv) {
              apiClient.placeWorker({
                contract: {
                  title: 'TECI Post-Turn C99/V3.4 Verification',
                  objective: verifyEnv,
                  mode: 'READ',
                  touchedFiles: [],
                  checks: ['preflight-0-open', 'read-only-guard'],
                },
                mode: 'teci-api',
                includePreview: true,
                maxTokens: 2048,
                timeoutMs: 6000,
              }).then((vRes) => {
                if (closing) return;
                if (vRes.ok && vRes.offload && !vRes.fallback && !vRes.escalateFrontier && vRes.output) {
                  const parsedV = parseVerifyOutputResult(vRes.output);
                  if (parsedV) {
                    recordRealOffloadOutcome({
                      lead,
                      offloaded: true,
                      fallback: false,
                      isAssist: true,
                      teciUsage: vRes.usage,
                      taskClass: 'verify-draft',
                      latencyMs: vRes.latencyMs,
                    });
                    workerObj.checks.push({ name: `teci-verify:${parsedV.domain}`, pass: !parsedV.flagged });
                    workerObj.logs.push(`[teci-saver] Post-turn C99/V3.4 verify (${parsedV.domain}, action=${parsedV.action}) in ${Math.round(vRes.latencyMs || 0)}ms (${vRes.usage?.total_tokens || 0} tok) ✓`);
                    saveState();
                    broadcast('state');
                  }
                }
              }).catch(() => {});
            }
          }
        } else {
          const confirmed = confirmOffloadResult(routing, null);
          recordObservedMetrics(lead, confirmed);
        }
      }

      const replyText = scrubSecrets(text || fallbackNote || '');
      const loginDirective = ok && state.execMode === 'live-cli' ? takeVaultPrompt(replyText) : null;
      // A form's login request belongs to its sign-in workflow so a protected
      // save continues this exact form after destination account verification.
      const vaultRequest = turn.opts.formCompletionWorkflow ? null : loginDirective;
      const vaultCardRequest = !vaultRequest && ok && state.execMode === 'live-cli' ? takeVaultCard(replyText) : null;
      const signInBlocker = ok && !parked && !stoppedOnLimit && !refused && !vaultRequest && !vaultCardRequest &&
        state.execMode === 'live-cli' && lead.messages.some(m => m.id === userId && m.role === 'user') &&
        ((turn.opts.formCompletionWorkflow && formSignInBlocker(replyText)) || takeVaultPrompt(replyText.trimEnd().replace(/(^|\n)\[TEHarness sign-in: ([a-z0-9.-]+)\][ \t]*$/i, '$1[TEVault login: $2]')));
      const reachRail = ok && !parked && !stoppedOnLimit && !refused && !signInBlocker && !vaultRequest && !vaultCardRequest
        && !browserFlow && !turn.opts.browserSignIn && state.execMode === 'live-cli'
        ? planReachRail({ lead, turn, assistantMsg, workerObj, replyText, promptText, mode,
          here: workerObj.computerId || lead.computerId || LOCAL_COMPUTER_ID })
        : null;
      workerObj.status = parked ? 'waiting-for-reset' : (stoppedOnLimit ? 'stopped' : (ok ? 'done' : 'failed'));
      workerObj.elapsedSec = elapsedSec;
      workerObj.placement = offloaded ? 'teci' : 'frontier';
      if (limitInfo) workerObj.limitInfo = limitInfo;
      if (failover) workerObj.failover = failover;
      if (signInBlocker) {
        workerObj.status = 'waiting-for-sign-in';
        workerObj.checks.push({ name: 'website-sign-in-required', pass: false });
        workerObj.logs.push('[website] Waiting for sign-in at ' + signInBlocker.site);
      } else if (parked && !stoppedOnLimit) {
        workerObj.checks.push({ name: 'subscription-needs-sign-in', pass: false });
        workerObj.logs.push('[subscription] Parked after a sign-in failure.');
      } else if (stoppedOnLimit) {
        workerObj.checks.push({ name: 'subscription-limit-reached', pass: false });
        workerObj.logs.push(parked
          ? '[limit] Parked until a subscription is eligible.'
          : `[limit] Stopped: subscription limit reached (resets ${limitInfo?.resetsAtText || limitInfo?.resetsAt || 'later'})`);
      } else {
        workerObj.checks.push(refused ? 'safety-refusal-halted' : (ok ? 'verified ✓' : { name: 'live-cli-failed', pass: false }));
        if (refused) {
          workerObj.logs.push('[safety] Provider safety refusal detected — retries halted immediately.');
        } else if (!ok) {
          if (fallbackNote) workerObj.logs.push(`[live-cli] ${scrubSecrets(fallbackNote)}`);
          workerObj.logs.push(`[receipt] fc_${workerId} ${offloaded ? 'hosted TECI API' : 'live-cli'} failed in ${elapsedSec}s ✗`);
        } else if (fallbackNote) {
          workerObj.logs.push(`[live-cli] ${scrubSecrets(fallbackNote)}`);
        } else {
          workerObj.logs.push(
            offloaded
              ? `[receipt] fc_${workerId} hosted TECI API completed in ${elapsedSec}s (${teciTokens} tok) ✓`
              : `[receipt] fc_${workerId} live-cli completed in ${elapsedSec}s ✓`
          );
        }
      }

      assistantMsg.streaming = false;
      assistantMsg.elapsedSec = elapsedSec;
      if (!parked) assistantMsg.completedAt = nowIso();
      else delete assistantMsg.completedAt;
      assistantMsg.statusLine = '';
      assistantMsg.turnFailed = !ok;
      if (!ok && errorCode) assistantMsg.errorCode = errorCode;
      const toolOk = Boolean(ok && !refused && !stoppedOnLimit);
      for (const seg of turnMessages) {
        if (seg && seg !== assistantMsg) finalizeAssistantToolEvents(seg, toolOk);
      }
      finalizeAssistantToolEvents(assistantMsg, toolOk);
      if (failover) assistantMsg.failover = failover;
      if (routeBadge) assistantMsg.routeBadge = routeBadge;
      if (reason === 'time_limit') assistantMsg.turnStatus = 'stopped: turn time limit';
      if (providerWaitTimeout) {
        assistantMsg.turnStatus = 'stopped: provider did not answer';
        assistantMsg.providerWaitTimeout = providerWaitTimeout;
      }
      if (parked && !stoppedOnLimit) {
        assistantMsg.turnStatus = 'waiting-for-reset';
        assistantMsg.routeBadge = 'Waiting · Subscription Sign-in';
      }
      if (stoppedOnLimit) {
        assistantMsg.turnStatus = parked ? 'waiting-for-reset' : 'stopped: subscription limit reached';
        if (!parked) assistantMsg.stoppedAt = nowIso();
        assistantMsg.limitInfo = limitInfo;
        assistantMsg.routeBadge = parked ? 'Waiting · Subscription Limit' : 'Stopped · Subscription Limit';
      }
      assistantMsg.steps[1] = {
        label: 't(x) Activation Gate',
        status: 'done',
        detail: routing.failClosed ? 'fail-closed → frontier' : (offloaded ? 'TECI API ($0 Preview)' : `${routing.routeLabel}`),
      };
      // A step that did not complete says so: a stopped or failed turn never reads as all done.
      const endStepStatus = parked || stoppedOnLimit || refused ? 'stopped' : (ok ? 'done' : 'failed');
      assistantMsg.steps[2] = {
        label: execStepLabel,
        status: endStepStatus,
        detail: stoppedOnLimit
          ? 'stopped: subscription limit reached'
          : (stepDetail || `${elapsedSec}s · live (${driverSpec?.protocol || 'stdio'})`),
      };
      assistantMsg.steps[3] = {
        label: 'Emit f(x) Receipt',
        status: endStepStatus,
        detail: stoppedOnLimit
          ? 'stopped: subscription limit reached'
          : (refused ? 'safety-refusal-halted' : (ok ? `fc_${workerId} · verified ✓` : `fc_${workerId} · failed`)),
      };
      assistantMsg.text = withApprovalNotices(vaultRequest?.text ?? vaultCardRequest?.text ?? (reachRail ? reachRail.text : replyText), assistantMsg);
      if (vaultRequest) {
        assistantMsg.vaultLoginSite = vaultRequest.site;
        assistantMsg.vaultLoginWorkspaceId = executionLead.workspaceId || null;
      } else if (vaultCardRequest) {
        assistantMsg.vaultCard = vaultCardRequest.card;
        assistantMsg.vaultCardWorkspaceId = executionLead.workspaceId || null;
      }
      // /sign-in [USER PROMPT]: the lead decided the website; the hub itself opens
      // the Computer card, fills the saved TEVault login and resumes the request.
      // A resumed turn falls back to the manual card so a repeated blocker cannot loop.
      const autoSignInCard = Boolean(signInBlocker && turn.opts.signInWorkflowPrompt && !turn.opts.browserSignIn && !turn.opts.localWebsiteTask &&
        hubCardSignIn(lead));
      if (turn.opts.formCompletionWorkflow && !signInBlocker && ok) {
        const finalLine = String(assistantMsg.text || '').trimEnd().split('\n').at(-1) || '';
        if (/^\[TEHarness computer: [a-f0-9]{32}\][ \t]*$/.test(finalLine)) {
          assistantMsg.formCompletionReady = true;
        }
      }
      if (signInBlocker) {
        assistantMsg.signInBlocker = { site: signInBlocker.site, ...(signInBlocker.url ? { url: signInBlocker.url } : {}), userId, workspaceId: executionLead.workspaceId || null };
        assistantMsg.turnStatus = 'waiting-for-sign-in';
        // Keep a Computer card the model prepared: the card must stay the final line to render.
        const cardId = [...replyText.trimEnd().matchAll(/^\[TEHarness computer: ([a-f0-9]{32})\][ \t]*$/gm)].at(-1)?.[1];
        assistantMsg.text = autoSignInCard
          ? withApprovalNotices('Sign-in required at ' + signInBlocker.site + (turn.opts.formCompletionWorkflow
            ? '. Opening the sign-in session.' : '. Signing in with your saved login.'), assistantMsg) +
            (cardId ? '\n[TEHarness computer: ' + cardId + ']' : '')
          : withApprovalNotices('Sign-in required at ' + signInBlocker.site + (cardId ? '. Open the Computer card below.' : '.'), assistantMsg) +
          (cardId ? '\n[TEHarness computer: ' + cardId + ']' : '');
        // Owner 2026-12-05: the waiting-for-sign-in state opens the card for its blocker
        // site. The card is on the message now; refineBlockerCard adds the TEVault accounts.
        if (!autoSignInCard) {
          assistantMsg.signInCard = { command: '/sign-in', workspaceId: executionLead.workspaceId || null, kind: 'site',
            host: remoteSignInLead(lead) ? 'hub' : 'lead', ...(remoteSignInLead(lead) ? { note: hubCardNote(lead) } : {}),
            candidates: [{ site: signInBlocker.site, source: 'blocker' }] };
        }
        assistantMsg.steps[3] = { label: 'Emit f(x) Receipt', status: 'pending', detail: 'Waiting for website sign-in' };
      }
      // A completed turn with no text is normal (tool work, nothing to add); say so as done, never like an error.
      if (!assistantMsg.text && ok) assistantMsg.statusLine = doneNote(assistantMsg.toolEvents);
      const baseReceipt = buildContractReceipt({
        id: `fc_${workerId}`,
        title: promptText.slice(0, 58),
        placement: placementLabel || (offloaded ? 'Hosted TECI API ($0 Preview)' : `Live · ${assistantMsg.providerLabel}`),
        checks: workerObj.checks,
        offloaded,
        savedTokensK,
        elapsedSec,
        failClosed: routing.failClosed || refused,
        markers: routing.preflight.highStakes.markers,
        mode,
        taskClass: taskClass || routing.taskClass,
        apiStatus: apiClient.getApiStatus(),
        openPoints: routing.preflight.openPoints.length,
      });
      assistantMsg.answerSource = ok && !fallbackNote && !refused && !parked && !stoppedOnLimit && !signInBlocker
        ? (offloaded || executionLead.provider === 'teci' ? 'teci' : 'provider') : 'none';
      assistantMsg.contract = stoppedOnLimit ? stampLimitStoppedReceipt(baseReceipt, limitInfo)
        : (parked ? { ...baseReceipt, status: 'waiting-for-reset' } : baseReceipt);
      let waitingForSignIn = Boolean(signInBlocker);
      if (signInBlocker) assistantMsg.contract.status = 'waiting-for-sign-in';
      if (browserFlow && !parked && !stoppedOnLimit) {
        const verified = assistantMsg.browserSignIn?.state === 'signed_in';
        assistantMsg.contract.status = verified ? 'verified' : 'waiting-for-sign-in';
        assistantMsg.contract.checks = [{ name: 'browser-account-verified', pass: verified }];
        if (!verified) {
          waitingForSignIn = true;
          workerObj.status = 'waiting-for-sign-in';
          assistantMsg.turnStatus = 'waiting-for-sign-in';
          assistantMsg.turnFailed = false;
          assistantMsg.steps[3] = { label: 'Emit f(x) Receipt', status: 'pending', detail: 'Waiting for browser verification' };
        }
      }

      lead.status = waitingForSignIn ? 'waiting-for-sign-in' : 'ready';
      if (state.activeLeadId !== lead.id) {
        lead.unread = (lead.unread || 0) + 1;
      }

      const preview = promptText.length > 80 ? `${promptText.slice(0, 77)}…` : promptText;
      if (reason !== 'time_limit') addBoardActivity({
        id: `b_${crypto.randomBytes(3).toString('hex')}`,
        at: nowIso(),
        author: lead.id,
        provider: assistantMsg.provider,
        tag: providerWaitTimeout ? 'WAIT-TIMEOUT' : ((parked || stoppedOnLimit) ? 'LIMIT' : (refused ? 'SAFETY' : (offloaded ? 'TECI-API' : 'LIVE-CLI'))),
        text: providerWaitTimeout ? fallbackNote : parked ? `${lead.name}: waiting for a subscription` : stoppedOnLimit
          ? `${lead.name}: stopped — subscription limit reached (resets ${limitInfo?.resetsAtText || limitInfo?.resetsAt || 'later'})`
          : (offloaded
              ? `${lead.name}: ${preview} (hosted TECI API, ${teciTokens} tok, ${elapsedSec}s)`
              : `${lead.name}: ${preview} (${driverSpec?.protocol || 'live-cli'}, ${elapsedSec}s)`),
      });
      store.appendEvent({
        type: 'lead_turn_finished',
        leadId: lead.id,
        turnId: assistantMsg.id,
        provider: assistantMsg.provider,
        status: (parked || signInBlocker) ? 'waiting' : stoppedOnLimit ? 'stopped' : (ok && !fallbackNote ? 'finished' : 'failed'),
        elapsedSec,
        reason: signInBlocker ? 'website_sign_in' : stoppedOnLimit ? 'subscription_limit' : (reason || (refused ? 'safety_refusal' : (fallbackNote ? 'execution_failed' : null))),
        resetsAt: limitInfo?.resetsAt,
        resetsAtText: limitInfo?.resetsAtText,
      });

      trimBoard();

      if (parked) {
        const { prompt, session, ...receipt } = turn;
        lead.queue = [{ ...receipt, text: prompt, wait: parked }, ...lead.queue];
      }
      const goalLoopFollowup = settleLeadGoalAndLoop(lead, turn, assistantMsg, {
        ok, parked, refused, reason, providerGoalStatus,
      });
      finishLeadTurn(lead, { durable: true });
      goalLoopFollowup.afterFinish();
      reachRail?.afterFinish();
      if (autoSignInCard) openBlockerSignInCard(lead, assistantMsg, turn.opts.formCompletionSourceId || userId, { formCompletion: Boolean(turn.opts.formCompletionWorkflow) });
      else if (signInBlocker) void refineBlockerCard(lead, assistantMsg).catch(() => {});
    };

    if ((turn.opts.browserSignIn || turn.opts.localWebsiteTask) &&
        (!browserProviders.has(lead.provider) || (lead.computerId || 'local') !== 'local' ||
          (turn.opts.browserSignIn && lead.signInWorkflow?.id !== turn.opts.browserSignIn))) {
      finalizeLive({ ok: false, text: 'Use the original local Work lead for this browser request.' });
      return;
    }
    if (!perm.allowed) {
      finalizeLive({
        ok: false,
        fallbackNote: perm.reason,
        text: `Permission guard blocked execution: **${perm.reason}**`,
      });
      return;
    }

    if (lead.provider === 'custom') {
      const cp = teloginsStore.getCustomProviderWithSecret(lead.customProviderId);
      if (!cp) {
        finalizeLive({
          ok: false,
          fallbackNote: `Custom provider "${lead.customProviderId || 'unknown'}" not found in Local TELogins.`,
          text: `**Custom agent unavailable:** Provider \`${lead.customProviderId || 'unknown'}\` was removed or not configured in Local TELogins (\`Alt+A\`).`,
        });
        return;
      }
      if (!cp.enabled) {
        finalizeLive({
          ok: false,
          fallbackNote: `Custom provider "${cp.label}" is currently disabled.`,
          text: `**Custom agent disabled:** Enable **${cp.label}** in Local TELogins (\`Alt+A\`) to execute live turns.`,
        });
        return;
      }

      const cwd = expandLocalPath(lead.workspace) || ROOT_DIR;
      const modelId = (typeof lead.model === 'string' && lead.model.trim()) ? lead.model.trim() : cp.model;
      const abortCtrl = new AbortController();
      let spawnedChild = null;
      let execution;
      const driverHandle = {
        getPid() {
          return spawnedChild && Number.isSafeInteger(spawnedChild.pid) && spawnedChild.exitCode === null && !spawnedChild.killed
            ? spawnedChild.pid
            : null;
        },
        async close({ waitForExit = false } = {}) {
          abortCtrl.abort();
          if (waitForExit) await execution;
          return { ok: true };
        },
      };
      activeDrivers.add(driverHandle);

      const runRecord = {
        leadId: lead.id,
        driver: driverHandle,
        timers: new Set(),
        releaseCli,
        workerObj,
        assistantMsg,
        cancelled: false,
        startedAt,
        lastActivityAt: startedAt,
        cancel: (reason) => {
          store.appendEvent({ type: 'lead_stall_stopped', leadId: lead.id, turnId: assistantMsg.id, provider: lead.provider });
          return interruptLead(lead, reason, { cause: 'stall' });
        },
      };
      registerLeadRun(lead.id, runRecord);

      if (cp.kind === 'custom-cli') attachLeadHeartbeat(runRecord);

      let streamedText = '';
      let completed = false;
      let lastEmitAt = 0;

      const finishCustom = (payload) => {
        if (completed || runRecord.cancelled || closing) return;
        completed = true;
        clearLeadRun(lead.id, runRecord);
        scheduleLeadQueue(lead);
        scheduleAllLeadQueues();
        activeDrivers.delete(driverHandle);
        runRecord.settling = true;
        runRecord.workerRunToken = null;
        finalizeLive(payload);
      };

      const onDelta = (chunk) => {
        if (completed || runRecord.cancelled) return;
        runRecord.lastActivityAt = Date.now();
        streamedText += chunk;
        assistantMsg.text = streamedText;
        checkpointProgress();
        const now = Date.now();
        if (now - lastEmitAt > 120) {
          lastEmitAt = now;
          broadcast('state');
        }
      };

      assistantMsg.steps[1].status = 'done';
      assistantMsg.steps[2].status = 'running';
      workerObj.logs.push(
        cp.kind === 'custom-cli'
          ? `[live-cli] Launching custom CLI "${cp.command}" (shell=false, scrubbed env)…`
          : `[live-api] Calling ${cp.protocol} API "${cp.label}" (${modelId})…`
      );
      saveState();
      broadcast('state');

      execution = (async () => {
        try {
          await saveBeforeDispatch();
          checkPlacement();
          if (completed || runRecord.cancelled || closing) return;
          if (cp.kind === 'custom-cli') {
            const delegation = leadWorkerCapability(lead, runRecord, mode, (lead.computerId || LOCAL_COMPUTER_ID) === LOCAL_COMPUTER_ID, cwd);
            const res = await executeCustomCliTurn({
              command: cp.command,
              argsTemplate: cp.argsTemplate,
              prompt: effectivePrompt + delegation.promptSuffix,
              delegationEnv: delegation.env,
              extraStripEnv: delegation.extraStripEnv,
              model: modelId,
              cwd,
              envVarName: cp.envVarName,
              apiKey: cp.apiKey,
              signal: abortCtrl.signal,
              timeoutMs: timerSafeMs(turnMs),
              onSpawn: (child) => {
                spawnedChild = child;
                trackCli(turn.id)(child);
              },
              onDelta,
              onActivity: () => { runRecord.lastActivityAt = Date.now(); },
              spawnImpl: options.spawnImpl,
            });
            let customCliUsage = null;
            if (res.ok && res.text) {
              // Estimate CLI tokens when custom CLI emits plain stdout without JSON usage frames.
              const estIn = Math.max(1, Math.ceil(effectivePrompt.length / 4));
              const estOut = Math.max(1, Math.ceil(res.text.length / 4));
              customCliUsage = { inputTokens: estIn, outputTokens: estOut, totalTokens: estIn + estOut };
              recordTokenUsage({ lead, isCli: true, inputTokens: estIn, outputTokens: estOut });
            }
            if (res.timedOut && !runRecord.cancelled) noteTimeLimit();
            const cleanCliErr = res.ok ? null : formatPlainCliError(res.error || 'Custom CLI exited with a non-zero status', cp.label, cp.command);
            finishCustom({
              ok: res.ok,
              alreadyAccounted: !res.ok,
              errorCode: res.ok ? null : 'cli_nonzero_exit',
              text: res.timedOut ? assistantMsg.text : res.ok ? (res.text || streamedText) : (streamedText || `**Custom CLI (${cp.label}) failed:** ${cleanCliErr}`),
              cliUsage: customCliUsage,
              fallbackNote: cleanCliErr,
              reason: res.timedOut ? 'time_limit' : null,
            });
          } else {
            const res = await executeApiKeyTurn({
              protocol: cp.protocol,
              baseUrl: cp.baseUrl,
              apiKey: cp.apiKey,
              model: modelId,
              prompt: effectivePrompt,
              signal: abortCtrl.signal,
              timeoutMs: timerSafeMs(turnMs),
              onDelta,
            });
            recordTokenUsage({
              lead,
              isCli: false,
              inputTokens: res.usage?.inputTokens || 0,
              outputTokens: res.usage?.outputTokens || 0,
            });
            addReplyUsage(assistantMsg, res.usage);
            if (runRecord.cancelled) {
              saveState();
              if (!closing) broadcast('state');
              return;
            }
            if (res.timedOut) noteTimeLimit();
            const cleanApiErr = res.ok ? null : formatPlainCliError(res.error || 'Custom API request failed', cp.label);
            finishCustom({
              ok: res.ok,
              alreadyAccounted: !res.ok,
              refused: Boolean(res.refused),
              errorCode: res.ok ? null : 'custom_api_failed',
              text: res.timedOut ? assistantMsg.text : res.ok ? (res.text || streamedText) : (streamedText || `**Custom API (${cp.label}) failed:** ${cleanApiErr}`),
              cliUsage: res.usage || null,
              fallbackNote: cleanApiErr,
              reason: res.timedOut ? 'time_limit' : null,
            });
          }
        } catch (err) {
          const cleanErr = formatPlainCliError(err, cp.label, cp.command || '');
          finishCustom({
            ok: false,
            alreadyAccounted: true,
            errorCode: 'cli_launch_failed',
            text: streamedText || `**Custom agent (${cp.label}) failed:** ${cleanErr}`,
            fallbackNote: cleanErr,
          });
        }
      })();
      return;
    }

    if (lead.provider === 'teci' && !allowTeciChat) {
      const detail = turn.opts.formCompletionWorkflow
        ? 'Form completion requests never go to the hosted TECI API. Send /form-completion to a Claude, Codex, Grok or Antigravity Work lead.'
        : turn.opts.signInWorkflowPrompt
        ? 'Sign-in requests never go to the hosted TECI API. Send /sign-in to a Claude, Codex, Grok or Antigravity Work lead.'
        : mode === 'READ'
        ? 'The previous reply used TECI. Select another provider for this turn.'
        : 'TECI chat replies are available in Ask mode. Select a Work provider to continue.';
      finalizeLive({ ok: false, fallbackNote: detail, text: detail });
      return;
    }
    const policyMode = state.offloadPolicy?.mode || 'auto';
    const hostedTeciAllowed = isTeciApiActive(state);

    // Real hosted TECI API path for provider === 'teci' leads (uses the exact public endpoint).
    if (lead.provider === 'teci' && hostedTeciAllowed) {
      const apiBase = normalizeTeciBaseUrl(teloginsStore.getApiUrl());
      const teciRun = {
        leadId: lead.id,
        driver: null,
        timers: new Set(),
        workerObj,
        assistantMsg,
        cancelled: false,
        startedAt,
        lastActivityAt: startedAt,
        cancel: (reason) => interruptLead(lead, reason || 'Stopped hosted TECI request'),
      };
      teciRun.releaseCli = releaseCli;
      registerLeadRun(lead.id, teciRun);
      workerObj.logs.push(`[teci-api] Calling hosted endpoint ${apiBase}/complete…`);
      assistantMsg.statusLine = 'Calling hosted TECI API ($0 research preview)…';
      saveState();
      broadcast('state');

      (async () => {
        try {
          turn.externalApi = true;
          await saveBeforeDispatch();
          if (teciRun.cancelled || closing) return;
          const teciEffort = ['low', 'medium', 'high'].includes(effort)
            ? effort
            : (resolvedModel?.defaultEffort || 'medium');
          const res = await apiClient.complete({
            messages: [{ role: 'user', content: effectivePrompt }],
            maxTokens: 4096,
            effort: teciEffort,
            mode,
            timeoutMs: Math.min(90000, turnMs),
          });
          if (teciRun.cancelled) return;
          clearLeadRun(lead.id, teciRun);
          if (res.ok && !res.fallback) {
            finalizeLive({
              ok: true,
              offloaded: true,
              teciUsage: res.usage,
              text: res.output || '(Empty response from TECI API)',
              routeBadge: `TECI API ($0 Free Preview${res.model ? ` · ${res.model}` : ''})`,
              placementLabel: `Hosted TECI API (${apiBase})`,
              stepDetail: `${((res.latencyMs || 0) / 1000).toFixed(2)}s · hosted TECI (${res.usage?.total_tokens || 0} tok)`,
              taskClass: routing.taskClass,
              latencyMs: res.latencyMs,
            });
            return;
          }
          // Honest fallback / escalation: record fallbackCalls++ and $0.00 saved.
          recordRealOffloadOutcome({
            lead,
            offloaded: false,
            fallback: true,
            taskClass: res.escalateFrontier ? 'high-stakes' : routing.taskClass,
            latencyMs: res.latencyMs,
          });
          const isKeyAuthErr = res.reason === 'api_key_required'
            || res.reason === 'invalid_api_key'
            || res.httpStatus === 401
            || res.httpStatus === 403;
          const signupUrl = res.signupUrl || 'https://toolsenabled.ai/account/#teci-api';
          const keyHint = `Create a free ToolsEnabled account and generate your TECI API key at ${signupUrl}, then add it in TELogins (Alt+A → k).`;
          const keyDetail = res.errorMessage && res.errorMessage.includes('toolsenabled.ai')
            ? res.errorMessage
            : (res.errorMessage ? `${res.errorMessage} ${keyHint}` : keyHint);
          finalizeLive({
            ok: false,
            alreadyAccounted: true,
            fallbackNote: res.errorMessage || `Hosted TECI API unavailable (${res.reason || res.httpStatus || 'fallback'})`,
            text: res.escalateFrontier
              ? `**TECI API Fail-Closed Guard:** ${res.errorMessage || 'High-stakes request refused by preview guard; switch this lead to a local frontier CLI.'}`
              : isKeyAuthErr
                ? `**TECI API Key Required:** ${keyDetail} Zero savings counted.`
                : `**Hosted TECI API unavailable (${res.reason || res.httpStatus || 'fallback'}):** ${res.errorMessage || 'Backend temporarily busy or offline. Zero savings counted; retry shortly or use a local frontier CLI.'}`,
            routeBadge: res.escalateFrontier
              ? 'Fail-Closed · Escalate Frontier'
              : (isKeyAuthErr ? 'Hosted TECI API · Key Required' : 'TECI API · Fallback'),
            placementLabel: `Hosted TECI API (${res.reason || 'fallback'})`,
            stepDetail: isKeyAuthErr
              ? 'key required · $0.00'
              : `fallback (${res.reason || res.httpStatus || 'unavailable'}) · $0.00`,
          });
        } catch (err) {
          if (teciRun.cancelled) return;
          clearLeadRun(lead.id, teciRun);
          recordRealOffloadOutcome({ lead, offloaded: false, fallback: true, taskClass: routing.taskClass });
          finalizeLive({
            ok: false,
            alreadyAccounted: true,
            fallbackNote: scrubSecrets(err?.message || 'Hosted TECI API call failed'),
            text: `**Hosted TECI API error:** ${scrubSecrets(err?.message || 'Request failed')}. Zero savings counted.`,
          });
        }
      })();
      return;
    }

    // TECI is served only through the hosted TECI API (the same endpoint customers use). With that API turned off,
    // say so plainly; never fall back to a TECI engine on this computer's GPU port.
    if (lead.provider === 'teci') {
      const keyMissing = isTeciApiKeyMissing();
      const detail = keyMissing
        ? `Hosted TECI API requires a free ToolsEnabled account API key (currently 0n). Generate your free key at ${TECI_API_SIGNUP_URL} and paste it in TELogins (Alt+A → k).`
        : 'TECI runs only through the hosted TECI API, which is turned off in Settings. Turn the TECI API on or select another provider.';
      finalizeLive({
        ok: false,
        fallbackNote: detail,
        text: detail,
        routeBadge: keyMissing ? 'Hosted TECI API · Key Required' : 'Hosted TECI API · Off',
      });
      return;
    }

    const continueLocalOrRemoteCliTurn = () => {
    const computerId = spillTarget?.computerId || lead.computerId || LOCAL_COMPUTER_ID;
    const isRemote = computerId !== LOCAL_COMPUTER_ID;
    const remoteComputer = isRemote ? computersStore.get(computerId) : null;
    const computerName = isRemote ? displayComputerName(computerId) : LOCAL_COMPUTER_NAME;

    if (isRemote && !remoteComputer) {
      // First-class direct lead execution on a ToolsEnabled Connect workstation.
      if (lead.provider === 'ollama' || lead.provider === 'teci') {
        finalizeLive({
          ok: false,
          fallbackNote: 'BYO Local / Ollama runs only on This computer.',
          text: `**BYO Local / Ollama** runs only on the hub computer, and this lead is placed on ${computerName}, so TEHarness did not start this turn there.`,
        });
        return;
      }
      const connectRun = {
        leadId: lead.id,
        driver: null,
        timers: new Set(),
        openTools: new Set(),
        awaitingFirstOutput: true,
        providerWait: null,
        workerObj,
        assistantMsg,
        cancelled: false,
        startedAt,
        lastActivityAt: startedAt,
        // Last time the Connect computer answered that this turn's contract is still running.
        remoteAliveAt: 0,
        releaseCli,
        cancel: async (reason) => {
          if (connectRun.cancelled || closing) return { interrupted: false };
          store.appendEvent({ type: 'lead_stall_stopped', leadId: lead.id, turnId: assistantMsg.id, provider: lead.provider });
          return interruptLead(lead, reason, { cause: 'stall' });
        },
      };
      // The provider CLI runs on the Connect computer, so this hub cannot sample its process the way
      // attachLeadHeartbeat samples a local CLI. The remote runtime keeps the contract in progress only
      // while its worker for it is running and ends the contract when that worker exits, so a recent
      // answer saying "still running" is this run's heartbeat. Contract revisions do not change while a
      // CLI works, so revision changes alone made every turn longer than the stall threshold look silent.
      connectRun.refreshHeartbeat = async () => {
        if (connectRun.cancelled) return false;
        if (connectRun.remoteAliveAt && Date.now() - connectRun.remoteAliveAt <= CONNECT_REMOTE_ALIVE_WINDOW_MS) {
          connectRun.lastActivityAt = Math.max(Number(connectRun.lastActivityAt) || 0, connectRun.remoteAliveAt);
        }
        return true;
      };
      // Record connectRecoveryOf before any async lookup so a second hub restart still finds the original contract.
      const recoveredConnectWorker = savedConnectWorkerForMessage(lead, assistantMsg.resumedFromMessageId, { requireRestart: true, exclude: workerObj });
      if (recoveredConnectWorker) workerObj.connectRecoveryOf = recoveredConnectWorker.id;
      registerLeadRun(lead.id, connectRun);
      (async () => {
        const connectComp = await resolveConnectWorkerComputer(computerId);
        if (connectRun.cancelled || closing) return;
        if (!connectComp) {
          clearLeadRun(lead.id, connectRun);
          finalizeLive({
            ok: false,
            fallbackNote: `Computer "${computerId}" is no longer saved or connected.`,
            text: `**Remote Computer Missing:** computer \`${computerId}\` was not found, so TEHarness did not start this turn. Reconnect it under **Computers**.`,
          });
          return;
        }
        const remoteName = connectComp.label || connectComp.name || computerName;
        if (connectComp.status === 'offline' || connectComp.status === 'paused') {
          clearLeadRun(lead.id, connectRun);
          finalizeLive({
            ok: false,
            fallbackNote: `${remoteName} is currently ${connectComp.status}.`,
            text: `**${remoteName} is ${connectComp.status}:** reconnect it under **Settings → Connected Computers** and try again.`,
          });
          return;
        }
        if (!isConnectWorkComputerEligible(connectComp)) {
          clearLeadRun(lead.id, connectRun);
          finalizeLive({
            ok: false,
            fallbackNote: `${remoteName} is set to Viewer only.`,
            text: `**${remoteName}** is currently set to **Viewer only**. Enable Work mode under **Settings → Connected Computers** to run leads there.`,
          });
          return;
        }
        const directTransport = getDirectConnectWorkTransport();
        const directPairId = connectComp.connectedPairId || (String(computerId || '').startsWith('pair-') ? computerId : null);
        const useDirectTransport = Boolean(directTransport && directPairId);
        if (!useDirectTransport && !fleetHubBridge.enabled) {
          clearLeadRun(lead.id, connectRun);
          finalizeLive({
            ok: false,
            fallbackNote: `Connect transport is unavailable for ${remoteName}.`,
            text: `**${remoteName} (ToolsEnabled Connect):** the ToolsEnabled Connect transport is unavailable on this hub.`,
          });
          return;
        }
        const supportedConnectProviders = await connectComputerProviders(connectComp, lead.provider);
        if (connectRun.cancelled || closing) return;
        // A seat the computer reports as held (for example at its usage limit until a reset) is the same
        // situation as a submit refused with PROVIDER_QUOTA_EXHAUSTED: fail over to a provider the
        // computer still offers, as that path does, instead of refusing the work.
        const leadProviderHold = supportedConnectProviders.has(lead.provider) ? null : connectProviderHold(connectComp, lead.provider);
        const providerSwapNote = !supportedConnectProviders.has(lead.provider) && !leadProviderHold && supportedConnectProviders.size
          ? `_${prov.name} is not offered on ${remoteName} over Connect, so this turn ran there on another provider._` : '';
        if (!supportedConnectProviders.size) {
          clearLeadRun(lead.id, connectRun);
          const holdNote = leadProviderHold
            ? ` ${prov.name} on ${remoteName} is held until ${leadProviderHold.resetsAt || leadProviderHold.until}${leadProviderHold.detail ? ` (${leadProviderHold.detail})` : ''}.`
            : '';
          finalizeLive({
            ok: false,
            alreadyAccounted: true,
            errorCode: 'cli_not_found',
            fallbackNote: `"${lead.provider}" is not available over Connect on ${remoteName}.`,
            text: `**${prov.name} on ${remoteName}:**${holdNote} ${remoteName} offers no agent CLI over Connect right now (none), so TEHarness did not start this turn there.`,
          });
          return;
        }
        const folder = String(spillTarget?.folder || lead.workspace || '').trim() || String(connectComp.folder || '').trim();
        if (!folder) {
          clearLeadRun(lead.id, connectRun);
          finalizeLive({
            ok: false,
            fallbackNote: `No workspace folder configured on ${remoteName}.`,
            text: `**${remoteName}:** no workspace folder is configured for this computer.`,
          });
          return;
        }
        const currentMsg = lead.messages.find((row) => row.id === (resume?.wait.userId || userId));
        const priorMsgs = currentMsg ? lead.messages.slice(0, lead.messages.indexOf(currentMsg)) : [];
        const priorContext = priorMsgs.length > 0
          ? buildHandoffContext({ ...lead, messages: priorMsgs }, remoteName, CONNECT_HANDOFF_OPTS)
          : '';
        // A /form-completion (or other sign-in workflow) turn sends its workflow prompt, and a
        // hub follow-up (such as reach-rail) sends its promptOverride, not only the system label.
        const connectRequest = (turn.opts?.signInWorkflowPrompt || turn.opts?.formCompletionWorkflow) && effectivePrompt
          ? effectivePrompt
          : (typeof turn.opts.promptOverride === 'string' && turn.opts.promptOverride.trim() ? turn.opts.promptOverride : promptText);
        const turnObjective = priorContext
          ? `${priorContext}\n\nLatest user request:\n${connectRequest}`
          : connectRequest;
        const contractEffort = ['low', 'medium', 'high', 'xhigh'].includes(String(effort || '').toLowerCase())
          ? String(effort).toLowerCase()
          : 'high';
        const launch = connectLaunchModel(lead.provider, resolvedModel.id, contractEffort);
        let contractId = null;
        const cancelActiveConnectTurnById = async (id, reason) => {
          if (!id) return;
          if (useDirectTransport) {
            await directTransport.call(directPairId, 'cancel', { contractId: id, reason }, { timeoutMs: 20_000 }).catch(() => null);
          } else {
            await fleetHubBridge.cancelContract({ contractId: id, reason }).catch(() => null);
          }
        };
        const cancelActiveConnectTurn = (reason) => cancelActiveConnectTurnById(contractId, reason);
        connectRun.driver = {
          close: async () => {
            // The contract runs on the Connect computer, not in this hub. A hub restart must not
            // throw that work away: leave it running so the recovered turn reattaches to it.
            if (closing && contractId) {
              workerObj.connectDetachedAt = nowIso();
              workerObj.logs.push(`[connect] Hub shutting down; ${contractId} keeps running on ${remoteName} and is picked up after restart.`);
              return { ok: true, remoteStop: { result: 'detached' } };
            }
            await cancelActiveConnectTurn('Stopped by operator');
            return { ok: true, remoteStop: { result: 'clean' } };
          },
        };
        assistantMsg.steps[1].status = 'done';
        assistantMsg.steps[2].status = 'running';
        assistantMsg.routeBadge = `${remoteName} · ToolsEnabled Connect${spillTarget ? ' (CPU spillover)' : ''}`;
        assistantMsg.statusLine = `Running on ${remoteName}${spillTarget ? ' (spilled off busy CPU)' : ''} (${resolvedModel.short})…`;
        workerObj.placement = 'connect';
        workerObj.computerId = computerId;
        workerObj.computerName = remoteName;
        workerObj.folder = folder;
        workerObj.connectRoute = { kind: 'lead', direct: useDirectTransport, pairId: useDirectTransport ? directPairId : null };
        workerObj.logs.push(`[connect] Running direct lead turn on ${remoteName} (${connectComp.platform || 'remote'} · ${folder}) via ${lead.provider}:${launch.model || resolvedModel.id}${launch.effort ? ` (${launch.effort})` : ''}…`);
        saveState();
        broadcast('state');

        const unwrapContract = (data) => {
          if (!data || typeof data !== 'object') return {};
          if (data.contract && typeof data.contract === 'object' && typeof data.contract.contractId === 'string') return data.contract;
          return data;
        };

        connectRun.providerWait = {
          provider: lead.provider,
          phase: 'starting',
          startedAt: Date.now(),
          show(elapsedSec) {
            assistantMsg.statusLine = elapsedSec > 0
              ? `Waiting for ${remoteName} (${resolvedModel.short}) — no reply yet (${formatProviderWaitDuration(elapsedSec)})`
              : `Running on ${remoteName} (${resolvedModel.short})…`;
          },
          stop: async (elapsedSec, timeoutSec) => {
            if (connectRun.cancelled || closing) return null;
            connectRun.cancelled = true;
            await cancelActiveConnectTurn('Provider wait timeout');
            clearLeadRun(lead.id, connectRun);
            const text = `${remoteName} did not answer for ${formatProviderWaitDuration(elapsedSec)}; stopped.`;
            finalizeLive({
              ok: false,
              text,
              fallbackNote: text,
              reason: 'provider_wait_timeout',
              providerWaitTimeout: { provider: lead.provider, elapsedSec, timeoutSec },
            });
            return { ok: true };
          },
        };

        try {
          const defaultPriority = Array.isArray(state.providerPriority) && state.providerPriority.length
            ? state.providerPriority
            : ['antigravity', 'codex', 'grok', 'claude'];
          const fallbackPool = [...new Set([...defaultPriority, 'codex', 'claude', 'grok', 'antigravity'])]
            .filter((p) => p && p !== lead.provider && supportedConnectProviders.has(p));
          let connectProviderQueue = supportedConnectProviders.has(lead.provider) ? [lead.provider, ...fallbackPool] : [...fallbackPool];
          if (leadProviderHold) {
            workerObj.logs.push(`[connect] ${lead.provider} on ${remoteName} is held (${leadProviderHold.reason || 'unavailable'}) until ${leadProviderHold.resetsAt || leadProviderHold.until}; failing over to ${connectProviderQueue[0]}.`);
          }
          // Honour the owner's turn time limit exactly as local turns do; Unlimited means no deadline.
          const deadlineMs = Number.isFinite(turnMs) ? Date.now() + Math.max(60_000, turnMs) : Infinity;

          // A turn recovered after a hub restart reattaches to the contract it had already started on
          // this Connect computer when that contract is still running (or finished while the hub was
          // down), instead of starting the same work a second time in the same folder.
          let reattach = null;
          const priorWorker = recoveredConnectWorker;
          const priorContract = priorWorker ? priorWorker.contractId : null;
          if (priorContract && priorWorker.computerId !== computerId) {
            // The recovered turn runs elsewhere: the old contract must not keep working unobserved.
            void cancelOrphanedConnectTurn(lead, priorWorker, 'Recovered turn moved to another computer').catch(console.error);
            priorWorker.connectRecoveredBy = workerObj.id;
          } else if (priorContract) {
            priorWorker.connectRecoveredBy = workerObj.id;
            const saved = await inspectSavedConnectContract({
              useDirect: useDirectTransport,
              transport: directTransport,
              pairId: directPairId,
              contractId: priorContract,
              shouldStop: () => connectRun.cancelled,
            });
            if (connectRun.cancelled || closing || saved.stopped) return;
            const savedStatus = String(saved.contract?.status || '').toLowerCase();
            const stillRunning = saved.unreachable || (saved.contract && connectContractStillRunning(saved.contract));
            if (stillRunning || savedStatus === 'completed') {
              let restored = { ok: true, how: 'none' };
              if (stillRunning && useDirectTransport && priorWorker.mcpRunId) {
                restored = await restoreConnectRunKnowledge({
                  lead, worker: priorWorker, transport: directTransport, pairId: directPairId, remoteName,
                  maxLifetimeMs: connectMuxLifetimeMs(turnMs),
                });
                if (connectRun.cancelled || closing) return;
              }
              if (restored.ok || remoteKnowledgePolicy(options.remoteKnowledgePolicy) === 'notice') {
                reattach = {
                  contract: saved.contract || { contractId: priorContract, status: 'in_progress' },
                  provider: priorWorker.provider,
                  unreachable: Boolean(saved.unreachable),
                  mcpRunId: priorWorker.mcpRunId || null,
                  mcpMuxPid: restored.ok && restored.how === 'reattached' ? (restored.pid ?? null) : (priorWorker.mcpMuxPid ?? null),
                  knowledgeNote: !restored.ok
                    ? ` Knowledge could not be served again (${restored.reason}); the turn continues without it.`
                    : (restored.how === 'reattached' ? ' Knowledge is served again for the same run.' : ''),
                };
                connectProviderQueue = [priorWorker.provider, ...connectProviderQueue.filter((p) => p !== priorWorker.provider)];
                priorWorker.reattachedBy = workerObj.id;
              } else {
                // Strict Knowledge: never let the old run continue without it. Stop it and start fresh.
                priorWorker.reattachedBy = workerObj.id;
                await cancelActiveConnectTurnById(priorContract, 'Knowledge could not be served again after the hub restart');
                priorWorker.connectOrphanStoppedAt = nowIso();
                workerObj.logs.push(`[connect] Knowledge could not be served again for ${priorContract} on ${remoteName} (${restored.reason}); stopped it and starting the recovered turn again.`);
              }
            } else {
              priorWorker.connectOrphanStoppedAt = nowIso();
              stopConnectRunKnowledge(priorWorker);
              if (saved.missing || savedStatus === 'paused') {
                await cancelActiveConnectTurnById(priorContract, 'Recovered turn started again after the hub restart');
                if (connectRun.cancelled || closing) return;
              }
              workerObj.logs.push(`[connect] Saved contract ${priorContract} on ${remoteName} is ${saved.missing ? 'no longer known' : savedStatus || 'not available'}; starting the recovered turn again.`);
            }
          }

          const knowledgeSkipNotes = [];
          for (let attemptIdx = 0; attemptIdx < connectProviderQueue.length; attemptIdx += 1) {
            if (connectRun.cancelled || closing) return;
            const activeProvider = connectProviderQueue[attemptIdx];
            const isFallback = activeProvider !== lead.provider;
            const activeModel = isFallback ? resolveModel(activeProvider, null) : resolvedModel;
            const activeLaunch = isFallback ? connectLaunchModel(activeProvider, activeModel.id, contractEffort) : launch;
            const activeProvMeta = instanceProviders[activeProvider] || prov;
            let activeIdempotencyKey = `th-lead-${lead.id}-${assistantMsg.id}-${attemptIdx}-${Date.now()}`;
            if (isFallback) {
              workerObj.provider = activeProvider;
              workerObj.model = activeModel.id;
              workerObj.modelLabel = activeModel.label;
              assistantMsg.statusLine = `Failing over on ${remoteName} to ${activeProvMeta.name} (${activeModel.short})…`;
              workerObj.logs.push(`[connect] Failing over on ${remoteName} to ${activeProvider}:${activeLaunch.model || activeModel.id}${activeLaunch.effort ? ` (${activeLaunch.effort})` : ''}…`);
              saveState();
              broadcast('state');
            }
            let subOk = false;
            let cObj = {};
            let pendingMcpRun = null;
            let submitMcpRunId = null;
            // A failed provider's Knowledge run is over; the next provider gets its own.
            if (workerObj.mcpRunId) {
              stopConnectRunKnowledge(workerObj);
              delete workerObj.mcpRunId;
              delete workerObj.mcpMuxPid;
            }
            if (attemptIdx === 0 && reattach) {
              cObj = reattach.contract;
              subOk = true;
              if (reattach.mcpRunId) pendingMcpRun = { runId: reattach.mcpRunId, pid: reattach.mcpMuxPid };
              workerObj.logs.push(`[connect] Reattached to ${cObj.contractId} on ${remoteName} after the hub restart (${reattach.unreachable ? 'not answering yet' : cObj.status || 'in_progress'}).${reattach.knowledgeNote || ''}`);
              reattach = null;
            } else if (useDirectTransport) {
              const directContract = buildConnectDirectLeadContract({
                objective: turnObjective,
                computerId: connectComp.computerId,
                provider: activeProvider,
                model: activeLaunch.model,
                effort: activeLaunch.effort,
                mode,
                folder,
              });
              applyContractReach(directContract, reachTextFor(lead, { placement: 'connect', here: computerId, mode }));
              // Knowledge: the lead's own workspace store over reverse-MCP. A Connect runtime that cannot carry MCP
              // for this provider (Windows Gemini/Antigravity) is skipped visibly under strict policy, never run blind.
              const knowledgeOpts = remoteTurnKnowledgeOptions(lead, remoteName);
              const reverseMcpCapabilities = connectReverseMcpCapabilities(connectComp);
              const capable = knowledgeCapableOnConnect(activeProvider, connectComp.platform, { reverseMcpCapabilities });
              if (!capable.ok) {
                if (knowledgeOpts.knowledgePolicy !== 'notice' && attemptIdx + 1 < connectProviderQueue.length) {
                  workerObj.logs.push(`[connect] ${activeProvMeta.name} on ${remoteName} cannot attach Knowledge (${capable.reason}); trying ${connectProviderQueue[attemptIdx + 1]} instead.`);
                  knowledgeSkipNotes.push(`_${activeProvMeta.name} on ${remoteName} cannot attach Knowledge (${capable.reason}: that Connect runtime does not carry MCP for it), so this turn ran on another provider with Knowledge._`);
                  continue;
                }
                knowledgeOpts.knowledgeUnavailableReason = capable.reason;
                delete knowledgeOpts.workerMcpCatalog;
                delete knowledgeOpts.workerMcpScope;
              }
              submitMcpRunId = (knowledgeOpts.workerMcpCatalog
                && (typeof directTransport.attachWorkerMcpMux === 'function' || typeof directTransport.ensureWorkerMcpMux === 'function'))
                ? `wrun_${crypto.randomBytes(10).toString('hex')}`
                : null;
              const submitDirect = (key, contractPayload) => directTransport.call(directPairId, 'submit', {
                idempotencyKey: key,
                contract: contractPayload,
              }, {
                detachedWorkerMux: true,
                timeoutMs: 180_000,
                ...(submitMcpRunId ? { mcpRunId: submitMcpRunId } : {}),
                workerMcpMaxLifetimeMs: connectMuxLifetimeMs(turnMs),
                remoteMcpCapabilities: reverseMcpCapabilities,
                onWorkerMcpRun: (info) => { pendingMcpRun = info; },
                workerMcpOwnerPid: process.pid,
                workerMcpReportDir: connectMuxReportDir(),
                ...knowledgeOpts,
              });
              try {
                const submitted = await submitDirect(activeIdempotencyKey, directContract);
                cObj = unwrapContract(submitted);
                subOk = cObj.ok !== false && !isLegacyReadOnlyScopeError(cObj);
                if (!subOk && !cObj.contractId && directContract.scope?.access === 'read-only' && isLegacyReadOnlyScopeError(cObj)) {
                  activeIdempotencyKey = `${activeIdempotencyKey}-rw`;
                  workerObj.logs.push('[connect] Remote peer requires legacy folder scope access; retrying READ turn with read-only rules/prompt.');
                  const compatContract = { ...directContract, scope: { ...directContract.scope, access: 'read-write' } };
                  const retried = await submitDirect(activeIdempotencyKey, compatContract);
                  cObj = unwrapContract(retried);
                  subOk = cObj.ok !== false;
                }
              } catch (submitErr) {
                if (directContract.scope?.access === 'read-only' && isLegacyReadOnlyScopeError(submitErr)) {
                  activeIdempotencyKey = `${activeIdempotencyKey}-rw`;
                  workerObj.logs.push('[connect] Remote peer requires legacy folder scope access; retrying READ turn with read-only rules/prompt.');
                  const compatContract = { ...directContract, scope: { ...directContract.scope, access: 'read-write' } };
                  const retried = await submitDirect(activeIdempotencyKey, compatContract);
                  cObj = unwrapContract(retried);
                  subOk = cObj.ok !== false;
                } else {
                  throw submitErr;
                }
              }
            } else {
              const contract = gateFleetHubConnectContract(buildConnectWorkerContract({
                objective: turnObjective,
                computerId: connectComp.computerId,
                provider: activeProvider,
                model: activeLaunch.model,
                effort: activeLaunch.effort,
                mode,
                folder,
              }), remoteName);
              let sub = await fleetHubBridge.submitContract({ idempotencyKey: activeIdempotencyKey, contract, timeoutSec: 180, allowOpenPoints: true });
              subOk = Boolean(sub.ok);
              cObj = unwrapContract(sub.data);
              if (!subOk && !cObj.contractId && contract.scope?.access === 'read-only' && isLegacyReadOnlyScopeError(cObj)) {
                activeIdempotencyKey = `${activeIdempotencyKey}-rw`;
                workerObj.logs.push('[connect] Remote peer requires legacy folder scope access; retrying READ turn with read-only rules/prompt.');
                const compatContract = { ...contract, scope: { ...contract.scope, access: 'read-write' } };
                sub = await fleetHubBridge.submitContract({ idempotencyKey: activeIdempotencyKey, contract: compatContract, timeoutSec: 180, allowOpenPoints: true });
                subOk = Boolean(sub.ok);
                cObj = unwrapContract(sub.data);
              }
            }
            if (connectRun.cancelled || closing) {
              // Minor #1 fix: if an operator Stop landed while submit was in flight, cancel the accepted
              // contract remotely and stop its mux so nothing runs orphaned on the computer.
              if (connectRun.cancelled && !closing) {
                const acceptedId = cObj?.contractId || null;
                if (acceptedId) await cancelActiveConnectTurnById(acceptedId, 'Stopped by operator');
                stopConnectRunKnowledge(workerObj, pendingMcpRun?.runId || submitMcpRunId || null, pendingMcpRun?.pid ?? null);
              }
              return;
            }
            contractId = cObj.contractId || null;
            if (!subOk && !contractId) {
              const errMsg = scrubSecrets(cObj.message || cObj.error || cObj.code || `Failed to start turn on ${remoteName}.`);
              if (attemptIdx + 1 < connectProviderQueue.length && /(LIMIT|QUOTA|AUTH|UNAVAILABLE|NOT_FOUND|RATE_LIMIT|ANTIGRAVITY_|CLAUDE_|CODEX_|GROK_)/i.test(errMsg)) {
                workerObj.logs.push(`[connect] ${activeProvider} rejected (${errMsg}) on ${remoteName}; trying ${connectProviderQueue[attemptIdx + 1]}…`);
                continue;
              }
              clearLeadRun(lead.id, connectRun);
              finalizeLive({
                ok: false,
                fallbackNote: errMsg,
                routeBadge: `${remoteName} · Connect Error`,
                text: `**${remoteName} (${activeProvMeta.name}) failed:** ${errMsg}`,
              });
              return;
            }
            connectRun.awaitingFirstOutput = false;
            connectRun.providerWait = null;
            connectRun.lastActivityAt = Date.now();
            workerObj.contractId = contractId;
            const effectiveMcpRunId = pendingMcpRun?.runId || submitMcpRunId || null;
            if (useDirectTransport && effectiveMcpRunId) {
              workerObj.mcpRunId = effectiveMcpRunId;
              workerObj.mcpMuxPid = pendingMcpRun?.pid ?? null;
            }
            workerObj.logs.push(`[connect] Accepted ${contractId || activeIdempotencyKey} on ${remoteName} (${cObj.status || 'in_progress'}).`);
            saveState();
            broadcast('state');

            let lastRevision = Number.isSafeInteger(cObj.revision) ? cObj.revision : 0;
            let lastProgressSig = `${String(cObj.status || '').toLowerCase()}|${lastRevision}|${String(cObj.summary || '')}`;
            let consecutiveInspectErrors = 0;
            let retryNextProvider = false;
            let lastAnswerAt = Date.now();
            while (!connectRun.cancelled && !closing) {
              const elapsed = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(1));
              workerObj.elapsedSec = elapsed;
              let d = null;
              if (useDirectTransport) {
                try {
                  const rawInsp = await directTransport.call(directPairId, 'inspect', {
                    ...(contractId ? { contractId } : { idempotencyKey: activeIdempotencyKey }),
                    ...(lastRevision > 0 ? { sinceRevision: lastRevision, waitMs: 5000 } : { waitMs: 1500 }),
                  }, { timeoutMs: 25_000 });
                  d = unwrapContract(rawInsp);
                  consecutiveInspectErrors = 0;
                  if (Number.isSafeInteger(d?.revision) && d.revision > lastRevision) {
                    lastRevision = d.revision;
                    connectRun.lastActivityAt = Date.now();
                  }
                } catch {
                  consecutiveInspectErrors += 1;
                }
              } else {
                const insp = await fleetHubBridge.inspectContract({ contractId: contractId || '', idempotencyKey: activeIdempotencyKey, timeoutSec: 25 }).catch(() => ({ ok: false }));
                d = insp.ok ? unwrapContract(insp.data) : null;
                consecutiveInspectErrors = d ? 0 : consecutiveInspectErrors + 1;
                if (Number.isSafeInteger(d?.revision) && d.revision > lastRevision) {
                  lastRevision = d.revision;
                  connectRun.lastActivityAt = Date.now();
                }
              }
              if (connectRun.cancelled || closing) return;
              if (d) {
                const progSig = `${String(d.status || '').toLowerCase()}|${Number.isSafeInteger(d.revision) ? d.revision : lastRevision}|${String(d.summary || d.checkedOutcome?.summary || '')}`;
                if (progSig !== lastProgressSig) {
                  lastProgressSig = progSig;
                  connectRun.lastActivityAt = Date.now();
                }
                if (connectContractStillRunning(d)) connectRun.remoteAliveAt = Date.now();
                if (d.status) lastAnswerAt = Date.now();
              }
              const st = String(d?.status || '').toLowerCase();
              if (['completed', 'failed', 'cancelled', 'paused'].includes(st)) {
                const ok = st === 'completed';
                const reportedText = Array.isArray(d?.reportedOutcome?.items)
                  ? d.reportedOutcome.items.map((it) => String(it?.text || '').trim()).filter(Boolean).join('\n\n')
                  : '';
                const summary = reportedText || d?.checkedOutcome?.summary || d?.outcome?.summary || d?.summary || d?.result?.summary || '';
                const outcomeStatus = d?.checkedOutcome?.status || st;
                const errCodeRaw = `${d?.failure?.code || ''} ${d?.failure?.message || ''} ${d?.error?.code || ''} ${d?.checkedOutcome?.reason || ''}`;
                const errDetail = ok ? null : scrubSecrets(d?.failure?.message || d?.error?.message || d?.checkedOutcome?.reason || d?.failure?.code || `Run ${st} on ${remoteName}.`);
                const retryableProviderFail = !ok && !summary && st !== 'cancelled'
                  && attemptIdx + 1 < connectProviderQueue.length
                  && /(EXIT|INCOMPLETE|LIMIT|QUOTA|AUTH|UNAVAILABLE|NOT_FOUND|RATE_LIMIT|ANTIGRAVITY_|CLAUDE_|CODEX_|GROK_)/i.test(errCodeRaw);
                if (retryableProviderFail) {
                  workerObj.logs.push(`[connect] ${activeProvider} ended (${errDetail}) with no output on ${remoteName}; failing over to ${connectProviderQueue[attemptIdx + 1]}…`);
                  retryNextProvider = true;
                  break;
                }
                clearLeadRun(lead.id, connectRun);
                if (spillTarget && ok) {
                  // Record that the latest turn ran on the spillover workstation so a later turn back on the
                  // home computer injects fresh conversation handoff instead of resuming a stale local thread.
                  lead.cliSession = {
                    computerId,
                    provider: activeProvider,
                    accountId: null,
                    cwd: folder,
                    threadId: null,
                  };
                }
                const failoverTag = isFallback ? ` · ${activeProvMeta.name}` : '';
                const knowledgeNote = knowledgeSkipNotes.length ? `${knowledgeSkipNotes.join('\n')}\n\n` : '';
                const swapPrefix = providerSwapNote ? `${providerSwapNote}\n\n` : '';
                finalizeLive({
                  ok,
                  text: swapPrefix + knowledgeNote + (ok
                    ? (summary || `Completed on **${remoteName}** (\`${folder}\`).`)
                    : (summary ? `${summary}\n\n**${remoteName} (${st}):** ${errDetail}` : `**${remoteName} (${st}):** ${errDetail}`)),
                  fallbackNote: errDetail,
                  routeBadge: `${remoteName} · ToolsEnabled Connect${failoverTag}${spillTarget ? ' (CPU spillover)' : ''}`,
                  placementLabel: `${remoteName} (${folder})`,
                  stepDetail: `${elapsed}s · Connect (${remoteName} · ${outcomeStatus})`,
                });
                return;
              }
              if (Date.now() >= deadlineMs) {
                await cancelActiveConnectTurn('Turn time limit reached');
                clearLeadRun(lead.id, connectRun);
                finalizeLive({
                  ok: false,
                  reason: 'time_limit',
                  fallbackNote: `Timed out waiting for ${remoteName}.`,
                  text: `**${remoteName}:** turn reached the time limit before completing.`,
                });
                return;
              }
              // With an Unlimited turn limit, a computer that stops answering must still end the turn
              // (Lead Doctor normally stops it first; this holds when Doctor is off).
              const silentMs = Date.now() - lastAnswerAt;
              if (silentMs >= Math.max(REMOTE_LEASE_MS + 5000, CONNECT_RUNTIME_RECOVERY_MS,
                resolveLaunchLimits(state, { workspaceId: lead.workspaceId, computerId }).remoteFallbackSec * 1000)) {
                await cancelActiveConnectTurn('Hub lost contact with the turn');
                if (connectRun.cancelled || closing) return;
                clearLeadRun(lead.id, connectRun);
                const lostText = `${remoteName} did not answer for ${formatProviderWaitDuration(Math.round(silentMs / 1000))}; stopped.`;
                finalizeLive({
                  ok: false,
                  reason: 'connection_lost',
                  fallbackNote: lostText,
                  text: `**${remoteName}:** ${lostText}`,
                });
                return;
              }
              assistantMsg.statusLine = `Working on ${remoteName} (${activeModel.short} · ${elapsed}s)…`;
              const pollDelayMs = useDirectTransport
                ? (consecutiveInspectErrors > 0 ? Math.min(3000, 600 * consecutiveInspectErrors) : 150)
                : 1200;
              await new Promise((resolve) => {
                const tm = setTimeout(() => { connectRun.timers.delete(tm); resolve(); }, pollDelayMs);
                connectRun.timers.add(tm);
              });
            }
            if (!retryNextProvider) return;
          }
        } catch (err) {
          if (connectRun.cancelled || closing) return;
          clearLeadRun(lead.id, connectRun);
          const cleanErr = scrubSecrets(err?.message || `Connect turn failed on ${remoteName}`);
          finalizeLive({
            ok: false,
            fallbackNote: cleanErr,
            text: `**${remoteName} (${prov.name}) failed:** ${cleanErr}`,
          });
        } finally {
          // Turn ended or was stopped: stop its mux cleanly. Hub shutdown leaves the mux alone for reattach.
          if (!closing) stopConnectRunKnowledge(workerObj);
        }
      })().finally(() => {
        // A recovered turn that ended before taking over its saved contract (computer missing/offline/viewer
        // or stopped during lookup) must not leave that contract running unobserved on the computer.
        if (closing || !recoveredConnectWorker) return;
        const tookOver = Boolean(workerObj.contractId) && workerObj.contractId === recoveredConnectWorker.contractId;
        const lookedAt = recoveredConnectWorker.connectRecoveredBy === workerObj.id || recoveredConnectWorker.reattachedBy === workerObj.id;
        if (tookOver || (lookedAt && !connectRun.cancelled)) return;
        void cancelOrphanedConnectTurn(lead, recoveredConnectWorker, 'Recovered turn ended before it could follow its saved contract', { force: lookedAt }).catch(console.error);
      });
      return;
    }

    if (isRemote && (lead.provider === 'ollama' || lead.provider === 'teci')) {
      finalizeLive({
        ok: false,
        fallbackNote: 'BYO Local / Ollama runs only on This computer.',
        text: `**BYO Local / Ollama** runs only on **This computer**. Switch this lead to one of the four CLIs or spawn it on This computer.`,
      });
      return;
    }

    if (!resume && isRemote) {
      const remoteProbe = remoteComputer.probe;
      if (remoteProbe && remoteProbe.reachable && driverSpec?.bin && remoteProbe.clis?.[driverSpec.bin] === false) {
        finalizeLive({
          ok: false,
          fallbackNote: `"${driverSpec.bin}" was not found on ${computerName} — zero quota burned.`,
          text: `**${prov.name} on ${computerName}:** \`${driverSpec.bin}\` was not found on ${computerName}.\n\n- Install \`${driverSpec.bin}\` on ${computerName} and click **Check** in Computers, or choose another vendor.`,
        });
        return;
      }
    } else if (!resume) {
      const driverAvailable = lead.provider === 'teci'
        ? apiClient.telemetry.localLlmReachable
        : (lead.provider === 'ollama'
            ? Boolean(teloginsStore.isByoLocalEnabled() && byoLocalUrl)
            : Boolean(driverSpec?.bin && detectCli(driverSpec.bin).installed));

      if (!driverAvailable) {
        const targetName = lead.provider === 'teci'
          ? localLlmUrl
          : (lead.provider === 'ollama' ? 'BYO Local / Ollama URL' : (driverSpec?.bin || lead.provider));
        finalizeLive({
          ok: false,
          alreadyAccounted: true,
          errorCode: 'cli_not_found',
          routeBadge: `${prov.name} · CLI Not Found`,
          fallbackNote: `Target "${targetName}" was not found on PATH — zero quota burned.`,
          text: `**${prov.name} CLI not found:** \`${targetName}\` is not installed on \`PATH\` or configured yet.\n\n- Install \`${targetName}\` (or configure another vendor in **TELogins \`Alt+A\`**), or switch to **Preview** mode.`,
        });
        return;
      }
    }

    const cwd = isRemote
      ? (String(spillTarget?.folder || lead.workspace || '').trim() || remoteComputer.probe?.home || '~')
      : (expandLocalPath(lead.workspace) || ROOT_DIR);
    const triedAccountIds = new Set();
    let failoverNotice = assistantMsg.failover || null;
    let capacityRetried = Boolean(assistantMsg.modelFailover);
    let replacedCodexThread = false;
    let completed = false;
    let restartSent = false;
    const pickContinuation = () => teloginsStore.subscriptionContinuation(computerId, {
      provider: lead.provider,
      providers: availableSubscriptionVendors(computerId),
      excludeIds: [...triedAccountIds],
    });

    const runRecord = {
      leadId: lead.id,
      turn,
      browserSignIn: turn.opts.browserSignIn,
      driver: null,
      timers: new Set(),
      openTools: new Set(),
      awaitingFirstOutput: true,
      workerObj,
      assistantMsg,
      turnMessages,
      replyIds: new Set([assistantMsg.id]),
      lastSteerMsg: null,
      cancelled: false,
      startedAt,
      lastActivityAt: startedAt,
      releaseCli,
    };
    registerLeadRun(lead.id, runRecord);
    attachLeadHeartbeat(runRecord);
    let recoveryAttempted = Boolean(turn.stallRecoveryUsed);
    let providerErrorContinued = Boolean(turn.providerErrorRecoveryUsed);
    const maxConnectionRetries = Math.max(0, Number.isFinite(Number(options.maxConnectionLostRetries))
      ? Number(options.maxConnectionLostRetries) : 3);
    const connectionRetryDelays = Array.isArray(options.connectionRetryDelaysMs) && options.connectionRetryDelaysMs.length
      ? options.connectionRetryDelaysMs.map((ms) => Math.max(0, Number(ms) || 0))
      : [2_000, 8_000, 20_000];
    let connectionLossRetries = Number(turn.connectionRecoveryAttempts) || 0;
    let previousText = assistantMsg.text;

    function waitRetryDelay(ms) {
      if (closing || completed || runRecord.cancelled) return Promise.resolve(false);
      if (ms <= 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        let done = false;
        const prevCancel = runRecord.cancelRetryWait;
        const finish = (ok) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          runRecord.timers.delete(timer);
          if (runRecord.cancelRetryWait === cancel) runRecord.cancelRetryWait = prevCancel || null;
          resolve(ok);
        };
        const cancel = () => {
          prevCancel?.();
          finish(false);
        };
        const timer = setTimeout(() => finish(!closing && !completed && !runRecord.cancelled), ms);
        timer.unref?.();
        runRecord.timers.add(timer);
        runRecord.cancelRetryWait = cancel;
      });
    }

    const finishOnce = async (payload) => {
      if (completed || runRecord.cancelled || closing) return;
      completed = true;
      runRecord.settling = true;
      runRecord.workerRunToken = null;
      runRecord.deadline?.close();
      runRecord.captureUsage?.();
      if (runRecord.driver) approvalBroker.expireDriver(runRecord.driver, 'turn-ended');
      const flow = lead.signInWorkflow;
      if (runRecord.browserSignIn && flow?.id === runRecord.browserSignIn && payload.ok && !payload.refused &&
          !payload.parked && !payload.stoppedOnLimit && !runRecord.cancelled && !closing &&
          (runRecord.browserToolPromise || !assistantMsg.toolEvents?.some(e => e.kind === 'permission'))) {
        // An accepted browser request remains actionable when a CLI only gives
        // prose. Use exactly the same scoped operation and receipt as its MCP.
        try { await performRequestedBrowserAction(lead, runRecord); }
        catch { /* Workspace changed, or sign-in progress could not be saved. */ }
        if (runRecord.cancelled || closing) return;
      }
      // Persist the outcome while the active run still owns its slot.
      finalizeLive(payload);
      const closed = await closeLeadDriver(runRecord);
      retainLeadRemoteStop(lead, turn, closed);
      clearLeadRun(lead.id, runRecord);
      scheduleLeadQueue(lead);
      scheduleAllLeadQueues();
      return closed;
    };

    function finishAtTimeLimit() {
      return finishOnce({
        ok: false, text: assistantMsg.text, fallbackNote: turnLimitNotice, reason: 'time_limit',
      });
    }

    function finishRefusedContinuation(cause, reason) {
      const text = [assistantMsg.text, `Automatic continuation did not start. ${reason}.`].filter(Boolean).join('\n\n');
      if (cause === 'time_limit') {
        assistantMsg.text = text;
        return finishAtTimeLimit();
      }
      return finishOnce({ ok: false, text, fallbackNote: reason });
    }

    function armTurnLimit() {
      runRecord.deadline?.close();
      runRecord.deadline = createTurnDeadline(turnMs, () => {
        if (completed || runRecord.cancelled || runRecord.finishOnPendingLimit?.()) return;
        noteTimeLimit();
        if (runRecord.recovering || !runRecord.continueAtTimeLimit) return finishAtTimeLimit();
        return runRecord.continueAtTimeLimit();
      });
    }

    armTurnLimit();

    const parkTurn = (fromProvider, limitInfo, next, attempted) => {
      const wait = {
        ...makeSubscriptionWait({ provider: fromProvider, limitInfo, resetsAt: next.resetsAt || (!limitInfo.accountId ? limitInfo.resetsAt : null), attempted }),
        userId,
        replyId: assistantMsg.id,
        workerId,
        provider: lead.provider,
        computerId,
        workspace: lead.workspace,
        mode,
        modelId: lead.provider === initialLeadProvider ? originalModelId : lead.model,
        effort,
        speedTier,
        touchedFiles: resume?.wait.touchedFiles || touchedFiles,
        resetsAtText: limitInfo.resetsAtText,
        allowDefault: attempted && !limitInfo.accountId && !lead.accountId && limitInfo.reasonKind !== 'needs-sign-in',
        handoff: assistantMsg.text ? scrubSecrets(assistantMsg.text).slice(-6000) : null,
      };
      store.appendEvent({ type: 'lead_turn_parked', leadId: lead.id, replyId: assistantMsg.id, resetsAt: wait.resetsAt, retryAt: wait.retryAt });
      return finishOnce({
        ok: false,
        stoppedOnLimit: limitInfo.reasonKind !== 'needs-sign-in',
        parked: wait,
        limitInfo,
        failover: failoverNotice,
        text: [assistantMsg.timeLimit || turn.stallRecoveryUsed ? assistantMsg.text : null,
          'Waiting for an eligible subscription. This turn will resume automatically.'].filter(Boolean).join('\n\n'),
      });
    };

    const launchAttempt = (picked, from = null, modelOverride = null, recoveredSession = null, replacementPrompt = null, recovery = null, recoveryHandoff = null) => {
      if (completed || runRecord.cancelled) return;
      const provider = picked.provider;
      const attemptProv = instanceProviders[provider];
      driverSpec = DRIVER_SPECS[provider];
      const sameAsInitialProvider = provider === initialLeadProvider;
      const sameProvider = provider === lead.provider;
      const resolvedModel = modelOverride || (recoveredSession ? resolveModel(provider, recoveredSession.modelId)
        : (sameAsInitialProvider ? requestedModel : resolveModel(provider, sameProvider ? lead.model : null)));
      const eff = effectiveEffort(resolvedModel, recoveredSession?.effort ?? (sameAsInitialProvider ? effort : lead.effort));
      const cliModelId = provider === 'ollama'
        ? (teloginsStore.getByoLocalModel() || resolvedModel.id)
        : launchModelId(resolvedModel, eff);
      const cliEffort = resolvedModel.effortInModelId ? undefined : (eff || undefined);
      const cliSpeedTier = effectiveSpeedTier(resolvedModel, recoveredSession?.speedTier ?? (sameAsInitialProvider ? speedTier : lead.speedTier));
      const canResume = Boolean(DRIVER_SPECS[provider]?.bin);
      const currentMsg = runRecord.lastSteerMsg || lead.messages.find((row) => row.id === (resume?.wait.userId || userId));
      const activePromptText = runRecord.lastSteerMsg?.text || promptText;
      const saved = recoveredSession || lead.cliSession;
      if (from || modelOverride) delete turn.session;
      // Owner decision (2026-12-03): when an account hits a limit and switches model/provider,
      // persist the switched route on the lead itself so both TUI and Web sidebars update immediately.
      const prevLeadProvider = lead.provider;
      const prevLeadModel = lead.model;
      const prevLeadAccountId = lead.accountId || null;
      const switchedProvider = Boolean(from && provider && provider !== lead.provider);
      const switchedModel = Boolean((from || modelOverride) && resolvedModel?.id && resolvedModel.id !== lead.model);
      if (switchedProvider || switchedModel) {
        if (switchedProvider) {
          lead.provider = provider;
          lead.customProviderId = null;
          lead.customProviderLabel = null;
          lead.accountId = null;
          delete lead.cliSession;
          lead.cliSessionId = null;
          lead.providerSessionId = null;
          lead.threadId = null;
        }
        lead.model = resolvedModel.id;
        lead.modelLabel = resolvedModel.label;
        lead.modelShort = resolvedModel.short;
        lead.modelEfforts = [...(resolvedModel.efforts || [])];
        lead.effort = eff;
        lead.speedTier = cliSpeedTier;
        ensureLeadFields(lead);
        syncProvidersFromTelogins();
        store.appendEvent({
          type: 'lead_limit_route_switched',
          leadId: lead.id,
          replyId: assistantMsg.id,
          fromProvider: prevLeadProvider,
          toProvider: lead.provider,
          fromModel: prevLeadModel,
          toModel: lead.model,
          fromAccountId: prevLeadAccountId,
          toAccountId: picked.account?.id || null,
          reason: from?.reason || assistantMsg.modelFailover?.reason || 'limit_reached',
        });
      }
      let attemptPrompt = effectivePrompt;
      let routeHandoffPrepared = false;
      const handoffDeliveryOpts = deliveryHandoffOptsFor(lead, provider);
      if (from) {
        failoverNotice = failoverRoute(from, picked);
        assistantMsg.failover = failoverNotice;
        workerObj.failover = failoverNotice;
        const olderEnd = turn.attempt ? lead.messages.indexOf(assistantMsg) : lead.messages.indexOf(currentMsg);
        const older = (olderEnd >= 0 ? lead.messages.slice(0, olderEnd) : []).filter((m) => m !== currentMsg);
        const partial = from.handoff || (from.attempted ? assistantMsg.text : null);
        const messages = partial ? [...older, { role: 'assistant', text: partial }] : older;
        const context = buildHandoffContext({ ...lead, messages }, instanceProviders[from.fromProvider]?.name || from.fromProvider, handoffDeliveryOpts);
        attemptPrompt = from.attempted === false && !turn.attempt
          ? (context ? `${context}\n\n${promptHeading}:\n${activePromptText}` : effectivePrompt)
          : continuationPrompt(activePromptText, context);
        assistantMsg.handoffInjected = Boolean(context) || from.attempted;
        assistantMsg.routeBadge = `Subscription continuation · ${attemptProv.name}`;
        routeHandoffPrepared = true;
        previousText = assistantMsg.timeLimit || turn.stallRecoveryUsed ? assistantMsg.text : '';
        assistantMsg.text = previousText;
        workerObj.logs.push(`[handoff] Retrying on ${attemptProv.name} · ${failoverNotice.toAccountLabel} (${context?.length || 0} prior-context chars).`);
        store.appendEvent({ type: 'lead_subscription_failover', leadId: lead.id, replyId: assistantMsg.id, provider, ...failoverNotice });
      } else if (modelOverride) {
        const messages = lead.messages.slice(0, lead.messages.indexOf(currentMsg));
        if (assistantMsg.text) messages.push({ role: 'assistant', text: assistantMsg.text });
        attemptPrompt = continuationPrompt(activePromptText, buildHandoffContext({ ...lead, messages }, attemptProv.name, handoffDeliveryOpts));
        previousText = assistantMsg.timeLimit || turn.stallRecoveryUsed ? assistantMsg.text : '';
        assistantMsg.text = previousText;
        assistantMsg.handoffInjected = true;
        assistantMsg.routeBadge = `Model continuation · ${attemptProv.name}`;
        routeHandoffPrepared = true;
      } else if (recoveryHandoff) {
        const cutoffIdx = lead.messages.indexOf(assistantMsg);
        const currentIdx = currentMsg ? lead.messages.indexOf(currentMsg) : -1;
        const rawMessages = cutoffIdx >= 0
          ? lead.messages.slice(0, cutoffIdx)
          : (currentIdx >= 0 ? lead.messages.slice(0, currentIdx) : lead.messages.slice());
        const messages = rawMessages.filter((m) => m !== currentMsg);
        const context = buildHandoffContext({ ...lead, messages }, recoveryHandoff.fromLabel, handoffDeliveryOpts);
        attemptPrompt = continuationPrompt(activePromptText, context);
        assistantMsg.handoffInjected = true;
        routeHandoffPrepared = true;
        delete turn.session;
        if (lead.pendingHandoffContext) {
          lead.pendingHandoffContext = null;
          delete lead.pendingHandoffFrom;
        }
        workerObj.logs.push(`[handoff] Restart recovery handed off from ${recoveryHandoff.fromLabel} to ${attemptProv.name} (${context?.length || 0} prior-context chars).`);
      } else if (canResume && saved && (saved.provider !== provider || saved.accountId !== (picked.account?.id || null) || (saved.computerId || LOCAL_COMPUTER_ID) !== computerId)) {
        const cutoffIdx = turn.attempt ? lead.messages.indexOf(assistantMsg) : (currentMsg ? lead.messages.indexOf(currentMsg) : -1);
        const messages = (cutoffIdx >= 0 ? lead.messages.slice(0, cutoffIdx) : []).filter((m) => m !== currentMsg);
        const context = buildHandoffContext({ ...lead, messages }, instanceProviders[saved.provider]?.name || saved.provider, handoffDeliveryOpts);
        if (context) {
          const boardPrefix = unreadBoard?.text ? `${unreadBoard.text}\n\n` : '';
          attemptPrompt = turn.attempt ? continuationPrompt(activePromptText, context)
            : `${context}\n\n${boardPrefix}${promptHeading}:\n${activePromptText}`;
          assistantMsg.handoffInjected = true;
          routeHandoffPrepared = true;
          if (turn.attempt) delete turn.session;
        }
      }
      Object.assign(assistantMsg, {
        provider, providerLabel: attemptProv.name,
        model: resolvedModel.label, modelId: resolvedModel.id, modelLabel: resolvedModel.label, modelShort: resolvedModel.short,
      });
      Object.assign(workerObj, {
        provider,
        model: resolvedModel.id,
        modelLabel: resolvedModel.label,
        effort: eff,
        accountLabel: picked.account?.label || null,
        ...(typeof workerObj.name === 'string' && workerObj.name.startsWith('frontier-') ? { name: `frontier-${provider}` } : {}),
      });
      const cliAccount = picked.account;
      const profileDir = cliAccount?.profileDir || undefined;
      const signInLabel = cliAccount
        ? cliAccount.label
        : (isRemote ? `default sign-in on ${computerName}` : 'default local sign-in');

      // A lead keeps its conversation while it stays on the same computer, CLI, subscription and folder.
      const priorThread = !from && !modelOverride && !replacementPrompt && canResume && saved && saved.provider === provider
        && (saved.computerId || LOCAL_COMPUTER_ID) === computerId
        && saved.accountId === (cliAccount?.id || null) && saved.cwd === cwd && typeof saved.threadId === 'string'
        ? saved.threadId
        : null;
      if (recovery && priorThread !== recovery.threadId) {
        return finishRefusedContinuation(recovery.cause, 'Saved session changed');
      }
      if (turn.attempt && !from && !modelOverride && !replacementPrompt && !routeHandoffPrepared && saved?.threadId && !priorThread) {
        finishOnce({ ok: false, text: 'The saved conversation is unavailable on its original route. Automatic recovery stopped.' });
        return;
      }

      runRecord.openTools.clear();
      runRecord.lastActivityAt = Date.now();
      runRecord.awaitingFirstOutput = true;
      runRecord.providerWait = null;
      let acceptedThread = null;
      let attemptFinished = false;
      const responseAcc = createResponseAccumulator();
      let streamedText = '';
      const waitingOn = { codex: 'OpenAI', claude: 'Anthropic', antigravity: 'Google', grok: 'xAI' }[provider] || attemptProv.name;
      const goalTurnMeta = turn.opts?.goalTurn || null;
      const nativeInvocation = (!goalTurnMeta && !turn.opts?.signInWorkflowPrompt && (turn.opts?.nativeSlash || promptText.startsWith('/')))
        ? nativeCommands.resolveForProvider(provider, promptText)
        : null;
      const isNativeSlash = Boolean(nativeInvocation && !nativeInvocation.empty && NATIVE_CLI_PROVIDERS.includes(provider));
      const isPureNativePassThrough = isNativeSlash && !goalTurnMeta && !recovery && !from && !modelOverride && !replacementPrompt;

      // Antigravity's /compact is a CLI subcommand (`agy conversations compact --yes <id>`), not a print-mode prompt skill.
      if (provider === 'antigravity' && isPureNativePassThrough && nativeInvocation.name.toLowerCase() === 'compact' && !isRemote) {
        if (!priorThread) {
          finishOnce({ ok: true, text: 'No saved Antigravity conversation exists on this lead yet to compact.' });
          return;
        }
        const compactEnv = scrubEnvForSubscriptionCli(process.env);
        compactEnv.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
        if (profileDir) compactEnv.HOME = profileDir;
        const agyBin = compactEnv.TEHARNESS_AGY_BIN || 'agy';
        const runner = options.runImpl || ((cmd, cmdArgs, cmdOpts = {}) => new Promise((resolve, reject) => {
          let stdout = '';
          let stderr = '';
          let settled = false;
          const child = spawnLocalCommand(cmd, cmdArgs, { cwd: cmdOpts.cwd, env: cmdOpts.env, stdio: ['ignore', 'pipe', 'pipe'] }, options.spawnImpl);
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { killTree(child, { graceMs: 500 }); } catch {}
            resolve({ exitCode: 124, stdout, stderr: `${stderr}\nTimed out`.trim() });
          }, cmdOpts.timeoutMs || 60_000);
          timer.unref?.();
          child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
          child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
          child.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          });
          child.on('close', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ exitCode: code ?? 1, stdout, stderr });
          });
        }));
        void (async () => {
          try {
            const res = await runner(agyBin, ['conversations', 'compact', '--yes', priorThread], {
              cwd,
              env: compactEnv,
              timeoutMs: 60_000,
            });
            const out = scrubSecrets(String(res?.stdout || res?.stderr || '').trim());
            const ok = res?.exitCode === 0;
            finishOnce({
              ok,
              text: ok
                ? (out || `Compacted Antigravity conversation \`${priorThread}\`.`)
                : `Antigravity compact failed${out ? `: ${out}` : '.'}`,
            });
          } catch (err) {
            finishOnce({ ok: false, text: `Antigravity compact failed: ${scrubSecrets(err?.message || 'error')}` });
          }
        })();
        return;
      }

      const delegation = DRIVER_SPECS[provider]?.bin
        ? leadWorkerCapability(lead, runRecord, mode, !isRemote, cwd, Boolean(turn.opts.localWebsiteTask)) : { promptSuffix: '' };
      const wsObjForOverlay = state.workspaces.find((w) => w.id === lead.workspaceId) || null;
      const overlayTurnContext = {
        leadId: lead.id,
        leadName: lead.name || lead.id,
        workspaceId: lead.workspaceId || null,
        workspaceName: wsObjForOverlay?.name || null,
        cwd,
        provider,
        model: cliModelId || lead.model || null,
        mode,
        effort: cliEffort || eff || null,
        parallelism: normalizeParallelism(lead.parallelism, lead.speed),
        isolatedKnowledge: Boolean(delegation.isolatedKnowledge),
        isFirstTurn: !priorThread,
        isRecovery: Boolean(recovery || from || modelOverride),
        promptText,
        hubUrl: workerHubUrl || null,
      };
      const runtimeOverlay = !isRemote && !turn.opts.browserSignIn && !turn.opts.signInHubCard
        ? prepareRuntimeOverlayStatic({
          stateDir,
          explicitPath: options.runtimeOverlayPath,
          context: overlayTurnContext,
          baseHooks: provider === 'claude' ? delegation.hooks : null,
          nodePath: process.execPath,
          accessPath,
        })
        : { active: false, hooks: delegation.hooks || null, env: {}, staticPromptPrefix: '', staticPromptSuffix: '' };
      const mergedDelegationEnv = runtimeOverlay.active && Object.keys(runtimeOverlay.env || {}).length > 0
        ? { ...(delegation.env || {}), ...runtimeOverlay.env }
        : delegation.env;
      const isNativeGoalSlash = Boolean(goalTurnMeta?.nativeSlash) && !recovery && !from && !modelOverride;
      const isCodexNativeGoal = provider === 'codex' && goalTurnMeta?.transport === 'codex-rpc';
      const vaultGuidanceForAttempt = attachLeadConnectors && !turn.opts.browserSignIn && !turn.opts.signInHubCard
        ? 'If website sign-in blocks this request, end with [TEHarness sign-in: actual.hostname]. Use a private tevault-card for sensitive answers.\n\n'
        : '';
      const claudeAppendSystemPrompt = provider === 'claude' && isNativeGoalSlash
        ? [
          runtimeOverlay.staticPromptPrefix,
          vaultGuidanceForAttempt.trim(),
          delegation.promptSuffix.trim(),
          runtimeOverlay.staticPromptSuffix,
        ].filter(Boolean).join('\n\n')
        : undefined;
      let observedProviderGoalStatus = null;
      const trackTurnCli = trackCli(turn.id);
      const driver = createCliDriver(provider, {
        onSpawn: (proc) => {
          trackTurnCli(proc);
          if (isRemote) {
            // A remote lead keeps its lease in the saved turn, so a restarted hub can confirm the old remote CLI
            // stopped before it starts another one in the same folder and conversation (restart-recovery.mjs).
            turn.remoteLease = {
              computerId, sshTarget: remoteComputer.sshTarget, identity: null, at: nowIso(),
              leaseMs: Number(options.remoteLeaseMs) > 0 ? Number(options.remoteLeaseMs) : REMOTE_LIVE_LEASE_MS,
            };
            // Saved at once, not only when the wrapper reports its identity: a hub killed in between must still
            // know a remote CLI may be running (recovery then waits out the wrapper's own lease).
            if (!closing) saveState();
          }
          if (!isRemote && fleetHubBridge.enabled && delegation.fxSignal?.fleetEnabled && proc?.pid) {
            fleetHubBridge.writeLeadRequestFacts({
              pid: proc.pid,
              requestId: turn.id,
              effortChoice: delegation.fxSignal.effortChoice,
              fleetLevel: delegation.fxSignal.fleetLevel,
              maxAgents: delegation.fxSignal.maxAgents,
              activationPreset: delegation.fxSignal.activationPreset,
              teciApiEnabled: delegation.fxSignal.teciApiEnabled,
              teciNodes: delegation.fxSignal.teciNodes,
            });
            proc.once?.('exit', () => fleetHubBridge.removeLeadRequestFacts(proc.pid));
          }
        },
        cwd,
        delegationEnv: mergedDelegationEnv,
        disableSubagents: Boolean(delegation.disableSubagents),
        claudeHooks: provider === 'claude' ? runtimeOverlay.hooks : undefined,
        agyHooks: provider === 'antigravity' ? delegation.hooks : undefined,
        isolatedKnowledge: Boolean(delegation.isolatedKnowledge),
        extraStripEnv: delegation.extraStripEnv,
        portalFence: delegation.portalFence,
        enableSlashCommands: Boolean(isNativeSlash || (provider === 'antigravity' && isNativeGoalSlash)),
        onNativeCommands: (cmds) => nativeCommands.recordPassiveCommands(provider, cmds),
        mode,
        model: cliModelId,
        effort: cliEffort,
        speedTier: cliSpeedTier,
        byoLocalUrl,
        localLlmUrl,
        configDir: provider === 'antigravity' ? undefined : profileDir,
        accountHome: provider === 'antigravity' ? profileDir : undefined,
        resumeSessionId: provider === 'claude' ? (priorThread || undefined) : undefined,
        threadId: (provider === 'antigravity' || provider === 'grok' || provider === 'codex') ? (priorThread || undefined) : undefined,
        actPermission,
        appendSystemPrompt: claudeAppendSystemPrompt,
        remote: isRemote ? { sshTarget: remoteComputer.sshTarget, sshCommand: options.sshCommand || 'ssh' } : undefined,
        onRemoteIdentity: isRemote ? (identity) => {
          if (!turn.remoteLease) return;
          turn.remoteLease.identity = identity;
          if (!closing) saveState();
        } : undefined,
        ...(options.remoteHeartbeatMs ? { remoteHeartbeatMs: options.remoteHeartbeatMs } : {}),
        ...(options.remoteLeaseMs ? { remoteLeaseMs: options.remoteLeaseMs } : {}),
        spawnImpl: options.spawnImpl,
        runImpl: options.runImpl,
        requiredThreadId: recovery?.threadId,
        acceptedParentThread(parentId, childId) {
          const parentLine = '[live-cli] Session accepted (' + parentId + ')';
          const childLine = '[live-cli] Session accepted (' + childId + ')';
          const history = store.readLeadHistory(lead.id)?.workerLogs || {};
          return lead.workers.some((worker) => {
            const logs = history[worker.id] || worker.logs || [];
            const first = logs.find((line) => line.startsWith('[live-cli] Session accepted ('));
            return first === parentLine && logs.includes(childLine);
          });
        },
        turnTimeoutMs: timerSafeMs(turnMs),
        printTimeoutSec: Number.isFinite(turnMs) ? Math.max(60, Math.ceil(turnMs / 1000)) : 0,
        onTurnSent: () => {
          if (attemptFinished || completed || runRecord.cancelled || closing) return;
          if (recovery?.cause === 'time_limit') {
            noteTimeLimitContinuation();
            previousText = assistantMsg.text;
          } else if (recovery) {
            store.appendEvent({
              type: recovery.cause === 'provider_error'
                ? 'lead_provider_error_resumed'
                : recovery.cause === 'connection_lost'
                  ? 'lead_connection_lost_resumed'
                  : 'lead_stall_resumed',
              leadId: lead.id, turnId: assistantMsg.id, provider,
            });
          } else if (turn.attempt && !resume && !restartSent) {
            restartSent = true;
            store.appendEvent({ type: 'lead_restart_resumed', leadId: lead.id, turnId: assistantMsg.id, provider });
          }
          if (!runRecord.awaitingFirstOutput) return;
          const wait = {
            provider,
            startedAt: Date.now(),
            show(elapsedSec) {
              const waiting = `Waiting for ${waitingOn} — no reply yet (${formatProviderWaitDuration(elapsedSec)})`;
              assistantMsg.statusLine = wait.retryNotice ? `${waiting} · ${wait.retryNotice}` : waiting;
            },
            stop: handleProviderWaitTimeout,
          };
          runRecord.providerWait = wait;
          wait.show(0);
          broadcast('state');
        },
      });
      runRecord.driver = driver;
      runRecord.captureUsage = leadAttemptUsage(lead, () => assistantMsg, driver);
      activeDrivers.add(driver);

      const agentName = resolvedModel.short || attemptProv.name;
      let steeredInAttempt = false;
      let postSteerOutputSeen = false;
      const seenCodexItems = new Map();
      const preSteerItemTexts = new Map();
      const preSteerCommittedTexts = [];
      const preSteerCommittedSegments = [];

      // Insert a native steer message right at the bottom when the agent already has visible output,
      // freezing the pre-steer assistant message above it and starting a live continuation below it.
      runRecord.prepareSteerInsert = (userMsg) => {
        if (attemptFinished || completed || runRecord.cancelled || closing) return null;
        const prevMsg = assistantMsg;
        const prevIdx = lead.messages.indexOf(prevMsg);
        if (prevIdx < 0) return null;

        if (!assistantHasVisibleOutput(prevMsg)) {
          const prevLastSteer = runRecord.lastSteerMsg;
          const movedToBottom = prevIdx < lead.messages.length - 1;
          if (movedToBottom) {
            lead.messages.splice(prevIdx, 1);
            lead.messages.push(userMsg, prevMsg);
          } else {
            lead.messages.splice(prevIdx, 0, userMsg);
          }
          runRecord.lastSteerMsg = userMsg;
          return {
            continuationMsg: null,
            rollbackSync() {
              const cur = lead.messages.indexOf(userMsg);
              if (cur >= 0) lead.messages.splice(cur, 1);
              if (movedToBottom) {
                const curPrev = lead.messages.indexOf(prevMsg);
                if (curPrev >= 0) {
                  lead.messages.splice(curPrev, 1);
                  lead.messages.splice(Math.min(prevIdx, lead.messages.length), 0, prevMsg);
                }
              }
              runRecord.lastSteerMsg = prevLastSteer;
            },
            rollbackRejected() {
              const snapshot = [...lead.messages];
              const curLast = runRecord.lastSteerMsg;
              lead.messages = lead.messages.filter((message) => message.id !== userMsg.id);
              if (movedToBottom) {
                const curPrev = lead.messages.indexOf(prevMsg);
                if (curPrev >= 0) {
                  lead.messages.splice(curPrev, 1);
                  lead.messages.splice(Math.min(prevIdx, lead.messages.length), 0, prevMsg);
                }
              }
              if (runRecord.lastSteerMsg === userMsg) runRecord.lastSteerMsg = prevLastSteer;
              return () => {
                lead.messages = snapshot;
                runRecord.lastSteerMsg = curLast;
              };
            },
          };
        }

        const prevSnapshot = structuredClone(prevMsg);
        const accSnapshot = responseAcc.snapshot();
        const prevPreviousText = previousText;
        const prevStreamedText = streamedText;
        const prevPriorThinkingSec = priorThinkingSec;
        const prevTurnAssistantId = turn.assistantId;
        const prevLastSteer = runRecord.lastSteerMsg;
        const prevSteeredFlag = steeredInAttempt;
        const prevPostSteerOutputSeen = postSteerOutputSeen;
        const prevCommittedTextsLen = preSteerCommittedTexts.length;
        const prevCommittedSegsLen = preSteerCommittedSegments.length;
        const prevItemTextsSnap = new Map(preSteerItemTexts);

        for (const seg of accSnapshot.segments) {
          if (seg.id && seg.text) {
            preSteerItemTexts.set(seg.id, (preSteerItemTexts.get(seg.id) || '') + seg.text);
          }
          if (seg.text && seg.text.trim()) {
            preSteerCommittedSegments.push(seg.text.trim());
          }
        }
        for (const [itemId, fullText] of seenCodexItems) {
          if (itemId && fullText) {
            preSteerItemTexts.set(itemId, fullText);
          }
        }
        if (typeof prevMsg.text === 'string' && prevMsg.text.trim()) {
          preSteerCommittedTexts.push(prevMsg.text);
        }

        const carriedSteps = Array.isArray(prevMsg.steps) ? structuredClone(prevMsg.steps) : undefined;
        const carriedUsage = prevMsg.usage ? { ...prevMsg.usage } : undefined;
        const carriedTimeLimit = prevMsg.timeLimit ? { ...prevMsg.timeLimit } : undefined;
        const carriedDelegated = prevMsg.delegatedWorkersStarted;

        prevMsg.streaming = false;
        prevMsg.completedAt = nowIso();
        prevMsg.turnStatus = 'steered';
        prevMsg.steeredBy = userMsg.id;
        prevMsg.statusLine = prevMsg.text ? '' : 'Steered — continuing below';
        if (prevMsg.waitingForApproval) prevMsg.waitingForApproval = false;
        delete prevMsg.steps;
        delete prevMsg.usage;
        delete prevMsg.timeLimit;
        delete prevMsg.delegatedWorkersStarted;

        const continuationMsg = {
          id: `m_${crypto.randomBytes(4).toString('hex')}`,
          workerId: prevMsg.workerId,
          role: 'assistant',
          at: nowIso(),
          streaming: true,
          provider: prevMsg.provider,
          providerLabel: prevMsg.providerLabel,
          customProviderId: prevMsg.customProviderId ?? null,
          model: prevMsg.model,
          modelId: prevMsg.modelId,
          modelLabel: prevMsg.modelLabel,
          modelShort: prevMsg.modelShort,
          routeBadge: prevMsg.routeBadge,
          effort: prevMsg.effort,
          steeredFromMessageId: prevMsg.id,
          steeredByMessageId: userMsg.id,
          statusLine: `${agentName} is working…`,
          ...(carriedSteps ? { steps: carriedSteps } : {}),
          ...(carriedUsage ? { usage: carriedUsage } : {}),
          ...(carriedTimeLimit ? { timeLimit: carriedTimeLimit } : {}),
          ...(carriedDelegated ? { delegatedWorkersStarted: carriedDelegated } : {}),
          toolEvents: [],
          thinking: '',
          text: '',
        };

        userMsg.replyId = continuationMsg.id;
        lead.messages.push(userMsg, continuationMsg);
        assistantMsg = continuationMsg;
        runRecord.assistantMsg = continuationMsg;
        turnMessages.push(continuationMsg);
        runRecord.replyIds.add(continuationMsg.id);
        runRecord.lastSteerMsg = userMsg;
        turn.assistantId = continuationMsg.id;
        responseAcc.reset();
        previousText = '';
        streamedText = '';
        priorThinkingSec = 0;
        steeredInAttempt = true;
        postSteerOutputSeen = false;

        const restorePrevFromSnapshot = () => {
          for (const key of Object.keys(prevMsg)) delete prevMsg[key];
          Object.assign(prevMsg, structuredClone(prevSnapshot));
        };

        return {
          continuationMsg,
          rollbackSync() {
            lead.messages = lead.messages.filter((m) => m !== userMsg && m !== continuationMsg);
            restorePrevFromSnapshot();
            assistantMsg = prevMsg;
            runRecord.assistantMsg = prevMsg;
            const tmIdx = turnMessages.lastIndexOf(continuationMsg);
            if (tmIdx >= 0) turnMessages.splice(tmIdx, 1);
            runRecord.replyIds.delete(continuationMsg.id);
            runRecord.lastSteerMsg = prevLastSteer;
            turn.assistantId = prevTurnAssistantId;
            responseAcc.restore(accSnapshot);
            previousText = prevPreviousText;
            streamedText = prevStreamedText;
            priorThinkingSec = prevPriorThinkingSec;
            steeredInAttempt = prevSteeredFlag;
            postSteerOutputSeen = prevPostSteerOutputSeen;
            preSteerCommittedTexts.length = prevCommittedTextsLen;
            preSteerCommittedSegments.length = prevCommittedSegsLen;
            preSteerItemTexts.clear();
            for (const [k, v] of prevItemTextsSnap) preSteerItemTexts.set(k, v);
          },
          rollbackRejected() {
            const messagesBeforeReject = [...lead.messages];
            const prevBeforeReject = structuredClone(prevMsg);
            const contIdx = lead.messages.indexOf(continuationMsg);
            const uIdx = lead.messages.indexOf(userMsg);
            const canMergeBack = uIdx >= 0 && contIdx === uIdx + 1 && !continuationMsg.steeredBy;
            const liveBindingsBefore = {
              assistantMsg,
              runAssistantMsg: runRecord.assistantMsg,
              turnAssistantId: turn.assistantId,
              lastSteerMsg: runRecord.lastSteerMsg,
              acc: responseAcc.snapshot(),
              previousText,
              streamedText,
              priorThinkingSec,
              steeredInAttempt,
              postSteerOutputSeen,
              committedTexts: [...preSteerCommittedTexts],
              committedSegs: [...preSteerCommittedSegments],
              itemTexts: new Map(preSteerItemTexts),
            };

            lead.messages = lead.messages.filter((m) => m.id !== userMsg.id && (!canMergeBack || m.id !== continuationMsg.id));
            if (canMergeBack) {
              prevMsg.text = [prevMsg.text, continuationMsg.text].filter(Boolean).join('\n\n');
              prevMsg.thinking = [prevMsg.thinking, continuationMsg.thinking].filter(Boolean).join('\n\n');
              prevMsg.thinkingSec = (Number(prevMsg.thinkingSec) || 0) + (Number(continuationMsg.thinkingSec) || 0);
              if (Array.isArray(continuationMsg.toolEvents) && continuationMsg.toolEvents.length) {
                prevMsg.toolEvents = [...(prevMsg.toolEvents || []), ...continuationMsg.toolEvents];
              }
              if (continuationMsg.steps) prevMsg.steps = continuationMsg.steps;
              else if (prevSnapshot.steps) prevMsg.steps = structuredClone(prevSnapshot.steps);
              if (continuationMsg.usage) prevMsg.usage = continuationMsg.usage;
              else if (prevSnapshot.usage) prevMsg.usage = { ...prevSnapshot.usage };
              if (continuationMsg.timeLimit) prevMsg.timeLimit = continuationMsg.timeLimit;
              else if (prevSnapshot.timeLimit) prevMsg.timeLimit = { ...prevSnapshot.timeLimit };
              if (continuationMsg.delegatedWorkersStarted) prevMsg.delegatedWorkersStarted = continuationMsg.delegatedWorkersStarted;
              prevMsg.streaming = continuationMsg.streaming;
              prevMsg.statusLine = continuationMsg.statusLine;
              if (continuationMsg.streaming) {
                delete prevMsg.turnStatus;
              } else if (continuationMsg.turnStatus !== undefined) {
                prevMsg.turnStatus = continuationMsg.turnStatus;
              } else {
                delete prevMsg.turnStatus;
              }
              for (const k of [
                'elapsedSec', 'turnFailed', 'errorCode', 'contract', 'failover', 'modelFailover',
                'limitInfo', 'stoppedAt', 'providerWaitTimeout', 'vaultLoginSite', 'vaultLoginWorkspaceId',
                'vaultCard', 'vaultCardWorkspaceId', 'goalOutcome', 'loopOutcome', 'waitingForApproval',
              ]) {
                if (continuationMsg[k] !== undefined) prevMsg[k] = continuationMsg[k];
              }
              if (Array.isArray(continuationMsg.approvalNotices) && continuationMsg.approvalNotices.length) {
                prevMsg.approvalNotices = [...(prevMsg.approvalNotices || []), ...continuationMsg.approvalNotices];
              }
              delete prevMsg.steeredBy;
              if (assistantMsg === continuationMsg) {
                assistantMsg = prevMsg;
                runRecord.assistantMsg = prevMsg;
                turn.assistantId = prevMsg.id;
                const tmIdx = turnMessages.lastIndexOf(continuationMsg);
                if (tmIdx >= 0) turnMessages.splice(tmIdx, 1);
                runRecord.replyIds.delete(continuationMsg.id);
                if (runRecord.lastSteerMsg === userMsg) runRecord.lastSteerMsg = prevLastSteer;
                responseAcc.restore(accSnapshot);
                if (continuationMsg.text) {
                  responseAcc.markToolBoundary();
                  responseAcc.pushDelta(continuationMsg.text, null);
                }
                previousText = prevPreviousText;
                streamedText = responseAcc.render();
                priorThinkingSec = prevPriorThinkingSec;
                steeredInAttempt = prevSteeredFlag;
                postSteerOutputSeen = prevPostSteerOutputSeen;
                preSteerCommittedTexts.length = prevCommittedTextsLen;
                preSteerCommittedSegments.length = prevCommittedSegsLen;
                preSteerItemTexts.clear();
                for (const [k, v] of prevItemTextsSnap) preSteerItemTexts.set(k, v);
              }
            }
            return () => {
              lead.messages = messagesBeforeReject;
              for (const key of Object.keys(prevMsg)) delete prevMsg[key];
              Object.assign(prevMsg, prevBeforeReject);
              assistantMsg = liveBindingsBefore.assistantMsg;
              runRecord.assistantMsg = liveBindingsBefore.runAssistantMsg;
              turn.assistantId = liveBindingsBefore.turnAssistantId;
              runRecord.lastSteerMsg = liveBindingsBefore.lastSteerMsg;
              if (canMergeBack && !turnMessages.includes(continuationMsg)) turnMessages.push(continuationMsg);
              if (canMergeBack) runRecord.replyIds.add(continuationMsg.id);
              responseAcc.restore(liveBindingsBefore.acc);
              previousText = liveBindingsBefore.previousText;
              streamedText = liveBindingsBefore.streamedText;
              priorThinkingSec = liveBindingsBefore.priorThinkingSec;
              steeredInAttempt = liveBindingsBefore.steeredInAttempt;
              postSteerOutputSeen = liveBindingsBefore.postSteerOutputSeen;
              preSteerCommittedTexts.length = 0;
              preSteerCommittedTexts.push(...liveBindingsBefore.committedTexts);
              preSteerCommittedSegments.length = 0;
              preSteerCommittedSegments.push(...liveBindingsBefore.committedSegs);
              preSteerItemTexts.clear();
              for (const [k, v] of liveBindingsBefore.itemTexts) preSteerItemTexts.set(k, v);
            };
          },
        };
      };

      // Provider call IDs are local to their attempt. Keep earlier traces on the same reply.
      const tracePrefix = assistantMsg.toolEvents.length ? `${crypto.randomUUID()}:` : '';
      const traceId = (id) => tracePrefix + scrubSecrets(String(id)).slice(0, 120);
      let lastEmitAt = 0;
      let lastCodexError = null;
      let subscriptionRetry;

      function finishOnPendingLimit() {
        if (runRecord.driver !== driver || attemptFinished) return false;
        const pending = driver.getPendingLimit();
        if (!pending) return false;
        attemptFinished = true;
        approvalBroker.expireDriver(driver, 'turn-ended');
        return retrySubscriptionLimit({ status: 'limit_reached', limitInfo: pending });
      }
      runRecord.finishOnPendingLimit = finishOnPendingLimit;

      async function handleProviderWaitTimeout(elapsedSec, timeoutSec) {
        if (finishOnPendingLimit()) {
          await subscriptionRetry;
          return { handledBySubscription: true };
        }
        if (attemptFinished || completed || runRecord.cancelled || closing) return null;
        const text = `${waitingOn} did not answer for ${formatProviderWaitDuration(elapsedSec)}; stopped.`;
        const providerWaitTimeout = { provider, elapsedSec, timeoutSec };
        const result = await finishOnce({
          ok: false, text: [previousText, text].filter(Boolean).join('\n\n'), fallbackNote: text,
          reason: 'provider_wait_timeout', providerWaitTimeout,
        });
        if (!canResume || !result?.ok || (isRemote && !['clean', 'not-started'].includes(result.remoteStop?.result))
          || typeof options.onProviderWaitTimeout !== 'function' || closing || runRecord.providerHookCancelled
          || !state.leads.includes(lead) || state.execMode !== 'live-cli' || !sameLeadRoute()
          || activeRuns.has(lead.id) || lead.queue.length || lead.messages.at(-1) !== assistantMsg) return result;

        // The hook is advisory. The native FIFO keeps priority over the stopped dispatch.
        Promise.resolve().then(() => options.onProviderWaitTimeout({
          reason: 'provider_wait_timeout', leadId: lead.id, turnId: assistantMsg.id,
          provider, accountId: cliAccount?.id ?? null, model: resolvedModel.id,
          mode, effort: eff, computerId, workspace: cwd, promptText, effectivePrompt, elapsedSec, timeoutSec,
        })).catch(() => {
          store.appendEvent({ type: 'provider_wait_hook_failed', leadId: lead.id, turnId: assistantMsg.id, provider });
        });
        return result;
      }

      function sameLeadRoute() {
        const route = leadTurnRoute(lead);
        return Object.keys(route).every((field) => route[field] === turn.route[field])
          && state.actPermission === actPermission
          && (isRemote ? computersStore.get(computerId)?.sshTarget === remoteComputer.sshTarget
            : (expandLocalPath(lead.workspace) || ROOT_DIR) === cwd);
      }

      runRecord.cancel = async (reason, { resume } = {}) => {
        if (finishOnPendingLimit()) {
          await subscriptionRetry;
          return { handledBySubscription: true };
        }
        if (attemptFinished || runRecord.recovering || completed || closing) return { interrupted: false };
        store.appendEvent({ type: 'lead_stall_stopped', leadId: lead.id, turnId: assistantMsg.id, provider });
        if (!resume || recoveryAttempted || !acceptedThread || !canResume) {
          return interruptLead(lead, reason, { cause: 'stall' });
        }
        recoveryAttempted = turn.stallRecoveryUsed = true;
        const note = `${reason}.`;
        assistantMsg.text = [assistantMsg.text, note].filter(Boolean).join('\n\n');
        addBoardActivity({
          id: `b_${crypto.randomBytes(3).toString('hex')}`,
          at: nowIso(), author: lead.id, provider, tag: 'STALL', text: note,
        });
        return resumeStoppedAttempt('stall');
      };

      runRecord.continueAtTimeLimit = () => {
        if (attemptFinished || !canResume || !acceptedThread || runRecord.awaitingFirstOutput
          || timeoutContinuations >= maxTimeoutContinuations()) return finishAtTimeLimit();
        return resumeStoppedAttempt('time_limit');
      };

      async function resumeStoppedAttempt(cause) {
        runRecord.recovering = true;
        attemptFinished = true;
        assistantMsg.statusLine = cause === 'time_limit'
          ? 'Stopping the CLI at the turn limit before continuing…'
          : cause === 'provider_error'
            ? 'Reopening the same conversation after a temporary provider error…'
            : 'Lead Doctor is stopping a silent CLI before continuing…';
        // Leave the accepted FIFO head and native session in their existing durable receipt.
        turn.watchdog = { cause, pending: true, remoteStopped: !isRemote, profileBinding: profileBinding(cliAccount), actPermission };
        runRecord.captureUsage?.();
        trimBoard();
        const saved = store.saveSync(state);
        const result = await prepareRetry().catch(() => false);
        runRecord.recovering = false;
        if (closing || completed || runRecord.cancelled || activeRuns.get(lead.id) !== runRecord) return { interrupted: false };
        if (!saved || !result || state.execMode !== 'live-cli' || !state.leads.includes(lead) || !sameLeadRoute()) {
          const refusal = !saved ? 'Could not save the continuation' : !result ? 'Could not confirm CLI shutdown' : 'The lead route changed';
          await finishRefusedContinuation(cause, refusal);
          return { resumed: false };
        }
        if (cause === 'time_limit' && timeoutContinuations >= maxTimeoutContinuations()) return finishAtTimeLimit();
        if (cause === 'stall' && state.doctorPolicy?.resumeStalledLeads === false) {
          return interruptLead(lead, 'Lead Doctor stopped this silent turn', { cause });
        }

        if (isRemote) {
          turn.watchdog.remoteStopped = true;
          if (!store.saveSync(state)) {
            await finishRefusedContinuation(cause, 'Could not save the remote shutdown confirmation');
            return { resumed: false };
          }
        }
        previousText = assistantMsg.text;
        const bound = teloginsStore.pickCliAccount(provider, cliAccount?.id ?? null, computerId, {
          affinityId: cliAccount?.id, reserve: true,
        });
        if (!matchesWatchdogAccount(bound, cliAccount?.id ?? null)) {
          return continueAfterLostSubscription(provider, bound, cause);
        }
        if (cause === 'time_limit') armTurnLimit();
        const outcome = await launchAttempt({ ...bound, provider }, null, null, turn.session, null,
          { cause, threadId: acceptedThread });
        if (outcome?.handledBySubscription) return outcome;
        return { resumed: outcome === true };
      }

      async function prepareRetry() {
        runRecord.workerRunToken = null;
        approvalBroker.expireDriver(driver, 'turn-ended');
        for (const seg of turnMessages) {
          if (seg && seg !== assistantMsg) finalizeAssistantToolEvents(seg, false);
        }
        finalizeAssistantToolEvents(assistantMsg, false);
        checkpointProgress();
        const closed = await closeLeadDriver(runRecord);
        if (completed || runRecord.cancelled || closing) return false;
        if (!closed?.ok) throw new Error('The previous CLI could not be confirmed stopped.');
        if (isRemote && !['clean', 'not-started'].includes(closed?.remoteStop?.result)) {
          throw new Error('The previous remote process could not be confirmed stopped.');
        }
        return true;
      }

      function retrySubscriptionLimit(event, authFailure = null) {
        if (!canResume || (!authFailure && event.status !== 'limit_reached' && !event.limitReached)) return false;
        if (lead.cliSession?.provider === provider && lead.cliSession.accountId === (cliAccount?.id || null)) {
          delete lead.cliSession;
        }
        const info = reportSubscriptionFailure(teloginsStore, event, cliAccount, signInLabel, authFailure);
        syncProvidersFromTelogins();
        if (!authFailure) auditLimit(provider, info);
        if (cliAccount) triedAccountIds.add(cliAccount.id);
        subscriptionRetry = prepareRetry().then((ready) => {
          if (!ready) return;
          const next = pickContinuation();
          if (next.account) launchAttempt(next, { ...makeSubscriptionWait({ provider, limitInfo: info, resetsAt: info.resetsAt, attempted: true }), resetsAtText: info.resetsAtText });
          else return parkTurn(provider, info, next, true);
        }).catch((err) => finishOnce({ ok: false, text: scrubSecrets(err.message) }));
        return true;
      }

      // A temporary backend status ends the CLI's turn, but its saved conversation is intact. Continue that
      // same conversation once; a second failure is reported as the turn's result.
      function continueAfterProviderError(event) {
        if (providerErrorContinued || !canResume || !acceptedThread || event.status === 'completed') return false;
        const failure = transientProviderFailure(provider, event);
        if (!failure) return false;
        providerErrorContinued = turn.providerErrorRecoveryUsed = true;
        const note = `${attemptProv.name} returned a temporary error (${failure.reason}). Continuing the same conversation.`;
        assistantMsg.text = [assistantMsg.text, note].filter(Boolean).join('\n\n');
        workerObj.logs.push(`[live-cli] ${note}`);
        store.appendEvent({
          type: 'lead_provider_error_continued', leadId: lead.id, turnId: assistantMsg.id, provider, reason: failure.reason,
        });
        void resumeStoppedAttempt('provider_error')
          .catch((err) => finishRefusedContinuation('provider_error', scrubSecrets(err.message)));
        return true;
      }

      // Transient remote SSH disconnects / lease blips should reconnect and continue automatically
      // rather than immediately failing the turn or pausing an active /goal.
      function continueAfterConnectionLoss(eventOrErr, { hadWaitingApproval = false } = {}) {
        if (!isRemote || !canResume || completed || runRecord.cancelled || closing || hadWaitingApproval) return false;
        if (connectionLossRetries >= maxConnectionRetries) return false;
        const failure = isRetryableConnectionLoss(eventOrErr, { isRemote });
        if (!failure) return false;

        connectionLossRetries += 1;
        turn.connectionRecoveryAttempts = connectionLossRetries;
        const attempt = connectionLossRetries;
        const delayMs = connectionRetryDelays[Math.min(attempt - 1, connectionRetryDelays.length - 1)] ?? 2_000;
        const failedDriver = driver;
        const hadRemoteIdentity = Boolean(failedDriver?.getRemoteIdentity?.());
        const resumableThread = acceptedThread || recovery?.threadId || null;

        runRecord.recovering = true;
        attemptFinished = true;
        runRecord.workerRunToken = null;
        approvalBroker.expireDriver(failedDriver, 'turn-ended');
        for (const seg of turnMessages) {
          if (seg && seg !== assistantMsg) finalizeAssistantToolEvents(seg, false);
        }
        finalizeAssistantToolEvents(assistantMsg, false);
        checkpointProgress();

        assistantMsg.statusLine = `SSH connection to ${computerName} lost — reconnecting (attempt ${attempt}/${maxConnectionRetries})…`;
        workerObj.logs.push(`[live-cli] SSH connection lost (${failure.reason}); retrying attempt ${attempt}/${maxConnectionRetries} in ${Math.max(0, Math.round(delayMs / 1000))}s.`);
        store.appendEvent({
          type: 'lead_connection_lost_retrying',
          leadId: lead.id,
          turnId: assistantMsg.id,
          provider,
          computerId,
          attempt,
          maxAttempts: maxConnectionRetries,
          reason: failure.reason,
          disconnectCause: failure.disconnectCause,
        });
        broadcast('state');

        void (async () => {
          try {
            const waited = await waitRetryDelay(delayMs);
            if (!waited || closing || completed || runRecord.cancelled || activeRuns.get(lead.id) !== runRecord) return;

            const closed = await closeLeadDriver(runRecord);
            if (closing || completed || runRecord.cancelled || activeRuns.get(lead.id) !== runRecord) return;
            if (!closed?.ok) {
              runRecord.recovering = false;
              await finishRefusedContinuation('connection_lost', 'The previous CLI could not be confirmed stopped');
              return;
            }

            let stopResult = closed?.remoteStop?.result;
            const confirmStopOk = (res) => ['clean', 'not-started', 'not-ours'].includes(res)
              || (res === 'identity-unknown' && !hadRemoteIdentity && !resumableThread && runRecord.awaitingFirstOutput);

            if (!confirmStopOk(stopResult) && stopResult === 'could-not-check' && typeof failedDriver?.stopRemote === 'function') {
              const probeDelays = [delayMs, Math.min(Math.max(delayMs * 2, 10), 10_000), Math.min(Math.max(delayMs * 3, 20), 15_000)];
              for (const probeWait of probeDelays) {
                assistantMsg.statusLine = `Waiting for ${computerName} to reconnect before retrying (${attempt}/${maxConnectionRetries})…`;
                broadcast('state');
                const okWait = await waitRetryDelay(probeWait);
                if (!okWait || closing || completed || runRecord.cancelled || activeRuns.get(lead.id) !== runRecord) return;
                const retryStop = await failedDriver.stopRemote().catch(() => null);
                stopResult = retryStop?.result || stopResult;
                if (confirmStopOk(stopResult)) break;
              }
            }

            runRecord.recovering = false;
            if (closing || completed || runRecord.cancelled || activeRuns.get(lead.id) !== runRecord) return;
            if (!confirmStopOk(stopResult)) {
              await finishRefusedContinuation('connection_lost', `Could not confirm the previous process on ${computerName} stopped`);
              return;
            }
            if (state.execMode !== 'live-cli' || !state.leads.includes(lead) || !sameLeadRoute()) {
              await finishRefusedContinuation('connection_lost', 'The lead route changed');
              return;
            }

            if (resumableThread) {
              turn.watchdog = { cause: 'connection_lost', pending: true, remoteStopped: true, profileBinding: profileBinding(cliAccount), actPermission };
              runRecord.captureUsage?.();
              trimBoard();
              if (!store.saveSync(state)) {
                await finishRefusedContinuation('connection_lost', 'Could not save the reconnection continuation');
                return;
              }
              const note = `SSH connection to ${computerName} was interrupted; reconnected and continuing the same conversation (attempt ${attempt}/${maxConnectionRetries}).`;
              assistantMsg.text = [assistantMsg.text, note].filter(Boolean).join('\n\n');
              previousText = assistantMsg.text;
              const bound = teloginsStore.pickCliAccount(provider, cliAccount?.id ?? null, computerId, {
                affinityId: cliAccount?.id, reserve: true,
              });
              if (!matchesWatchdogAccount(bound, cliAccount?.id ?? null)) {
                await continueAfterLostSubscription(provider, bound, 'connection_lost');
                return;
              }
              await launchAttempt({ ...bound, provider }, null, null, turn.session, null, { cause: 'connection_lost', threadId: resumableThread });
            } else {
              await launchAttempt(picked, from, modelOverride, recoveredSession, replacementPrompt, null, recoveryHandoff);
            }
          } catch (err) {
            runRecord.recovering = false;
            if (!completed && !runRecord.cancelled && !closing) {
              await finishRefusedContinuation('connection_lost', scrubSecrets(err?.message || 'Reconnection failed'));
            }
          }
        })();
        return true;
      }

      function retryCodexFailure(event) {
        if (provider !== 'codex' || event.status === 'completed') return false;
        const failure = codexFailure(event) || codexFailure(lastCodexError);
        if (!failure) return false;
        if (failure.kind === 'needs-sign-in') return retrySubscriptionLimit(event, failure);
        if (capacityRetried) return false;
        capacityRetried = true;
        nextSubscriptionModel(driver, attemptProv.models, resolvedModel.id).then(async (next) => {
          if (completed || runRecord.cancelled || closing) return;
          if (!next || !await prepareRetry()) {
            finishOnce({ ok: false, text: failure.reason });
            return;
          }
          const route = teloginsStore.pickCliAccount(provider, cliAccount?.id || null, computerId);
          if ((cliAccount && route.account?.id !== cliAccount.id) || (!cliAccount && route.known)) {
            finishOnce({ ok: false, text: failure.reason });
            return;
          }
          assistantMsg.modelFailover = { provider, fromModel: resolvedModel.id, toModel: next.id, reason: failure.reason };
          workerObj.modelFailover = assistantMsg.modelFailover;
          workerObj.logs.push(`[model-capacity] Retrying on ${next.id} with the same subscription.`);
          store.appendEvent({ type: 'lead_model_failover', leadId: lead.id, replyId: assistantMsg.id, ...assistantMsg.modelFailover });
          launchAttempt({ provider, account: route.account }, null, next);
        }).catch((err) => finishOnce({ ok: false, text: scrubSecrets(err.message) }));
        return true;
      }

      assistantMsg.steps[1].status = 'done';
      assistantMsg.steps[2].status = 'running';
      // The status line says what the agent is doing right now, so a working lead never looks stalled.
      assistantMsg.statusLine = `Starting ${agentName}${isRemote ? ` on ${computerName}` : ''}…`;
      workerObj.logs.push(
        isRemote
          ? `[live-cli] Launching ${driverSpec.bin} on ${computerName} via SSH (${driverSpec.protocol}, BatchMode, scrubbed env)…`
          : `[live-cli] Launching ${driverSpec.bin || byoLocalUrl || localLlmUrl} via ${driverSpec.protocol} (shell=false, scrubbed env)…`
      );
      workerObj.logs.push(`[live-cli] Subscription: ${signInLabel}${priorThread ? ' · continuing this lead\'s conversation' : ' · new conversation'}`);
      saveState();
      broadcast('state');

      let stderrActivitySinceProgress = 0;
      driver.onEvent((ev) => {
        if (attemptFinished || completed || runRecord.cancelled || closing) return;
        const isHardNoise = ev.type === 'stderr' || (ev.type === 'notice' && ev.level === 'retry');
        const isStderrActivity = ev.type === 'activity' && ev.source === 'stderr';
        if (isStderrActivity) {
          // Allow at most one stderr progress tick after real output/tool activity so a single
          // genuine stderr progress line isn't misclassified, while continuous stderr chatter
          // can never indefinitely suppress stall detection.
          if (stderrActivitySinceProgress === 0) {
            stderrActivitySinceProgress = 1;
            runRecord.lastActivityAt = Date.now();
          }
        } else if (!isHardNoise) {
          stderrActivitySinceProgress = 0;
          runRecord.lastActivityAt = Date.now();
        }
        if (ev.type === 'usage' && runRecord.captureUsage()) checkpointProgress();
        if (isLeadModelOutput(ev)) {
          runRecord.awaitingFirstOutput = false;
          runRecord.providerWait = null;
        }
        trackLeadTools(runRecord.openTools, ev);
        if (ev.type === 'activity') return;
        if (ev.type === 'turn_accepted') {
          if (recovery && ev.threadId && String(ev.threadId) !== recovery.threadId) {
            attemptFinished = true;
            void finishRefusedContinuation(recovery.cause, 'The CLI did not reopen the saved session');
            return;
          }
          if (ev.threadId && scrubSecrets(String(ev.threadId)) === String(ev.threadId)) {
            acceptedThread = String(ev.threadId);
            const sessionMatchesLeadRoute = lead.provider === provider
              && !lead.customProviderId
              && (lead.computerId || LOCAL_COMPUTER_ID) === computerId
              && (!lead.accountId || lead.accountId === (cliAccount?.id || null));
            if (sessionMatchesLeadRoute) {
              lead.cliSessionId = ev.threadId;
              lead.threadId = ev.threadId;
            }
            if (canResume) {
              const nextSession = { computerId, provider, accountId: cliAccount?.id || null, cwd, threadId: String(ev.threadId) };
              if (sessionMatchesLeadRoute) lead.cliSession = nextSession;
              turn.session = { ...nextSession, modelId: resolvedModel.id, effort: eff, speedTier: cliSpeedTier };
              trimBoard();
              store.saveSync(state);
            }
          }
          workerObj.logs.push(`[live-cli] Session accepted (${scrubSecrets(String(ev.threadId || provider))})`);
          if (!runRecord.awaitingFirstOutput) assistantMsg.statusLine = `${agentName} is working…`;
        } else if (ev.type === 'thinking') {
          const nowMs = Date.now();
          let thinkText = typeof ev.text === 'string' ? ev.text : '';
          if (ev.block) {
            if (thinkingStreamed) thinkText = '';
            else if (thinkText && thinkingBreak && assistantMsg.thinking) thinkText = `\n\n${thinkText}`;
            thinkingStreamed = false;
            thinkingBreak = true;
          } else if (thinkText) {
            if (!thinkingStreamed && thinkingBreak && assistantMsg.thinking) thinkText = `\n\n${thinkText}`;
            thinkingStreamed = true;
            thinkingBreak = false;
          }
          if (thinkText && (assistantMsg.thinking || thinkText.trim())) {
            assistantMsg.thinking = scrubSecrets(assistantMsg.thinking + thinkText).slice(-MAX_THINKING_CHARS);
          }
          if (!assistantMsg.thinkingStartedAt) assistantMsg.thinkingStartedAt = nowMs;
          assistantMsg.thinkingSec = priorThinkingSec + Math.max(1, Math.round((nowMs - assistantMsg.thinkingStartedAt) / 1000));
          assistantMsg.statusLine = `${agentName} is thinking…`;
        } else if (ev.type === 'assistant_text_delta' && ev.text) {
          const cleanDelta = scrubSecrets(ev.text);
          if (provider === 'codex' && ev.itemId) {
            seenCodexItems.set(ev.itemId, (seenCodexItems.get(ev.itemId) || '') + cleanDelta);
          }
          if (steeredInAttempt) postSteerOutputSeen = true;
          responseAcc.pushDelta(cleanDelta, ev.itemId || null);
          streamedText = responseAcc.render();
          assistantMsg.text = [previousText, streamedText].filter(Boolean).join('\n\n');
          assistantMsg.statusLine = `${agentName} is writing…`;
        } else if (ev.type === 'assistant_text' && typeof ev.text === 'string') {
          let cleanEvText = scrubSecrets(ev.text);
          if (provider === 'codex') {
            if (Array.isArray(ev.codexAnswerItems)) {
              for (const it of ev.codexAnswerItems) {
                if (it && typeof it.id === 'string' && it.id.trim()) {
                  seenCodexItems.set(it.id.trim(), scrubSecrets(String(it.text ?? '')));
                }
              }
            } else if (ev.itemId) {
              seenCodexItems.set(ev.itemId, cleanEvText);
            }
          }
          if (steeredInAttempt) {
            if (ev.followUpPart && typeof ev.followUpText === 'string') {
              const combined = [scrubSecrets(ev.followUpCarry || ''), scrubSecrets(ev.followUpText)].filter(Boolean).join('\n\n');
              cleanEvText = stripCommittedSteerPrefix(combined, preSteerCommittedTexts, preSteerCommittedSegments);
              if (cleanEvText.trim()) postSteerOutputSeen = true;
              responseAcc.replaceAll(cleanEvText);
            } else if (provider === 'codex' && Array.isArray(ev.codexAnswerItems)) {
              const codexPostText = computeCodexPostSteerText(ev.codexAnswerItems, preSteerItemTexts);
              if (typeof codexPostText === 'string' && codexPostText.trim()) {
                postSteerOutputSeen = true;
                responseAcc.replaceAll(codexPostText);
              } else {
                cleanEvText = null;
              }
            } else if (ev.itemId && preSteerItemTexts.has(ev.itemId)) {
              const already = preSteerItemTexts.get(ev.itemId);
              if (cleanEvText === already || cleanEvText.trim() === already.trim()) {
                cleanEvText = null;
              } else if (cleanEvText.startsWith(already)) {
                cleanEvText = cleanEvText.slice(already.length);
                if (cleanEvText.trim()) {
                  postSteerOutputSeen = true;
                  responseAcc.setFullItem(cleanEvText, ev.itemId);
                } else {
                  cleanEvText = null;
                }
              } else {
                cleanEvText = null;
              }
            } else if (provider === 'claude' && !ev.itemId && !postSteerOutputSeen && responseAcc.segmentCount() === 0) {
              const stripped = stripCommittedSteerPrefix(cleanEvText, preSteerCommittedTexts, preSteerCommittedSegments);
              if (stripped !== cleanEvText) {
                if (stripped.trim()) {
                  postSteerOutputSeen = true;
                  responseAcc.setFullItem(stripped, null);
                } else {
                  cleanEvText = null;
                }
              } else {
                if (cleanEvText.trim()) postSteerOutputSeen = true;
                responseAcc.setFullItem(cleanEvText, null);
              }
            } else if (ev.authoritative) {
              if (cleanEvText.trim()) postSteerOutputSeen = true;
              responseAcc.replaceAll(cleanEvText);
            } else {
              if (cleanEvText.trim()) postSteerOutputSeen = true;
              responseAcc.setFullItem(cleanEvText, ev.itemId || null);
            }
          } else if (ev.authoritative) {
            responseAcc.replaceAll(cleanEvText);
          } else {
            responseAcc.setFullItem(cleanEvText, ev.itemId || null);
          }
          if (cleanEvText !== null) {
            streamedText = responseAcc.render();
            assistantMsg.text = [previousText, streamedText].filter(Boolean).join('\n\n');
          }
        } else if (ev.type === 'tool_call') {
          if (steeredInAttempt) postSteerOutputSeen = true;
          responseAcc.markToolBoundary();
          const rawTool = Array.isArray(ev.toolName) ? ev.toolName.join(' ') : String(ev.toolName || 'tool');
          const toolText = scrubSecrets(rawTool).replace(/\s+/g, ' ').trim() || 'tool';
          const toolName = toolText.slice(0, 120);
          workerObj.logs.push(`[tool] ${toolName}`);
          const kind = /^(edit|write|patch|apply_patch|file_?change)/i.test(toolName) ? 'edit' : 'tool';
          const inputSummary = summarizeToolInput(ev.input);
          toolEventSeq += 1;
          pushBoundedToolEvent(assistantMsg.toolEvents, {
            id: traceId(ev.callId || `tc_${toolEventSeq}`),
            kind,
            name: toolName,
            input: inputSummary,
            output: '',
            status: 'running',
            startedAt: Date.now(),
            durationMs: null,
            seg: responseSegmentNow(),
          });
          // The kept list is bounded; the count says how many calls the turn really made.
          assistantMsg.toolCallCount = (Number(assistantMsg.toolCallCount) || 0) + 1;
          assistantMsg.statusLine = `Running ${toolText.length > 72 ? `${toolText.slice(0, 71)}…` : toolText}`;
        } else if (ev.type === 'tool_result') {
          responseAcc.markToolBoundary();
          const targetId = ev.callId !== undefined && ev.callId !== null ? traceId(ev.callId) : null;
          const findRunningTool = (msg) => {
            const list = msg?.toolEvents;
            if (!Array.isArray(list) || !list.length) return null;
            if (targetId) return list.findLast((e) => e?.id === targetId && e.status === 'running') || null;
            for (let idx = list.length - 1; idx >= 0; idx -= 1) {
              const cand = list[idx];
              if (cand && cand.status === 'running' && (cand.kind === 'tool' || cand.kind === 'edit')) return cand;
            }
            for (let idx = list.length - 1; idx >= 0; idx -= 1) {
              const cand = list[idx];
              if (cand && cand.status === 'running' && cand.kind !== 'permission') return cand;
            }
            return null;
          };
          let entry = findRunningTool(assistantMsg);
          if (!entry && turnMessages.length > 1) {
            for (let mIdx = turnMessages.length - 1; mIdx >= 0 && !entry; mIdx -= 1) {
              const seg = turnMessages[mIdx];
              if (seg && seg !== assistantMsg) entry = findRunningTool(seg);
            }
          }
          if (entry) {
            entry.status = ev.ok === false ? 'error' : 'done';
            entry.durationMs = Math.max(0, Date.now() - (Number(entry.startedAt) || Date.now()));
            const rawOut = ev.output !== undefined && ev.output !== null
              ? (typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output))
              : '';
            entry.output = scrubSecrets(rawOut).slice(0, 600);
          }
          assistantMsg.statusLine = `${agentName} is working…`;
        } else if (ev.type === 'notice') {
          if (provider === 'codex' && ev.level === 'error') lastCodexError = ev;
          const noticeText = scrubSecrets(String(ev.text || '')).replace(/\s+/g, ' ').trim().slice(0, 240);
          if (noticeText) {
            workerObj.logs.push(`[${provider}] ${noticeText.slice(0, 200)}`);
            if (ev.level === 'retry') {
              const wait = runRecord.providerWait;
              if (wait) {
                wait.retryNotice = noticeText.slice(0, 110);
                wait.show(Math.max(0, Math.floor((Date.now() - wait.startedAt) / 1000)));
              } else if (!runRecord.awaitingFirstOutput) {
                assistantMsg.statusLine = `${agentName}: ${noticeText.length > 110 ? `${noticeText.slice(0, 109)}…` : noticeText}`;
              }
            }
            const lastEv = assistantMsg.toolEvents.length > 0 ? assistantMsg.toolEvents[assistantMsg.toolEvents.length - 1] : null;
            const lastBase = lastEv && lastEv.kind === 'notice'
              ? String(lastEv.input || '').replace(/\s+\(×\d+\)$/, '')
              : null;
            if (lastEv && lastEv.kind === 'notice' && lastEv.name === provider && lastBase === noticeText) {
              lastEv.count = (Number(lastEv.count) || 1) + 1;
              const suffix = ` (×${lastEv.count})`;
              lastEv.input = `${noticeText.slice(0, Math.max(0, 240 - suffix.length))}${suffix}`;
              lastEv.status = ev.level === 'error' ? 'error' : 'running';
            } else {
              toolEventSeq += 1;
              pushBoundedToolEvent(assistantMsg.toolEvents, {
                id: traceId(`nt_${toolEventSeq}`),
                kind: 'notice',
                name: provider,
                input: noticeText,
                output: '',
                status: ev.level === 'error' ? 'error' : 'running',
                startedAt: Date.now(),
                durationMs: null,
                seg: responseSegmentNow(),
              });
            }
          }
        } else if (ev.type === 'approval_request') {
          if (mode === 'ACT' && actPermission === 'ask') {
            approvalBroker.hold({
              lead, turnId: turn.id, messageId: assistantMsg.id, driver, event: ev,
              isCurrent: () => !closing && state.leads.includes(lead) && !runRecord.cancelled
                && !completed && !attemptFinished && runRecord.driver === driver,
              onWaiting(card) {
                runRecord.waitingApproval = card;
                lead.waitingForApproval = runRecord.waitingForApproval = Boolean(card);
                if (!card) {
                  for (const seg of turnMessages) {
                    if (seg && seg.waitingForApproval) seg.waitingForApproval = false;
                  }
                }
                assistantMsg.waitingForApproval = workerObj.waitingForApproval = Boolean(card);
                workerObj.statusLine = card ? WAITING_FOR_APPROVAL + card.summary : '';
                if (card) {
                  assistantMsg.statusLine = workerObj.statusLine;
                  runRecord.deadline.pause();
                } else if (!completed && !runRecord.cancelled && !attemptFinished) {
                  assistantMsg.statusLine = `${agentName} is working…`;
                  runRecord.lastActivityAt = Date.now();
                  runRecord.deadline.resume();
                }
              },
              onTimeout(card) {
                assistantMsg.approvalNotices ??= [];
                assistantMsg.approvalNotices.push(`Tool approval timed out and was denied by the hub: ${card.summary}`);
                workerObj.logs.push('[permission] Declined after the unattended approval timeout.');
              },
            });
          } else {
            const allow = mode === 'ACT';
            const summary = scrubSecrets(String(ev.summary || 'tool approval')).replace(/\s+/g, ' ').trim().slice(0, 120);
            toolEventSeq += 1;
            pushBoundedToolEvent(assistantMsg.toolEvents, {
              id: traceId(ev.approvalId || `ap_${toolEventSeq}`),
              kind: 'permission',
              name: summary || 'tool approval',
              input: allow ? 'allowed by ACT setting' : 'declined',
              output: '',
              status: allow ? 'done' : 'error',
              startedAt: Date.now(),
              durationMs: 0,
              seg: responseSegmentNow(),
            });
            workerObj.logs.push(`[permission] ${scrubSecrets(String(ev.summary || 'tool use')).slice(0, 160)} — ${allow ? 'allowed by this lead\'s ACT permission setting' : 'refused'}`);
            Promise.resolve(driver.answerApproval(ev.approvalId, allow ? 'approve' : 'deny')).catch(() => {});
          }
        } else if (ev.type === 'goal_updated') {
          const rawSt = ev.goal?.status || null;
          if (rawSt) observedProviderGoalStatus = rawSt;
          if (lead.goal && (!goalTurnMeta || lead.goal.id === goalTurnMeta.goalId)) {
            const mapped = normalizeProviderGoalStatus(provider, rawSt);
            if (mapped) lead.goal.status = mapped;
            if (ev.goal?.id) lead.goal.providerGoalId = String(ev.goal.id);
            lead.goal.updatedAt = nowIso();
          }
          workerObj.logs.push(`[goal] ${provider} goal_updated (${rawSt || 'active'})`);
        } else if (ev.type === 'goal_cleared') {
          observedProviderGoalStatus = 'cleared';
          workerObj.logs.push(`[goal] ${provider} goal_cleared`);
        } else if (ev.type === 'turn_completed') {
          if (attemptFinished || completed || runRecord.cancelled || closing) return;
          attemptFinished = true;
          const hadWaitingApproval = Boolean(runRecord.waitingApproval);
          runRecord.workerRunToken = null;
          approvalBroker.expireDriver(driver, 'turn-ended');
          runRecord.captureUsage();

          const refused = isProviderSafetyRefusal(ev) || ev.haltRetries === true;
          if (!refused && (
            retryCodexFailure(ev)
            || retrySubscriptionLimit(ev)
            || continueAfterProviderError(ev)
            || continueAfterConnectionLoss(ev, { hadWaitingApproval })
          )) return;

          // Model output in this attempt proves the saved conversation reopened; keep it for the next turn.
          // A remote SSH transport drop does not invalidate the saved conversation on the remote machine.
          if (ev.status !== 'completed' && ev.stopReason !== 'connection_lost' && priorThread && !streamedText && runRecord.awaitingFirstOutput) {
            delete lead.cliSession;
            workerObj.logs.push('[live-cli] The saved conversation could not be continued; the next turn starts a new one.');
          }
          const cleanFailMsg = ev.status !== 'completed' && !refused
            ? formatPlainCliError(codexFailure(ev)?.reason || ev.text, attemptProv.name, DRIVER_SPECS[provider]?.bin || '')
            : null;
          let rawBody;
          if (ev.status === 'completed' && steeredInAttempt) {
            if (ev.followUpPart && typeof ev.followUpText === 'string') {
              const combined = [scrubSecrets(ev.followUpCarry || ''), scrubSecrets(ev.followUpText)].filter(Boolean).join('\n\n');
              const effectiveFinal = stripCommittedSteerPrefix(combined, preSteerCommittedTexts, preSteerCommittedSegments);
              rawBody = responseAcc.reconcileFinal(effectiveFinal, { preserveEarlierSegments: true });
            } else if (provider === 'codex') {
              const payloadItems = Array.isArray(ev.payload?.turn?.items) && ev.payload.turn.items.some((i) => i?.type === 'agentMessage')
                ? ev.payload.turn.items
                : null;
              const codexItems = payloadItems || (Array.isArray(ev.codexAnswerItems) ? ev.codexAnswerItems : null);
              if (codexItems) {
                const codexPostText = computeCodexPostSteerText(codexItems, preSteerItemTexts);
                rawBody = typeof codexPostText === 'string'
                  ? responseAcc.reconcileFinal(scrubSecrets(codexPostText), { preserveEarlierSegments: false })
                  : streamedText;
              } else {
                rawBody = streamedText || '';
              }
            } else if (typeof ev.text === 'string') {
              const finalCandidate = (provider === 'claude' && !postSteerOutputSeen && responseAcc.segmentCount() === 0)
                ? stripCommittedSteerPrefix(scrubSecrets(ev.text), preSteerCommittedTexts, preSteerCommittedSegments)
                : scrubSecrets(ev.text);
              rawBody = responseAcc.reconcileFinal(finalCandidate, { preserveEarlierSegments: provider !== 'codex' });
            } else {
              rawBody = streamedText || '';
            }
          } else {
            rawBody = ev.status === 'completed' && typeof ev.text === 'string'
              ? responseAcc.reconcileFinal(scrubSecrets(ev.text), { preserveEarlierSegments: provider !== 'codex' })
              : (streamedText || cleanFailMsg || '');
          }
          const finalText = ev.status === 'completed' && !refused && failoverNotice
            ? `> ${failoverNotice.reasonKind === 'needs-sign-in'
              ? `Continued on **${failoverNotice.toAccountLabel}** after a subscription sign-in failure`
              : failoverNotice.reasonKind === 'subscription-unavailable'
              ? `Continued on **${failoverNotice.toAccountLabel}** because the configured subscription was unavailable`
              : failoverNotice.fromAccountLabel
              ? `Switched from **${failoverNotice.fromAccountLabel}** (subscription limit reached; resets ${failoverNotice.resetsAtText || failoverNotice.resetsAt || 'unknown'}) to **${failoverNotice.toAccountLabel}**`
              : `Resumed on **${failoverNotice.toAccountLabel}**`} · ${attemptProv.name}.\n\n${rawBody}`
            : (ev.status !== 'completed' && !refused && !streamedText
                ? `**Live CLI (${attemptProv.name}) failed:** ${cleanFailMsg}`
                : rawBody);
          const modelNotice = assistantMsg.modelFailover;
          const finishPayload = {
            ok: ev.status === 'completed' && !refused,
            refused,
            failover: failoverNotice,
            text: [previousText, modelNotice && ev.status === 'completed'
              ? `> Model at capacity: **${modelNotice.fromModel}** → **${modelNotice.toModel}**.\n\n${finalText}`
              : finalText].filter(Boolean).join('\n\n'),
            reason: ev.stopReason === 'cli_exited' ? 'cli_exited' : null,
            fallbackNote: ev.status !== 'completed' && !refused ? cleanFailMsg : null,
            errorCode: ev.status !== 'completed' && !refused ? 'cli_nonzero_exit' : null,
            providerGoalStatus: observedProviderGoalStatus,
          };
          if (isCodexNativeGoal && ev.status === 'completed' && !refused && !observedProviderGoalStatus && typeof driver.getThreadGoal === 'function') {
            Promise.resolve(driver.getThreadGoal())
              .then((res) => {
                if (res?.goal?.status) finishPayload.providerGoalStatus = res.goal.status;
              })
              .catch(() => {})
              .finally(() => finishOnce(finishPayload));
            return;
          }
          finishOnce(finishPayload);
          return;
        }
        if (runRecord.waitingApproval) assistantMsg.statusLine = WAITING_FOR_APPROVAL + runRecord.waitingApproval.summary;
        const now = Date.now();
        checkpointProgress();
        if (now - lastEmitAt > 120) {
          lastEmitAt = now;
          broadcast('state');
        }
      });

      return (async () => {
        try {
          await saveBeforeDispatch();
          if (attemptFinished || completed || runRecord.cancelled || closing) return;
          checkPlacement();
          if (runRecord.awaitingFirstOutput && !runRecord.providerWait) {
            const startWait = {
              provider,
              phase: 'starting',
              startedAt: Date.now(),
              show(elapsedSec) {
                const base = `Starting ${agentName}${isRemote ? ` on ${computerName}` : ''}`;
                assistantMsg.statusLine = elapsedSec > 0
                  ? `${base} — no reply yet (${formatProviderWaitDuration(elapsedSec)})`
                  : `${base}…`;
              },
              stop: handleProviderWaitTimeout,
            };
            runRecord.providerWait = startWait;
          }
          const overlayPromise = runtimeOverlay.active && !isPureNativePassThrough
            ? resolveRuntimeOverlayTurnAsync(runtimeOverlay, overlayTurnContext, { stateDir, accessPath }).catch(() => null)
            : Promise.resolve(null);
          await driver.startThread({ cwd, model: cliModelId });
          const overlayTurn = await overlayPromise;
          checkPlacement();
          if (attemptFinished || completed || runRecord.cancelled || closing) return;
          if (provider === 'codex' && lead.pendingGoalClear?.provider === 'codex'
            && (!lead.pendingGoalClear.threadId || lead.pendingGoalClear.threadId === lead.cliSession?.threadId)
            && typeof driver.clearThreadGoal === 'function') {
            await driver.clearThreadGoal({ origin: 'user' }).catch(() => null);
            delete lead.pendingGoalClear;
          }
          if (isCodexNativeGoal && goalTurnMeta?.codexAction === 'set' && !recovery && typeof driver.setThreadGoal === 'function') {
            const setRes = await driver.setThreadGoal({ objective: goalTurnMeta.objective, status: 'active', origin: 'user' }).catch(() => null);
            if (setRes?.goal?.status) observedProviderGoalStatus = setRes.goal.status;
            workerObj.logs.push(`[goal] Codex thread/goal/set (${setRes?.goal?.status || 'active'})`);
          }
          if (recovery?.cause === 'time_limit' && timeoutContinuations >= maxTimeoutContinuations()) {
            return finishAtTimeLimit();
          }
          const nextPrompt = recovery?.cause === 'time_limit'
            ? 'continue where you stopped; you hit the turn time limit'
            : recovery?.cause === 'provider_error'
              ? 'Continue from where you left off. The previous attempt was interrupted by a temporary provider error. Check the saved state before repeating any action.'
            : recovery?.cause === 'connection_lost'
              ? 'Continue from where you left off. The previous attempt was interrupted by a temporary SSH connection drop and has reconnected. Check the current workspace state before repeating any action.'
            : recovery ? 'Continue from where you left off. The previous attempt was interrupted by the stall watchdog. Check the saved state before repeating any action.'
              : replacementPrompt || attemptPrompt;
          if (recovery) {
            if (!sameLeadRoute() || state.execMode !== 'live-cli') {
              return finishRefusedContinuation(recovery.cause, 'The lead route changed');
            }
            const bound = teloginsStore.pickCliAccount(provider, cliAccount?.id ?? null, computerId);
            if (!matchesWatchdogAccount(bound, cliAccount?.id ?? null)) {
              attemptFinished = true;
              if (!await prepareRetry()) return false;
              return continueAfterLostSubscription(provider, bound, recovery.cause);
            }
            // Claim the continuation durably before sending. An ambiguous dispatch cannot be repeated at startup.
            turn.watchdog.pending = false;
            if (!store.saveSync(state)) {
              turn.watchdog.pending = true;
              return finishRefusedContinuation(recovery.cause, 'Could not save the continuation before sending');
            }
          }
          const vaultGuidance = vaultGuidanceForAttempt;
          const basePrompt = isPureNativePassThrough
            ? nativeInvocation.passThroughText
            : (isNativeGoalSlash ? nextPrompt : (vaultGuidance + nextPrompt + (turn.opts.signInHubCard ? '' : delegation.promptSuffix)));
          const finalPrompt = (!isPureNativePassThrough && !isNativeGoalSlash && overlayTurn)
            ? applyOverlayToPrompt(basePrompt, overlayTurn)
            : basePrompt;
          const sent = driver.sendTurn(finalPrompt, {
            model: cliModelId,
            ...(isPureNativePassThrough ? { nativeCommand: nativeInvocation } : {}),
          });
          if (recovery) {
            void sent.catch((err) => {
              if (!attemptFinished && !completed && !runRecord.cancelled && !closing) {
                attemptFinished = true;
                if (!retryCodexFailure(err) && !continueAfterConnectionLoss(err)) {
                  void finishRefusedContinuation(recovery.cause, scrubSecrets(err.message));
                }
              }
            });
            return true;
          }
          await sent;
        } catch (err) {
          if (attemptFinished || completed || runRecord.cancelled || closing) return;
          attemptFinished = true;
          runRecord.workerRunToken = null;
          if (priorThread && err?.code === 'CODEX_THREAD_RESUME_REJECTED') {
            // Restart and watchdog recoveries deserialize turn.session and lead.cliSession separately;
            // always clear the rejected thread ID from both before retrying or stopping.
            const current = lead.cliSession;
            if (current?.threadId === priorThread && current.provider === provider
              && (current.accountId || null) === (saved?.accountId || null) && current.cwd === cwd
              && (current.computerId || LOCAL_COMPUTER_ID) === computerId) delete lead.cliSession;
            if (turn.session?.threadId === priorThread) delete turn.session;
            if (lead.cliSessionId === priorThread) lead.cliSessionId = null;
            if (lead.threadId === priorThread) lead.threadId = null;
            if (!store.saveSync(state)) saveState();
            if (!replacedCodexThread) {
              replacedCodexThread = true;
              if (recovery) {
                if (!sameLeadRoute() || state.execMode !== 'live-cli') {
                  await finishRefusedContinuation(recovery.cause, 'The lead route changed');
                  return false;
                }
                if (turn.watchdog) {
                  turn.watchdog.pending = false;
                  if (!store.saveSync(state)) {
                    turn.watchdog.pending = true;
                    await finishRefusedContinuation(recovery.cause, 'Could not save the continuation before sending');
                    return false;
                  }
                }
              }
              const earlier = lead.messages.findIndex((message) => message.id === turn.userId);
              const recent = earlier < 0 ? [] : lead.messages.slice(0, earlier);
              const handoff = buildHandoffContext({ ...lead, messages: recent }, attemptProv.name, deliveryHandoffOptsFor(lead, provider));
              const recoveryPrefix = recovery?.cause === 'time_limit'
                ? 'Continue where you stopped; the previous attempt hit the turn time limit. Check the current workspace state before repeating any action.'
                : recovery?.cause === 'provider_error'
                  ? 'Continue from where you left off. The previous attempt ended with a temporary provider error. Check the current workspace state before repeating any action.'
                : recovery?.cause === 'connection_lost'
                  ? 'Continue from where you left off. The previous attempt was interrupted by a temporary SSH connection drop and has reconnected. Check the current workspace state before repeating any action.'
                  : recovery
                    ? 'Continue from where you left off. The previous attempt was interrupted by the stall watchdog. Check the current workspace state before repeating any action.'
                    : '';
              const baseContinuation = recoveryPrefix
                ? `${recoveryPrefix}\n\nOriginal request:\n${effectivePrompt}`
                : effectivePrompt;
              const prompt = handoff ? `${handoff}\n\n${promptHeading}:\n${baseContinuation}` : baseContinuation;
              assistantMsg.handoffInjected ||= Boolean(handoff);
              workerObj.logs.push('[live-cli] the saved conversation could not be resumed; continued in a new one');
              try {
                if (await prepareRetry()) {
                  launchAttempt(picked, from, modelOverride, null, prompt);
                  return recovery ? true : undefined;
                }
                return recovery ? false : undefined;
              } catch (error) {
                if (recovery) {
                  await finishRefusedContinuation(recovery.cause, scrubSecrets(error.message));
                  return false;
                }
                finishOnce({ ok: false, text: scrubSecrets(error.message) });
                return;
              }
            }
          }
          if (recovery) {
            if (!retryCodexFailure(err) && !continueAfterConnectionLoss(err)) {
              await finishRefusedContinuation(recovery.cause, scrubSecrets(err.message));
            }
            return false;
          }
          if (retryCodexFailure(err) || continueAfterConnectionLoss(err)) return;
          const cleanErr = formatPlainCliError(err, attemptProv.name, DRIVER_SPECS[provider]?.bin || '');
          finishOnce({
            ok: false,
            fallbackNote: `Live CLI launch failed: ${cleanErr}`,
            errorCode: 'cli_launch_failed',
            text: streamedText || `**Live CLI (${attemptProv.name}) failed:** ${cleanErr}`,
          });
        }
      })();
    };

    function auditLimit(provider, info) {
      syncProvidersFromTelogins();
      store.appendEvent({
        type: 'account_limited', leadId: lead.id, turnId: assistantMsg.id, provider, accountId: info.accountId,
        resetsAt: info.resetsAt, resetsAtText: info.resetsAtText,
      });
    }

    function describeUnavailableAccount(picked) {
      const limited = picked.limitedAccount || picked.soonestReset;
      return {
        accountId: limited?.id || null, accountLabel: limited?.label || null,
        resetsAt: limited?.limitedResetUnknown ? null : (limited?.limitedUntil || null),
        resetsAtText: limited?.limitedResetText || null,
        reason: picked.needsSignIn ? 'Subscription needs sign-in' : 'Subscription limit reached',
        reasonKind: picked.needsSignIn ? 'needs-sign-in' : 'subscription-limit',
      };
    }

    function profileBinding(account) {
      return crypto.createHash('sha256').update(account?.profileDir || '').digest('hex');
    }

    function matchesWatchdogAccount(route, accountId) {
      return (route.account?.id ?? null) === accountId && (route.account || !route.known)
        && turn.watchdog.profileBinding === profileBinding(route.account);
    }

    async function continueAfterLostSubscription(provider, bound, cause) {
      const unavailable = bound.limitedAccount || bound.allLimited || bound.needsSignIn;
      const info = unavailable ? describeUnavailableAccount(bound)
        : { reasonKind: 'subscription-unavailable', reason: 'Saved subscription unavailable' };
      const next = pickContinuation();
      if (next.account) {
        // Subscription failover owns the route and records its own continuation.
        turn.watchdog.pending = false;
        if (cause === 'time_limit') armTurnLimit();
        launchAttempt(next, makeSubscriptionWait({ provider, limitInfo: info, resetsAt: info.resetsAt, attempted: true }));
        return { handledBySubscription: true };
      }
      if (unavailable) {
        turn.watchdog.pending = false;
        await parkTurn(provider, info, next, true);
        return { handledBySubscription: true };
      }
      await finishRefusedContinuation(cause, 'Saved subscription became unavailable');
      return { resumed: false };
    }

    if (resume) {
      launchAttempt(resume.picked, resume.wait);
      return;
    }
    const recoveredSession = turn.attempt ? turn.session : null;
    if (turn.watchdog?.pending) {
      const { cause } = turn.watchdog;
      if (actPermission !== turn.watchdog.actPermission || !recoveredSession || recoveredSession.computerId !== computerId || recoveredSession.cwd !== cwd
        || !availableSubscriptionVendors(computerId).includes(recoveredSession.provider)) {
        return finishRefusedContinuation(cause, 'The saved session is unavailable on its original route');
      }
      if (cause === 'stall' && state.doctorPolicy?.resumeStalledLeads === false) {
        return interruptLead(lead, 'Lead Doctor stopped this silent turn', { cause });
      }
      const route = teloginsStore.pickCliAccount(recoveredSession.provider, recoveredSession.accountId, computerId, {
        affinityId: recoveredSession.accountId, reserve: true,
      });
      if (!matchesWatchdogAccount(route, recoveredSession.accountId)) {
        return continueAfterLostSubscription(recoveredSession.provider, route, cause);
      }
      return launchAttempt({ ...route, provider: recoveredSession.provider }, null, null, recoveredSession, null,
        { cause, threadId: recoveredSession.threadId });
    }
    const sessionMatchesCurrentLead = Boolean(
      recoveredSession
      && recoveredSession.computerId === computerId
      && recoveredSession.cwd === cwd
      && recoveredSession.provider === lead.provider
      && (!lead.accountId || lead.accountId === recoveredSession.accountId)
      && availableSubscriptionVendors(computerId).includes(recoveredSession.provider)
    );
    if (sessionMatchesCurrentLead) {
      const usable = teloginsStore.pickCliAccount(recoveredSession.provider, recoveredSession.accountId, computerId, {
        affinityId: recoveredSession.accountId, reserve: true,
      });
      if ((usable.account?.id ?? null) === recoveredSession.accountId && (usable.account || !usable.known)) {
        launchAttempt({ ...usable, provider: recoveredSession.provider }, null, null, recoveredSession);
        return;
      }
    }
    const recoveryHandoff = (recoveredSession && recoveredSession.computerId === computerId && recoveredSession.cwd === cwd)
      ? {
          fromProvider: recoveredSession.provider,
          fromLabel: instanceProviders[recoveredSession.provider]?.name || recoveredSession.provider,
        }
      : null;
    const picked = driverSpec?.bin
      ? teloginsStore.pickCliAccount(lead.provider, lead.accountId || null, computerId, {
          affinityId: leadAffinityAccountId(lead, computerId), reserve: true,
        })
      : { known: false, account: null };
    if (picked.limitedAccount || picked.allLimited || picked.needsSignIn) {
      const limitInfo = describeUnavailableAccount(picked);
      if (!picked.needsSignIn) auditLimit(lead.provider, limitInfo);
      const next = pickContinuation();
      if (next.account) launchAttempt(next, makeSubscriptionWait({ provider: lead.provider, limitInfo, resetsAt: limitInfo.resetsAt }));
      else parkTurn(lead.provider, limitInfo, next, false);
    } else if (picked.pinnedUnavailable || (picked.known && !picked.account)) {
      const next = pickContinuation();
      if (next.account) {
        const from = makeSubscriptionWait({ provider: lead.provider,
          limitInfo: { reasonKind: 'subscription-unavailable', reason: 'Configured subscription unavailable' } });
        launchAttempt(next, from);
        return;
      }
      finishOnce({
        ok: false,
        text: `**${prov.name}:** no selected subscription is enabled and available on **${computerName}**. Check TELogins or select another subscription.`,
      });
    } else {
      launchAttempt({ ...picked, provider: lead.provider }, null, null, null, null, null, recoveryHandoff);
    }
    };

    // Checkable live-turn offload placement via real hosted TECI API when enabled.
    const liveNativeSlash = Boolean(turn.opts?.nativeSlash || (promptText.startsWith('/') && parseNativeSlashInvocation(promptText)));
    const autoTeciTier = state.activationLayer?.preset === 'auto'
      ? apiClient.getAutoTeciThrottleTier(state.activationLayer)
      : 'full';
    const autoLiveOffloadPermitted = state.activationLayer?.preset !== 'auto'
      || autoTeciTier === 'full'
      || (autoTeciTier === 'strict-only' && (isSelfContainedSaverTask(promptText) || Boolean(isStructuredTeciEnvelope(promptText))));
    if (
      !liveNativeSlash
      && !turn.attempt && allowTeciChat && hostedTeciAllowed
      && autoLiveOffloadPermitted
      && lead.provider !== 'teci'
      && lead.provider !== 'ollama'
      && routing.eligibleForOffload === true
      && !routing.failClosed
    ) {
      const apiBase = normalizeTeciBaseUrl(teloginsStore.getApiUrl());
      const offloadRun = {
        leadId: lead.id,
        driver: null,
        timers: new Set(),
        releaseCli,
        workerObj,
        assistantMsg,
        cancelled: false,
        startedAt,
        lastActivityAt: startedAt,
        cancel: (reason) => interruptLead(lead, reason || 'Stopped hosted TECI offload'),
      };
      registerLeadRun(lead.id, offloadRun);
      workerObj.logs.push(`[offload] Requesting hosted TECI placement at ${apiBase}/place-worker…`);
      assistantMsg.statusLine = 'Checking hosted TECI API offload ($0 research preview)…';
      saveState();
      broadcast('state');

      (async () => {
        try {
          turn.externalApi = true;
          await saveBeforeDispatch();
          if (offloadRun.cancelled || closing) return;
          const placeRes = await apiClient.placeWorker({
            contract: {
              title: (routing.hostedPrompt || promptText).slice(0, 120),
              objective: routing.hostedPrompt || promptText,
              mode,
              touchedFiles: routing.preflight?.touchedFiles || [],
              checks: routing.preflight?.checks || [],
            },
            mode: policyMode === 'teci-api' ? 'teci-api' : 'auto',
            includePreview: true,
            maxTokens: 4096,
            timeoutMs: Math.min(60000, turnMs),
          });
          if (offloadRun.cancelled) return;
          offloadRun.releaseCli = null;
          clearLeadRun(lead.id, offloadRun);

          if (placeRes.ok && placeRes.offload && !placeRes.fallback && !placeRes.escalateFrontier && placeRes.output) {
            finalizeLive({
              ok: true,
              offloaded: true,
              teciUsage: placeRes.usage,
              text: placeRes.output,
              routeBadge: `TECI API ($0 Free Preview${placeRes.model ? ` · ${placeRes.model}` : ''})`,
              placementLabel: `Hosted TECI API (${apiBase})`,
              stepDetail: `${((placeRes.latencyMs || 0) / 1000).toFixed(2)}s · hosted TECI (${placeRes.usage?.total_tokens || 0} tok)`,
              taskClass: placeRes.taskClass || routing.taskClass,
              latencyMs: placeRes.latencyMs,
            });
            return;
          }

          if (placeRes.escalateFrontier) {
            noteTeciEscalation(placeRes.reason || 'escalate_frontier', workerObj);
            recordRealOffloadOutcome({
              lead,
              offloaded: false,
              fallback: true,
              taskClass: 'high-stakes',
              latencyMs: placeRes.latencyMs,
            });
            workerObj.logs.push(`[offload] Hosted TECI API escalated fail-closed (${placeRes.reason || 'escalate_frontier'}) — running on ${prov.name}.`);
          } else if (placeRes.fallback) {
            recordRealOffloadOutcome({
              lead,
              offloaded: false,
              fallback: true,
              taskClass: routing.taskClass,
              latencyMs: placeRes.latencyMs,
            });
            workerObj.logs.push(`[offload] Hosted TECI API fallback (${placeRes.reason || placeRes.httpStatus || 'unavailable'}) — continuing on local ${prov.name} ($0.00 saved).`);
          }
        } catch (err) {
          if (offloadRun.cancelled) return;
          offloadRun.releaseCli = null;
          clearLeadRun(lead.id, offloadRun);
          recordRealOffloadOutcome({ lead, offloaded: false, fallback: true, taskClass: routing.taskClass });
          workerObj.logs.push(`[offload] Hosted TECI API error (${scrubSecrets(err?.message || 'network_error')}) — continuing on local ${prov.name}.`);
        }
        if (offloadRun.cancelled) return;
        turn.externalApi = false;
        continueLocalOrRemoteCliTurn();
      })();
      return;
    }

    // Saver-Mode Direct Zero-Frontier Local-Assisted Offload (git diff summary, single-file AST
    // syntax/lint/symbol inspection, local config lint, pure repo location): strictly Ask-only &
    // never 2 messages in a row (`allowTeciChat`, D249); transparently falls through to frontier if declined.
    const fxProfile = getFxOffloadProfile(state.activationLayer?.preset);
    const isSaverPreset = fxProfile.preset === 'saver';
    const isLocalLeadComputer = (lead.computerId || LOCAL_COMPUTER_ID) === LOCAL_COMPUTER_ID;
    const preAssistAllowedByTx = isSaverPreset || autoTeciTier === 'full';
    const directSaverChatEligible = Boolean(
      !liveNativeSlash
      && !turn.attempt
      && allowTeciChat && hostedTeciAllowed && !routing.failClosed
      && isSaverPreset
      && isLocalLeadComputer
      && lead.provider !== 'teci'
      && lead.provider !== 'ollama'
    );
    const preAssistTeciPol = currentTeciNodesPolicy(state);
    const promptPreAssistEligible = Boolean(
      !liveNativeSlash
      && !turn.attempt
      && allowTeciAssist && hostedTeciAllowed
      && preAssistTeciPol.apiActive && preAssistTeciPol.effectiveNodes > 0
      && (fxProfile.enablePreLocalize || fxProfile.enablePreDigest || fxProfile.enablePreInspect)
      && preAssistAllowedByTx
      && lead.provider !== 'teci'
      && lead.provider !== 'ollama'
    );
    if (directSaverChatEligible) {
      const targetCwd = expandLocalPath(lead.workspace) || workspaceDir;
      const directJob = buildDirectSaverWorkspaceOffload(promptText, targetCwd);
      if (directJob) {
        (async () => {
          try {
            const dRes = await apiClient.placeWorker({
              contract: {
                title: directJob.title,
                objective: directJob.objective,
                mode: 'READ',
                touchedFiles: [],
                checks: ['preflight-0-open', 'read-only-guard'],
              },
              mode: 'teci-api',
              includePreview: true,
              maxTokens: 4096,
              timeoutMs: 12000,
            });
            if (closing) return;
            if (dRes.escalateFrontier) {
              noteTeciEscalation(dRes.reason || 'escalate_frontier', workerObj);
            }
            const formatted = (dRes.ok && dRes.offload && !dRes.fallback && !dRes.escalateFrontier && dRes.output)
              ? directJob.formatOutput(dRes.output)
              : '';
            if (formatted) {
              workerObj.logs.push(`[teci-saver] Handled ${directJob.kind} directly on $0 TECI API in ${Math.round(dRes.latencyMs || 0)}ms (0 frontier tokens burned) ✓`);
              finalizeLive({
                ok: true,
                offloaded: true,
                teciUsage: dRes.usage,
                text: formatted,
                routeBadge: `TECI Saver Direct (${directJob.kind} · $0)`,
                placementLabel: `Hosted TECI API (${normalizeTeciBaseUrl(teloginsStore.getApiUrl())})`,
                stepDetail: `${((dRes.latencyMs || 0) / 1000).toFixed(2)}s · TECI Saver direct (${dRes.usage?.total_tokens || 0} tok · 0 frontier)`,
                taskClass: directJob.taskClass,
                latencyMs: dRes.latencyMs,
              });
              return;
            }
          } catch { /* transparently fall through to frontier CLI */ }
          if (!closing) continueLocalOrRemoteCliTurn();
        })();
        return;
      }
    }

    // Automatic Pre-Turn TECI Pipeline (works on BOTH local AND remote connected workstations!):
    //   - local leads: Workspace Context Localization + Embedded/Dirty Diff/Traceback/Test-Log/Diag Pre-Digest
    //                  + Quota-Saver Single-File AST/Config Pre-Inspect + Effort Cascade Router
    //   - remote leads: Embedded Diff/Traceback/Test-Log/Diag Pre-Digest + Effort Cascade Router (zero SSH overhead!)
    // Strictly read-only, secret-scrubbed, parallel, and fail-open (<=8.5s).
    if (promptPreAssistEligible) {
      const preAssistConcurrency = Math.max(1, preAssistTeciPol.effectiveNodes || 1);
      const targetCwd = isLocalLeadComputer ? (expandLocalPath(lead.workspace) || workspaceDir) : null;
      const locPkg = (targetCwd && fxProfile.enablePreLocalize)
        ? buildPreTurnLocalizationEnvelope(promptText, targetCwd, { preset: fxProfile.preset })
        : null;
      const digestReq = fxProfile.enablePreDigest
        ? buildPreTurnDigestRequest(promptText, targetCwd, { includeDirtyGitDiff: Boolean(targetCwd && isSaverPreset), preset: fxProfile.preset })
        : null;
      const inspectReqs = (targetCwd && fxProfile.enablePreInspect)
        ? buildPreTurnInspectRequests(promptText, targetCwd, {
            maxFiles: Math.min(isSaverPreset ? 3 : 1, preAssistConcurrency),
            knownFiles: locPkg?.files || null,
            preset: fxProfile.preset,
          })
        : [];
      const routeEffortEnv = fxProfile.enableRouteEffort
        ? buildPreTurnRouteEffortEnvelope(promptText)
        : null;
      const workerResultDigestEligible = Boolean(
        turn.opts?.workerResult
        && (isSaverPreset || lead.provider === 'te')
        && effectivePrompt.length >= 2400
      );
      if (locPkg || digestReq || inspectReqs.length > 0 || routeEffortEnv || workerResultDigestEligible) {
        const preAssistTimeout = fxProfile.preAssistTimeoutMs || 8000;
        const rawBasePrompt = effectivePrompt;
        (async () => {
          let updatedMetrics = false;
          let digestedBasePrompt = null;
          const promptAddons = [];
          const jobFns = [];
          if (locPkg) {
            jobFns.push(async () => {
              try {
                const locRes = await apiClient.placeWorker({
                  contract: {
                    title: 'TECI Pre-Turn Context Localization',
                    objective: locPkg.envelope,
                    mode: 'READ',
                    touchedFiles: [],
                    checks: ['preflight-0-open', 'read-only-guard'],
                  },
                  mode: 'teci-api',
                  includePreview: true,
                  maxTokens: 4096,
                  timeoutMs: preAssistTimeout,
                });
                if (closing) return;
                if (locRes.ok && locRes.offload && !locRes.fallback && !locRes.escalateFrontier && locRes.output) {
                  const hint = formatLocalizationHint(locRes.output, {
                    scannedFiles: locPkg.scannedFiles,
                    latencyMs: locRes.latencyMs,
                  });
                  if (hint) {
                    promptAddons.push(hint);
                    recordRealOffloadOutcome({
                      lead,
                      offloaded: true,
                      fallback: false,
                      isAssist: true,
                      teciUsage: locRes.usage,
                      taskClass: 'summarize',
                      latencyMs: locRes.latencyMs,
                    });
                    workerObj.logs.push(`[teci-assist] Pre-localized ${locPkg.scannedFiles} workspace files in ${Math.round(locRes.latencyMs || 0)}ms (${locRes.usage?.total_tokens || 0} tok offloaded) ✓`);
                    updatedMetrics = true;
                  }
                } else {
                  if (locRes.escalateFrontier) noteTeciEscalation(locRes.reason || 'escalate_frontier', workerObj);
                  workerObj.logs.push(`[teci-assist] Pre-localization skipped (${locRes.reason || locRes.httpStatus || 'fallback'}) — continuing cleanly on frontier CLI.`);
                }
              } catch (err) {
                workerObj.logs.push(`[teci-assist] Pre-localization fail-open (${scrubSecrets(err?.message || 'timeout')}) — continuing on frontier CLI.`);
              }
            });
          }
          if (digestReq) {
            jobFns.push(async () => {
              try {
                const digRes = await apiClient.placeWorker({
                  contract: {
                    title: `TECI Pre-Turn Digest (${digestReq.kind})`,
                    objective: digestReq.objective,
                    mode: 'READ',
                    touchedFiles: [],
                    checks: ['preflight-0-open', 'read-only-guard'],
                  },
                  mode: 'teci-api',
                  includePreview: true,
                  maxTokens: 4096,
                  timeoutMs: preAssistTimeout,
                });
                if (closing) return;
                if (digRes.ok && digRes.offload && !digRes.fallback && !digRes.escalateFrontier && digRes.output) {
                  const dHint = formatPreDigestHint(digRes.output, {
                    kind: digestReq.kind,
                    latencyMs: digRes.latencyMs,
                  });
                  if (dHint) {
                    promptAddons.push(dHint);
                    recordRealOffloadOutcome({
                      lead,
                      offloaded: true,
                      fallback: false,
                      isAssist: true,
                      teciUsage: digRes.usage,
                      taskClass: digestReq.taskClass || 'summarize',
                      latencyMs: digRes.latencyMs,
                    });
                    workerObj.logs.push(`[teci-assist] Pre-digested ${digestReq.kind} (${digestReq.sourceChars} chars) in ${Math.round(digRes.latencyMs || 0)}ms (${digRes.usage?.total_tokens || 0} tok offloaded) ✓`);
                    updatedMetrics = true;
                  }
                } else if (digRes.escalateFrontier) {
                  noteTeciEscalation(digRes.reason || 'escalate_frontier', workerObj);
                }
              } catch { /* fail-open cleanly */ }
            });
          }
          for (const inspectReq of inspectReqs) {
            jobFns.push(async () => {
              try {
                const inspRes = await apiClient.placeWorker({
                  contract: {
                    title: `TECI Pre-Turn Inspect (${inspectReq.kind})`,
                    objective: inspectReq.objective,
                    mode: 'READ',
                    touchedFiles: [],
                    checks: ['preflight-0-open', 'read-only-guard'],
                  },
                  mode: 'teci-api',
                  includePreview: true,
                  maxTokens: 2048,
                  timeoutMs: preAssistTimeout,
                });
                if (closing) return;
                if (inspRes.ok && inspRes.offload && !inspRes.fallback && !inspRes.escalateFrontier && inspRes.output) {
                  const iHint = formatPreInspectHint(inspRes.output, {
                    file: inspectReq.file,
                    kind: inspectReq.kind,
                    latencyMs: inspRes.latencyMs,
                  });
                  if (iHint) {
                    promptAddons.push(iHint);
                    recordRealOffloadOutcome({
                      lead,
                      offloaded: true,
                      fallback: false,
                      isAssist: true,
                      teciUsage: inspRes.usage,
                      taskClass: inspectReq.taskClass || 'code-micro',
                      latencyMs: inspRes.latencyMs,
                    });
                    workerObj.logs.push(`[teci-saver] Pre-inspected ${inspectReq.file} (${inspectReq.kind}) in ${Math.round(inspRes.latencyMs || 0)}ms (${inspRes.usage?.total_tokens || 0} tok offloaded) ✓`);
                    updatedMetrics = true;
                  }
                } else if (inspRes.escalateFrontier) {
                  noteTeciEscalation(inspRes.reason || 'escalate_frontier', workerObj);
                }
              } catch { /* fail-open cleanly */ }
            });
          }
          if (routeEffortEnv) {
            jobFns.push(async () => {
              try {
                const effRes = await apiClient.placeWorker({
                  contract: {
                    title: 'TECI Saver Effort Cascade Router',
                    objective: routeEffortEnv,
                    mode: 'READ',
                    touchedFiles: [],
                    checks: ['preflight-0-open', 'read-only-guard'],
                  },
                  mode: 'teci-api',
                  includePreview: true,
                  maxTokens: 2048,
                  timeoutMs: 6000,
                });
                if (closing) return;
                if (effRes.ok && effRes.offload && !effRes.fallback && !effRes.escalateFrontier && effRes.output) {
                  const parsedEff = parseRouteEffortHint(effRes.output);
                  if (parsedEff) {
                    promptAddons.push(parsedEff.hint);
                    const canTrimEffort = Boolean(
                      parsedEff.suggestedCliEffort
                      && (isSaverPreset || lead.provider === 'te' || String(effort || '').toLowerCase() === 'auto')
                      && !['max', 'ultra', 'unlimited'].includes(String(effort || '').toLowerCase())
                      && String(effort || '').toLowerCase() !== parsedEff.suggestedCliEffort
                    );
                    if (canTrimEffort) {
                      effort = parsedEff.suggestedCliEffort;
                    }
                    recordRealOffloadOutcome({
                      lead,
                      offloaded: true,
                      fallback: false,
                      isAssist: true,
                      effortDowngraded: canTrimEffort,
                      teciUsage: effRes.usage,
                      taskClass: 'triage',
                      latencyMs: effRes.latencyMs,
                    });
                    workerObj.logs.push(`[teci-saver] Effort router (${parsedEff.domain} -> ${parsedEff.tier}${canTrimEffort ? `, effort=${effort}` : ''}) in ${Math.round(effRes.latencyMs || 0)}ms (${effRes.usage?.total_tokens || 0} tok) ✓`);
                    updatedMetrics = true;
                  }
                } else if (effRes.escalateFrontier) {
                  noteTeciEscalation(effRes.reason || 'escalate_frontier', workerObj);
                }
              } catch { /* fail-open cleanly */ }
            });
          }
          if (workerResultDigestEligible) {
            jobFns.push(async () => {
              try {
                const teciPolNow = currentTeciNodesPolicy(state);
                const wr = turn.opts.workerResult;
                const dOut = await digestContextWithTeci({
                  content: rawBasePrompt,
                  kind: 'auto',
                  query: `Summarize worker ${wr?.name || 'worker'} output, key findings, errors, and next action`,
                  label: wr?.name || wr?.workerId || 'worker-result',
                  pointer: wr?.resultCommand || '',
                  minChars: 2400,
                  teciApiEnabled: teciPolNow.apiActive,
                  teciNodes: teciPolNow.effectiveNodes,
                  activationPreset: state.activationLayer?.preset || 'auto',
                  policyMode: state.offloadPolicy?.mode || 'auto',
                  riskContext: state.activationLayer?.riskContext || 'standard',
                  isTesiWorkflow: lead.provider === 'te',
                  apiClient,
                  fleetBudget,
                  recordRealOffloadOutcome,
                  lead,
                  timeoutMs: preAssistTimeout,
                });
                if (!closing && dOut.digested && dOut.content) {
                  digestedBasePrompt = dOut.content;
                  workerObj.logs.push(`[teci-digest] Compressed worker result (${dOut.originalTokens} -> ${dOut.compressedTokens} tok, saved ${dOut.tokensSaved} frontier input tok, ${dOut.compressionRatio}x) ✓`);
                  updatedMetrics = true;
                }
              } catch { /* fail-open cleanly to raw worker result */ }
            });
          }
          // Enforce D275 global TECI node concurrency cap across all parallel pre-turn assist calls.
          let nextJobIdx = 0;
          const workerCount = Math.min(preAssistConcurrency, jobFns.length);
          await Promise.allSettled(Array.from({ length: workerCount }, async () => {
            while (nextJobIdx < jobFns.length && !closing) {
              const fn = jobFns[nextJobIdx];
              nextJobIdx += 1;
              await fn();
            }
          }));
          if (digestedBasePrompt !== null || promptAddons.length > 0) {
            effectivePrompt = `${digestedBasePrompt ?? rawBasePrompt}${promptAddons.join('')}`;
          }
          if (updatedMetrics && !closing) {
            saveState();
            broadcast('state');
          }
          if (!closing) continueLocalOrRemoteCliTurn();
        })();
        return;
      }
    }

    continueLocalOrRemoteCliTurn();
  }

  function teciChatAllowed(lead, mode) {
    if (mode !== 'READ') return false;
    // Explicit TECI lead: answer every Ask turn. Keep D249 never-two-in-a-row
    // alternation strictly for automatic TECI chat offload on frontier leads.
    if (lead?.provider === 'teci') return true;
    const previous = lead.messages.findLast(message =>
      message.role === 'assistant' && !message.streaming && message.text?.trim()
      && message.contract && !message.turnStatus && message.answerSource !== 'none');
    if (!previous) return true;
    if (previous.answerSource) return previous.answerSource !== 'teci';
    // Receipts from older hubs record the actual answering service in placement.
    return previous.provider !== 'teci' && !/^Hosted TECI API\b/i.test(previous.contract.placement);
  }

  function leadTurnRouting(promptText, mode, apiStatus, touchedFiles, allowTeciChat) {
    return classifyTaskPlacement(promptText, {
      preset: state.activationLayer?.preset,
      mode,
      policyMode: state.offloadPolicy.mode,
      teciApiEnabled: allowTeciChat && teloginsStore.isTeciApiEnabled(),
      apiStatus,
      touchedFiles,
      frontierAvgPerMillionUsd: state.offloadPolicy.frontierAvgPerMillionUsd,
      apiPricePerMillionUsd: state.offloadPolicy.apiPricePerMillionUsd,
    });
  }

  function availableSubscriptionVendors(computerId) {
    return subscriptionVendors((provider) => computersStore.cliInstalled(computerId, DRIVER_SPECS[provider].bin,
      (bin) => detectCli(bin).installed) === true);
  }

  function pickParkedSubscription(wait) {
    if (wait.computerId === LOCAL_COMPUTER_ID && wait.workspace && !expandLocalPath(wait.workspace)) return null;
    const providers = availableSubscriptionVendors(wait.computerId);
    const picked = teloginsStore.subscriptionContinuation(wait.computerId, {
      provider: wait.provider, providers, probeUnknown: Date.parse(wait.retryAt) <= Date.now(),
    });
    if (picked.account) return picked;
    if (wait.allowDefault && providers.includes(wait.fromProvider)
      && Date.parse(wait.resetsAt || wait.retryAt) <= Date.now()
      && !teloginsStore.pickCliAccount(wait.fromProvider, null, wait.computerId).known) {
      return { provider: wait.fromProvider, account: null };
    }
    return null;
  }

  function deliveryHandoffOptsFor(lead, providerOverride = null) {
    const effProvider = providerOverride || lead?.provider;
    if (effProvider === 'custom') {
      const cp = teloginsStore.getPublicCustomProviders().find((c) => c.id === lead?.customProviderId);
      if (cp?.protocol === 'cli') return CUSTOM_CLI_HANDOFF_OPTS;
    }
    return DELIVERY_HANDOFF_OPTS;
  }

  // A switch, fork, or resume hands off the full conversation as it stands when the next turn starts,
  // while lead.pendingHandoffContext stays compact for /api/state and PATCH responses.
  function pendingHandoffFor(lead, { providerOverride = null } = {}) {
    if (typeof lead.pendingHandoffContext !== 'string' && typeof lead.pendingHandoffFrom !== 'string') return null;
    const fresh = typeof lead.pendingHandoffFrom === 'string'
      ? buildHandoffContext(lead, lead.pendingHandoffFrom, deliveryHandoffOptsFor(lead, providerOverride))
      : null;
    return (fresh || (typeof lead.pendingHandoffContext === 'string' ? lead.pendingHandoffContext : '')).trim() || null;
  }

  function stageLeadTurn(lead, promptText, opts = {}, retainedTurn = null, picked = null, releaseCli = null, spillTarget = null) {
    if (closing) throw new Error('The hub is shutting down.');
    if (leadIsBusy(lead)) throw new Error(`Lead ${lead.id} already has an active turn`);
    const wait = retainedTurn?.wait;
    const mode = opts.mode || lead.mode || 'ACT';
    const prov = getLeadProviderMeta(lead);
    const resolvedModel = lead.provider === 'custom'
      ? {
          id: (typeof opts.model === 'string' && opts.model.trim()) ? opts.model.trim() : (lead.model || prov.model),
          label: (typeof opts.model === 'string' && opts.model.trim()) ? opts.model.trim() : (lead.modelLabel || lead.model || prov.model),
          short: shortenModelLabel((typeof opts.model === 'string' && opts.model.trim()) ? opts.model.trim() : (lead.model || prov.model), prov.name),
        }
      : resolveModel(lead.provider, opts.model || lead.model);
    const effort = lead.provider === 'custom'
      ? (opts.effort || lead.effort || 'high')
      : effectiveEffort(resolvedModel, opts.effort ?? lead.effort);
    const speedTier = lead.provider === 'custom' ? 'standard' : effectiveSpeedTier(resolvedModel, opts.savedSpeedTier || lead.speedTier);
    const stagedNative = (!opts.goalTurn && !opts.signInWorkflowPrompt && (opts.nativeSlash || promptText.startsWith('/')))
      ? nativeCommands.resolveForProvider(lead.provider, promptText)
      : null;
    const isStagedNativeSlash = Boolean(stagedNative && !stagedNative.empty && NATIVE_CLI_PROVIDERS.includes(lead.provider));
    const restartPreSessionSwitch = Boolean(
      retainedTurn?.attempt && !retainedTurn?.session
      && retainedTurn?.route?.provider && retainedTurn.route.provider !== lead.provider
    );
    const handoffContext = ((retainedTurn?.attempt && !restartPreSessionSwitch) || isStagedNativeSlash || opts.goalTurn?.nativeSlash)
      ? null
      : pendingHandoffFor(lead);
    const unreadBoard = (!retainedTurn?.attempt && !isStagedNativeSlash && !opts.goalTurn?.nativeSlash && !opts.signInWorkflowPrompt && !opts.browserSignIn)
      ? collectUnreadBoardPosts(lead, state.board)
      : { entries: [], text: null, newestId: null, newestAt: null, count: 0 };
    const promptHeading = opts.workerResult ? 'Current worker result' : 'Current operator message';
    const promptBase = typeof opts.promptOverride === 'string' && opts.promptOverride.trim()
      ? opts.promptOverride
      : promptText;
    const contextPrefix = [handoffContext, unreadBoard.text].filter(Boolean).join('\n\n');
    const originalPrompt = (!restartPreSessionSwitch && retainedTurn?.effectivePrompt) || (isStagedNativeSlash
      ? stagedNative.passThroughText
      : (contextPrefix ? `${contextPrefix}\n\n${promptHeading}:\n${promptBase}` : promptBase));
    const effectivePrompt = retainedTurn?.attempt ? recoveryPrompt(originalPrompt) : originalPrompt;
    if (unreadBoard.count > 0) {
      markBoardPostsSeen(lead, unreadBoard);
    }

    const savedUser = retainedTurn && lead.messages.find((message) => message.id === retainedTurn.userId);
    const userMsg = savedUser ? { ...savedUser, text: promptText } : {
      id: retainedTurn?.userId || `m_${crypto.randomBytes(4).toString('hex')}`,
      role: opts.messageRole || (opts.workerResult ? 'system' : 'user'),
      workspaceId: lead.workspaceId || null,
      ...(opts.workerResult ? { kind: 'worker-result', workerResult: opts.workerResult } : (opts.messageKind ? { kind: opts.messageKind } : {})),
      at: retainedTurn?.at || nowIso(),
      mode,
      effort: speedTier === 'standard' ? (effort || null) : `${effort || 'default'} · ${speedTier}`,
      speedTier,
      parallelism: lead.parallelism || 'auto',
      text: promptText,
      ...(opts.forcedSteer ? { steering: 'steered' } : {}),
      ...(opts.messageLabel ? { provider: lead.provider, providerLabel: opts.messageLabel } : {}),
      ...(retainedTurn ? { queueId: retainedTurn.id } : {}),
    };
    const turn = {
      id: retainedTurn?.id || `q_${crypto.randomUUID()}`,
      userId: userMsg.id,
      prompt: promptText,
      ...(originalPrompt !== promptText ? { effectivePrompt: originalPrompt } : {}),
      opts: {
        mode,
        model: resolvedModel.id,
        effort,
        savedSpeedTier: speedTier,
        autoRoutedFrom: opts.autoRoutedFrom || null,
        autoRouteReason: opts.autoRouteReason || null,
        touchedFiles: Array.isArray(opts.touchedFiles) ? opts.touchedFiles.filter((file) => typeof file === 'string') : [],
        ...(isStagedNativeSlash || opts.nativeSlash ? { nativeSlash: true } : {}),
        ...(opts.workerResult ? { workerResult: opts.workerResult } : {}),
        ...(opts.goalTurn ? { goalTurn: opts.goalTurn } : {}),
        ...(opts.loopRun ? { loopRun: opts.loopRun } : {}),
        ...(opts.schedulerRun ? { schedulerRun: opts.schedulerRun } : {}),
        ...(opts.promptOverride ? { promptOverride: opts.promptOverride } : {}),
        ...(opts.signInWorkflowPrompt ? { signInWorkflowPrompt: true } : {}),
        ...(opts.signInWorkflowPrompt && opts.signInHubCard ? { signInHubCard: true } : {}),
        ...(opts.formCompletionWorkflow ? { formCompletionWorkflow: true,
          ...(opts.formCompletionSourceId ? { formCompletionSourceId: opts.formCompletionSourceId } : {}) } : {}),
        ...(opts.browserSignIn ? { browserSignIn: opts.browserSignIn } : {}),
        ...(opts.localWebsiteTask ? { localWebsiteTask: true } : {}),
        ...(opts.messageRole ? { messageRole: opts.messageRole } : {}),
        ...(opts.messageKind ? { messageKind: opts.messageKind } : {}),
        ...(opts.forcedSteer ? { forcedSteer: true } : {}),
        ...(opts.messageLabel ? { messageLabel: opts.messageLabel } : {}),
        ...(opts.twinRun ? { twinRun: opts.twinRun } : {}),
        ...(Number.isSafeInteger(opts.reachRail) && opts.reachRail > 0 ? { reachRail: opts.reachRail } : {}),
        ...(typeof opts.reachRequest === 'string' && opts.reachRequest ? { reachRequest: opts.reachRequest.slice(0, 100_000) } : {}),
      },
      route: leadTurnRoute(lead),
      execMode: state.execMode,
      ...(state.execMode === 'preview' ? { simulated: true } : {}),
      externalApi: state.execMode === 'live-cli' && lead.provider === 'custom' && !prov.protocol.startsWith('cli:'),
      attempt: retainedTurn?.attempt || 0,
      ...(retainedTurn?.session ? { session: retainedTurn.session } : {}),
      ...(retainedTurn?.watchdog ? { watchdog: retainedTurn.watchdog } : {}),
      ...(retainedTurn?.stallRecoveryUsed ? { stallRecoveryUsed: true } : {}),
      ...(retainedTurn?.providerErrorRecoveryUsed ? { providerErrorRecoveryUsed: true } : {}),
      ...(retainedTurn?.connectionRecoveryAttempts ? { connectionRecoveryAttempts: retainedTurn.connectionRecoveryAttempts } : {}),
      at: retainedTurn?.at || nowIso(),
    };


    const apiStatus = apiClient.getApiStatus();
    const touchedFiles = Array.isArray(opts.touchedFiles) ? opts.touchedFiles : [];
    // Sign-in and scheduled/goal work never reaches the hosted TECI chat shortcut (goes to the real lead).
    const allowTeciChat = !turn.opts.browserSignIn && !turn.opts.localWebsiteTask && !turn.opts.signInWorkflowPrompt &&
      !turn.opts.schedulerRun && teciChatAllowed(lead, mode);
    const routing = leadTurnRouting(promptText, mode, apiStatus, touchedFiles, allowTeciChat);

    const workerId = wait?.workerId || `w_${crypto.randomBytes(3).toString('hex')}`;
    const waitingWorker = wait && lead.workers.find((worker) => worker.id === workerId);
    const txPreset = state.activationLayer?.preset || 'auto';
    const txRisk = state.activationLayer?.riskContext || 'standard';
    const directCustomLive = state.execMode === 'live-cli' && lead.provider === 'custom';
    const execStepLabel = (routing.offloaded && !directCustomLive)
      ? `Execute ${routing.nodes}n Verifier Tree`
      : `Execute on ${prov.name}`;

    const initialLogs = [
      `[preflight] f(x) contract validated: ${routing.preflight.openPoints.length} open · ${routing.preflight.compactBytes} B`,
      `[t(x)] Evaluating activation gate (preset=${txPreset}, risk=${txRisk})…`,
    ];
    if (opts.autoRouteReason) {
      initialLogs.push(`[auto-route] ${opts.autoRouteReason}`);
    }
    if (handoffContext) {
      initialLogs.push(`[handoff] Injected prior conversation context (${handoffContext.length} chars) into ${prov.name}`);
    }
    if (unreadBoard.count > 0) {
      initialLogs.push(`[board] Injected ${unreadBoard.count} unread Shared Board update${unreadBoard.count === 1 ? '' : 's'} into ${lead.name}`);
    }
    if (spillTarget) {
      initialLogs.push(`[spillover] ${displayComputerName(spillTarget.fromComputerId)} held on ${spillTarget.fromCode}; running turn on ${spillTarget.computerName} (${spillTarget.folder}).`);
    }

    const leadCompId = spillTarget?.computerId || lead.computerId || LOCAL_COMPUTER_ID;
    const workerObj = {
      id: workerId,
      name: (routing.offloaded && !directCustomLive) ? `teci-${routing.taskClass}` : `frontier-${lead.provider}`,
      role: (routing.offloaded && !directCustomLive) ? `Verified ${routing.nodes}n Tree` : (lead.provider === 'custom' ? `Custom Agent (${prov.short})` : 'Direct Frontier Worker'),
      placement: (routing.offloaded && !directCustomLive) ? 'teci' : 'frontier',
      provider: lead.provider,
      model: resolvedModel.id,
      modelLabel: resolvedModel.label,
      effort,
      computerId: leadCompId,
      computerName: spillTarget?.computerName || computersStore.displayName(leadCompId),
      folder: spillTarget?.folder || lead.workspace || '~/workspace/teharness',
      nodes: directCustomLive ? 1 : routing.nodes,
      status: 'running',
      elapsedSec: 0.1,
      checks: [...routing.preflight.checks],
      kvSavings: (routing.offloaded && !directCustomLive) ? 'TECI API' : 'Direct agent',
      logs: initialLogs,
    };
    if (waitingWorker) {
      Object.assign(workerObj, {
        ...waitingWorker, status: 'running', output: null, error: null, limitInfo: null, receipt: null,
        checks: waitingWorker.checks.filter((check) => !['subscription-limit-reached', 'subscription-needs-sign-in'].includes(check?.name)),
        logs: [...waitingWorker.logs, '[subscription] An eligible subscription is available.'],
      });
    }
    const queuedReplyId = wait?.replyId || retainedTurn?.queuedAssistantId;
    const queuedReply = queuedReplyId ? lead.messages.find((message) => message.id === queuedReplyId) : null;
    const previousReply = queuedReply || lead.messages.find((message) => message.id === retainedTurn?.resumeFromMessageId);
    const reply = {
      id: queuedReply?.id || `m_${crypto.randomBytes(4).toString('hex')}`,
      workerId,
      workspaceId: lead.workspaceId || null,
      ...(queuedReply?.toolEvents ? { toolEvents: structuredClone(queuedReply.toolEvents) } : {}),
      ...(queuedReply?.thinking ? { thinking: queuedReply.thinking, thinkingSec: queuedReply.thinkingSec } : {}),
      ...(previousReply?.failover ? { failover: previousReply.failover } : {}),
      ...(previousReply?.modelFailover ? { modelFailover: previousReply.modelFailover } : {}),
      ...(previousReply?.timeLimit ? { timeLimit: { ...previousReply.timeLimit } } : {}),
      ...(queuedReply?.usage ? { usage: { ...queuedReply.usage } } : {}),
      ...(previousReply?.delegatedWorkersStarted ? { delegatedWorkersStarted: previousReply.delegatedWorkersStarted } : {}),
      role: 'assistant',
      at: nowIso(),
      streaming: true,
      provider: lead.provider,
      providerLabel: prov.name,
      customProviderId: lead.provider === 'custom' ? (lead.customProviderId || null) : null,
      model: resolvedModel.label,
      modelId: resolvedModel.id,
      modelLabel: resolvedModel.label,
      modelShort: resolvedModel.short,
      routeBadge: lead.provider === 'custom' ? `${prov.name} · ${prov.protocol}` : routing.routeLabel,
      autoRoutedFrom: opts.autoRoutedFrom || null,
      autoRouteReason: opts.autoRouteReason || null,
      handoffInjected: Boolean(handoffContext),
      statusLine: `Evaluating t(x) activation gate (preset=${txPreset}, risk=${txRisk})…`,
      steps: [
        {
          label: 'Contract Preflight',
          status: 'done',
          detail: `${routing.preflight.openPoints.length} open · ${routing.preflight.compactBytes} B`,
        },
        {
          label: 't(x) Activation Gate',
          status: 'running',
          detail: `preset=${txPreset} · risk=${txRisk}`,
        },
        {
          label: execStepLabel,
          status: 'pending',
          detail: lead.provider === 'custom' ? `${prov.name} (${prov.protocol})` : routing.routeLabel,
        },
        {
          label: 'Emit f(x) Receipt',
          status: 'pending',
          detail: 'teaa.fx.receipt.v1',
        },
      ],
      text: retainedTurn?.watchdog?.pending || (wait && (previousReply?.timeLimit || retainedTurn?.stallRecoveryUsed))
        ? previousReply?.text || '' : '',
    };
    const before = {
      status: lead.status,
      unread: lead.unread,
      pendingHandoffContext: lead.pendingHandoffContext,
      pendingHandoffFrom: lead.pendingHandoffFrom,
      messages: lead.messages,
      workers: lead.workers,
      queue: lead.queue,
    };
    lead.messages = [...before.messages];
    if (savedUser) lead.messages[lead.messages.indexOf(savedUser)] = userMsg;
    else lead.messages.push(userMsg);
    const assistantMsg = reply;
    if (queuedReply) {
      lead.messages[lead.messages.indexOf(queuedReply)] = reply;
    } else {
      const previous = retainedTurn?.resumeFromMessageId
        ? lead.messages.findIndex((message) => message.id === retainedTurn.resumeFromMessageId) : -1;
      if (previous >= 0) {
        reply.resumedFromMessageId = retainedTurn.resumeFromMessageId;
        lead.messages.splice(previous + 1, 0, reply);
      } else {
        lead.messages.push(reply);
      }
    }
    lead.workers = [workerObj, ...before.workers.filter((worker) => worker !== waitingWorker)];
    trimWorkerHistory(lead);
    if (handoffContext) {
      lead.pendingHandoffContext = null;
      delete lead.pendingHandoffFrom;
    }
    if (retainedTurn) lead.queue = lead.queue.slice(1);
    lead.status = 'working';
    lead.unread = 0;
    turn.assistantId = assistantMsg.id;
    turn.workerId = workerId;
    turn.startedAt = nowIso();
    lead.inflight = turn;
    return {
      receipt: {
        userMsg: { id: userMsg.id }, assistantMsg: { id: assistantMsg.id },
        execMode: state.execMode, handoffInjected: Boolean(handoffContext),
      },
      rollback() {
        releaseCli?.();
        Object.assign(lead, before);
        delete lead.inflight;
      },
      start() {
        if (!opts.skipInitialBroadcast) broadcast('state');
        if (state.execMode === 'live-cli') {
          if (wait) store.appendEvent({ type: 'lead_turn_resumed', leadId: lead.id, replyId: wait.replyId, provider: picked.provider });
          store.appendEvent({
            type: 'lead_turn_started',
            leadId: lead.id,
            provider: lead.provider,
            customProviderId: lead.customProviderId || null,
            handoffInjected: Boolean(handoffContext),
            execMode: 'live-cli',
            mode,
            ...(retainedTurn ? { queueId: retainedTurn.id } : {}),
          });
          runLiveCliTurn({
            lead,
            promptText,
            effectivePrompt,
            mode,
            effort,
            prov,
            routing,
            apiStatus,
            workerId,
            workerObj,
            assistantMsg,
            execStepLabel,
            resolvedModel,
            speedTier,
            turn,
            resume: wait ? { wait, picked } : null,
            unreadBoard,
            releaseCli,
            spillTarget,
          });
          return { userMsg, assistantMsg, routing, execMode: 'live-cli', handoffInjected: Boolean(handoffContext) };
        }

        store.appendEvent({
          type: 'lead_turn_started',
          leadId: lead.id,
          provider: lead.provider,
          customProviderId: lead.customProviderId || null,
          handoffInjected: Boolean(handoffContext),
          execMode: 'preview',
          mode,
          ...(retainedTurn ? { queueId: retainedTurn.id } : {}),
        });
        const previewRun = {
          leadId: lead.id,
          driver: null,
          timers: new Set(),
          workerObj,
          assistantMsg,
          cancelled: false,
          startedAt: Date.now(),
        };
        registerLeadRun(lead.id, previewRun);

        // Stage 2 (t=120ms): t(x) Gate done, worker tree execution running
        const advancePreview = () => {
          if (assistantMsg.steps[1].status !== 'running') return;
          assistantMsg.steps[1] = {
            label: 't(x) Activation Gate',
            status: 'done',
            detail: routing.failClosed ? 'fail-closed → frontier' : `${routing.routeLabel}`,
          };
          assistantMsg.steps[2] = {
            label: execStepLabel,
            status: 'running',
            detail: routing.offloaded ? `${routing.nodes} seats (${apiStatus})` : `${prov.protocol}`,
          };
          assistantMsg.statusLine = routing.offloaded
            ? `Simulating a ${routing.nodes}-node TECI verifier tree…`
            : `Simulating direct execution on ${prov.name}…`;
          workerObj.logs.push(
            routing.offloaded
              ? `[preview] Simulated ${routing.nodes}-seat tree via ${routing.routeLabel}`
              : `[preview] Simulated direct execution on ${prov.name} (${prov.protocol})`
          );
        };
        const stage2Timer = setTimeout(() => {
          if (previewRun.cancelled) return;
          advancePreview();
          saveState();
          broadcast('state');
        }, 120);
        previewRun.timers.add(stage2Timer);

        // Stage 3 (t=280ms): All 4 steps done + final text & TEAA/f(x) receipt
        previewRun.finishPreview = ({ announce = true } = {}) => {
          if (previewRun.cancelled) return;
          advancePreview();
          clearLeadRun(lead.id, previewRun);
          workerObj.status = 'done';
          workerObj.elapsedSec = Number(((Date.now() - previewRun.startedAt) / 1000).toFixed(2));
          workerObj.checks.push('verified ✓');
          workerObj.logs.push(
            `[receipt] fc_${workerId} preview completed in ${workerObj.elapsedSec}s (simulated preview — $0.00 real savings)`
          );
          // Simulated preview turns intentionally NEVER increment real measured savings or offload metrics.

          const preview = promptText.length > 96 ? `${promptText.slice(0, 93)}…` : promptText;
          const handoffNote = handoffContext
            ? '\n- **Context handoff:** Received prior conversation context seamlessly from the previous lead agent.'
            : '';
          const autoNote = state.autoManageLeads
            ? '\n\n> *Manage My Leads is ON — cross-lead coordinator logged this update to the shared Board so sibling leads stay synchronized.*'
            : '';

          assistantMsg.streaming = false;
          assistantMsg.completedAt = nowIso();
          assistantMsg.elapsedSec = workerObj.elapsedSec;
          assistantMsg.statusLine = '';
          assistantMsg.steps[1].status = 'done';
          assistantMsg.steps[2] = {
            label: execStepLabel,
            status: 'done',
            detail: `${workerObj.elapsedSec}s · ${workerObj.kvSavings}`,
          };
          assistantMsg.steps[3] = {
            label: 'Emit f(x) Receipt',
            status: 'done',
            detail: `fc_${workerId} · preview`,
          };
          const previewMode = mode === 'READ' ? 'Read' : 'Work';
          const nativePreviewNote = isStagedNativeSlash
            ? `\n- **Native command pass-through:** \`${stagedNative.passThroughText}\` → **${prov.name}** (\`${stagedNative.kind}\`, verbatim with slash commands enabled).`
            : '';
          assistantMsg.text = [
            `**${previewMode} mode preview** for **${lead.name}** (\`${lead.branch}\`): _"${preview}"_`,
            '',
            `- **Simulated route:** ${routing.routeLabel} · ${prov.name}.${handoffNote}${nativePreviewNote}`,
            `- **Preflight:** ${routing.preflight.openPoints.length} open points.`,
            `- **Execution:** This simulation used zero model tokens. Select Live CLI or run \`teharness run --live\` to execute a task with your configured provider.${autoNote}`,
          ].join('\n');

          assistantMsg.contract = buildContractReceipt({
            id: `fc_${workerId}`,
            title: preview.slice(0, 58),
            placement: routing.routeLabel,
            checks: workerObj.checks,
            savedTokensK: 0,
            elapsedSec: workerObj.elapsedSec,
            failClosed: routing.failClosed,
            markers: routing.preflight.highStakes.markers,
            mode,
            taskClass: routing.taskClass,
            apiStatus,
            openPoints: routing.preflight.openPoints.length,
          });

          lead.totalTurns = (Number(lead.totalTurns) || 0) + 1;
          lead.status = 'ready';
          if (lead.inflight?.id === turn.id) delete lead.inflight;
          if (state.activeLeadId !== lead.id) {
            lead.unread = (lead.unread || 0) + 1;
          }

          if (announce) addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: lead.id,
            provider: lead.provider,
            tag: routing.offloaded ? 'OFFLOAD' : 'FRONTIER',
            text: `Preview · ${lead.name}: ${preview.slice(0, 80)} (${routing.routeLabel}, ${workerObj.elapsedSec}s)`,
          });
          trimBoard();

          if (turn.attempt) store.appendEvent({
            type: 'lead_restart_resumed', leadId: lead.id, turnId: assistantMsg.id, provider: lead.provider, execMode: 'preview',
          });
          store.appendEvent({
            type: 'lead_turn_finished', leadId: lead.id, turnId: assistantMsg.id,
            provider: lead.provider, status: 'finished', elapsedSec: workerObj.elapsedSec, execMode: 'preview',
          });
          // In simulated preview mode, an unbounded goal (no #t) completes after 1 simulated turn so preview never loops forever.
          if (turn.opts?.goalTurn && lead.goal && lead.goal.id === turn.opts.goalTurn.goalId && !lead.goal.maxTurns) {
            assistantMsg.text = `${assistantMsg.text}\n\n<!-- GOAL_ACHIEVED -->`;
          }
          const goalLoopFollowup = settleLeadGoalAndLoop(lead, turn, assistantMsg, { ok: true });
          finishLeadTurn(lead, { durable: true });
          goalLoopFollowup.afterFinish();
        };
        const stage3Timer = setTimeout(previewRun.finishPreview, 280);
        previewRun.timers.add(stage3Timer);

        return { userMsg, assistantMsg, routing, execMode: 'preview', handoffInjected: Boolean(handoffContext) };
      },
    };
  }

  async function handleWorkerCommand(req, res, match) {
    const supplied = req.headers[RUN_TOKEN_HEADER];
    const [, leadId, workerId, fullResult] = match;
    const lead = state.leads.find((row) => row.id === leadId);
    const run = activeRuns.get(leadId);
    const valid = () => Boolean(!closing && state.execMode === 'live-cli'
      && lead && leadIsAvailable(lead) && run && activeRuns.get(leadId) === run && !run.cancelled
      && typeof supplied === 'string' && RUN_TOKEN_PATTERN.test(supplied) && run.workerRunToken
      && leadPlacementAllowed(lead) && run.workerScope.workspaceId === lead.workspaceId
      && run.workerScope.workspace === lead.workspace && run.workerScope.computerId === lead.computerId
      && run.workerScope.provider === lead.provider
      && crypto.timingSafeEqual(Buffer.from(run.workerRunToken), Buffer.from(supplied)));
    if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined || !valid()) {
      return sendJson(res, 403, { ok: false, error: 'worker_capability_refused', message: 'This worker command requires the current local Work lead token.' });
    }

    if (req.method === 'GET') {
      if (!workerId) {
        return sendJson(res, 200, { ok: true, workers: (lead.workers || []).filter((row) => row.dispatchSource).map((row) => workerStatus(lead, row)) });
      }
      const result = findWorkerResult(lead, workerId);
      if (!result) return sendJson(res, 404, { ok: false, error: 'worker_not_found', message: 'No worker with that ID belongs to this lead.' });
      if (fullResult && !isTerminalWorkerStatus(result.status)) {
        return sendJson(res, 409, { ok: false, error: 'worker_result_pending', message: 'Worker is still pending. Check worker status.' });
      }
      return sendJson(res, 200, { ok: true, worker: fullResult ? result : workerStatus(lead, result) });
    }
    if (req.method !== 'POST' || workerId) return sendJson(res, 405, { ok: false, error: 'worker_method_not_allowed' });

    const body = await readJsonBody(req);
    if (!valid()) return sendJson(res, 403, { ok: false, error: 'worker_capability_refused', message: 'The parent lead turn has ended.' });
    const fields = { task: 32_768, kind: 16, provider: 80, model: 120, effort: 24, folder: 4096, computerId: 128 };
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.task !== 'string' || !body.task.trim()
      || Object.entries(body).some(([key, value]) => !Object.hasOwn(fields, key) || typeof value !== 'string'
        || !value.trim() || value.length > fields[key] || value.includes('\0') || scrubSecrets(value) !== value)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_worker_request', message: 'Provide a task and only the supported kind, provider, model, effort, folder or computer options.' });
    }
    const requestedKind = body.kind?.trim();
    if (requestedKind && requestedKind !== 'teci-api') {
      return sendJson(res, 400, { ok: false, error: 'invalid_worker_kind', message: 'Only kind=teci-api is supported.' });
    }
    const requestedProvider = body.provider?.trim();
    if (requestedProvider && !['auto', 'codex', 'claude', 'antigravity', 'grok', 'ollama'].includes(requestedProvider)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_worker_provider', message: 'Choose auto, codex, claude, antigravity, grok or ollama.' });
    }
    const autoRequested = isAutoComputerSelection(body.computerId);
    let computerId = autoRequested ? LOCAL_COMPUTER_ID : body.computerId.trim();
    let autoPlacement = null;
    const reachFrom = run.reachFrom || lead.computerId || LOCAL_COMPUTER_ID;
    const reach = !autoRequested && computerId !== reachFrom;
    if (!autoRequested && !RESOURCE_ID.test(computerId)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_worker_computer', message: 'Provide a valid computer ID.' });
    }
    if (run.reachOnly && !reach) {
      return sendJson(res, 403, { ok: false, error: 'worker_capability_refused',
        message: 'In this turn the worker command reaches only the other designated workstations of this workspace.' });
    }
    const localBlockedForDelegation = !reach && !autoRequested && computerId === LOCAL_COMPUTER_ID
      && state.automaticComputeManagement !== false && body.pinComputer !== true
      && !resources.check({ computerId: LOCAL_COMPUTER_ID, workspaceId: lead.workspaceId }).ok;
    if ((autoRequested || localBlockedForDelegation) && !requestedKind) {
      const leadWsNorm = typeof lead?.workspace === 'string' ? lead.workspace.trim() : '';
      const spillBody = localBlockedForDelegation && typeof body.folder === 'string' && body.folder.trim() === leadWsNorm
        ? { ...body, folder: '' }
        : body;
      const resolved = await resolveAutoWorkerTarget({ lead, body: spillBody, delegation: true });
      if (autoRequested || resolved?.connectComp) {
        autoPlacement = resolved;
        computerId = autoPlacement.computerId || LOCAL_COMPUTER_ID;
      }
    }
    const local = computerId === LOCAL_COMPUTER_ID;
    const admissionError = () => {
      if (!valid()) return { status: 403, error: 'worker_capability_refused', message: 'The parent lead turn has ended.' };
      // No count limit per lead or per turn: the chosen Fleet mode and measured capacity decide admission.
      return null;
    };
    const refuse = ({ status, error, message }) => sendJson(res, status, { ok: false, error, message });
    const denied = admissionError();
    if (denied) return refuse(denied);

    const delegation = {
      parentReplyId: run.assistantMsg.id,
      isCurrent: valid,
      onAdmitted() {
        const reply = run.assistantMsg;
        reply.delegatedWorkersStarted = (reply.delegatedWorkersStarted || 0) + 1;
        return () => { reply.delegatedWorkersStarted -= 1; };
      },
    };
    const requestedFolder = body.folder?.trim();
    const isSshTarget = !local && computersStore.exists(computerId);
    if (!local && !isSshTarget) {
      if (requestedKind) {
        return refuse({ status: 400, error: 'invalid_worker_kind', message: 'Hosted TECI workers require the local target.' });
      }
      if (body.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(body.effort.trim().toLowerCase())) {
        return refuse({ status: 400, error: 'invalid_worker_effort', message: 'Connect workers support low, medium, high or xhigh effort.' });
      }
      const maxConnectTaskLen = getDirectConnectWorkTransport() ? 120_000 : 2000;
      if (body.task.trim().length > maxConnectTaskLen) {
        return refuse({ status: 400, error: 'invalid_worker_request', message: `Connect worker tasks may contain up to ${maxConnectTaskLen} characters.` });
      }
      const connectComp = autoPlacement?.connectComp || await resolveConnectWorkerComputer(computerId);
      const currentError = admissionError();
      if (currentError) return refuse(currentError);
      if (!connectComp) {
        return refuse({ status: 404, error: 'computer_not_found', message: 'No Connect computer with that ID is available.' });
      }
      const out = await dispatchConnectWorker(lead, connectComp, {
        objective: body.task.trim(), mode: run.workerScope?.readOnly ? 'READ' : 'ACT', provider: requestedProvider, accountId: body.accountId,
        ...(reach ? { reach: true } : {}),
        model: body.model?.trim(), effort: body.effort, folder: requestedFolder,
        ...(autoPlacement?.decision ? { placementDecision: autoPlacement.decision } : {}),
      }, delegation);
      if (!out.ok) return refuse(out);
      return sendJson(res, out.status, { ok: true, worker: workerStatus(lead, out.worker) });
    }

    if (isSshTarget && requestedKind) {
      return refuse({ status: 400, error: 'invalid_worker_kind', message: 'Hosted TECI workers require the local target.' });
    }
    const sshFolder = isSshTarget
      ? (requestedFolder || autoPlacement?.folder || (reach ? workstationRoster(lead).find((row) => row.id === computerId)?.folder : null)
        || computersStore.get(computerId)?.probe?.home || '~')
      : null;
    const provider = reach ? reachProviderFor(lead, computerId, requestedProvider)
      : (requestedProvider || (['custom', 'teci'].includes(lead.provider) ? 'auto' : lead.provider));
    const folder = isSshTarget
      ? sshFolder
      : (!requestedFolder || /^~(?:[/\\]|$)/.test(requestedFolder)
        ? (requestedFolder || run.workerScope.cwd) : path.resolve(run.workerScope.cwd, requestedFolder));
    if (!folder || !workerPlacementAllowed(lead, computerId, folder)) {
      return refuse({ status: 400, error: 'worker_computer_not_allowed', message: 'This workspace does not allow workers on this computer.' });
    }
    let lateRefusal;
    const out = await workerRunner.dispatchWorker(lead, {
      objective: body.task, provider, computerId, mode: requestedKind === 'teci-api' || run.workerScope?.readOnly ? 'READ' : 'ACT',
      ...(reach ? { reach: true } : {}),
      ...(requestedKind ? { kind: requestedKind } : {}),
      folder, model: body.model?.trim(),
      autoPlaced: Boolean(autoPlacement),
      ...(body.effort !== undefined ? { effort: body.effort } : {}),
    }, { delegation: {
      ...delegation,
      isCurrent() {
        lateRefusal = admissionError();
        return !lateRefusal;
      },
    } });
    if (!out.ok) return refuse(lateRefusal || out);
    return sendJson(res, out.status, { ok: true, worker: workerStatus(lead, out.worker) });
  }

  const server = http.createServer(async (req, res) => {
    if (!isTrustedLocalRequest(req, host)) {
      return sendJson(res, 403, {
        error: 'request_refused',
        reason: 'Only pages and tools on this machine can use this server.',
      });
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    // Browser sign-in: `teharness gui` opens /?login=<one-time code>. A valid code becomes an HttpOnly
    // SameSite=Strict session cookie; the code is removed from the address either way.
    if ((req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/') && url.searchParams.has('login')) {
      const sid = operatorGate.redeemLoginCode(url.searchParams.get('login'));
      url.searchParams.delete('login');
      // Collapse leading slashes/backslashes so crafted paths like /.//evil.example/?login=x can never produce a protocol-relative redirect.
      const safeRedirectPath = '/' + String(pathname || '').replace(/^[\\/]+/, '');
      const headers = { location: `${safeRedirectPath}${url.search}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
      if (sid) headers['set-cookie'] = operatorGate.sessionCookie(sid);
      res.writeHead(302, headers);
      return res.end();
    }

    try {
      await startupRecovery;
      const browserTool = pathname.match(/^\/api\/leads\/([a-zA-Z0-9_-]+)\/browser-sign-in$/);
      if (browserTool) return await handleBrowserTool(req, res, browserTool[1]);
      const command = pathname.match(WORKER_COMMAND_PATH);
      if (command) return await handleWorkerCommand(req, res, command);
      if (req.headers[RUN_TOKEN_HEADER] !== undefined
        || /^Bearer\s+thrun_/i.test(String(req.headers.authorization || ''))) {
        return sendJson(res, 403, { ok: false, error: 'worker_capability_scope', message: 'A Work lead token only authorizes its own worker commands.' });
      }
      // Every other /api/* request needs the operator (server/lib/operator-auth.mjs). The two worker routes
      // above carry their own run tokens. /api/teci/mcp-call is the TECI tool route that leads' TECI MCP
      // servers call: it takes either the operator's credential or that lead's TECI capability, checked in
      // the route below once the lead it names is known.
      let operatorVia = null;
      if (pathname.startsWith('/api/') && pathname !== '/api/teci/mcp-call') {
        const verdict = operatorGate.check(req, pathname);
        if (!verdict.ok) {
          res.setHeader('www-authenticate', 'Bearer realm="teharness"');
          return sendJson(res, 401, {
            ok: false,
            error: verdict.error,
            message: verdict.error === 'operator_auth_invalid'
              ? 'The operator token sent with this request is not this hub\'s token.'
              : 'Sign in to this hub: TEHarness programs on this computer read the operator token from the hub\'s state folder. '
                + 'For a browser, open the hub with `teharness gui` or `teharness auth login-url`.',
          });
        }
        operatorVia = verdict.via;
        if (verdict.via === 'legacy') res.setHeader('x-teharness-operator-auth', 'transition');
      }
      if (req.method === 'GET' && pathname === '/api/operator/auth') {
        return sendJson(res, 200, { ok: true, operatorAuth: operatorGate.status(), via: operatorVia });
      }
      if (req.method === 'POST' && pathname === '/api/operator/login-code') {
        // Only a program holding the token may mint browser sessions. During the transition a caller without
        // a credential must not be able to create a session that outlives the transition.
        if (operatorVia !== 'token') {
          return sendJson(res, 403, { ok: false, error: 'operator_token_required', message: 'A browser sign-in code needs the operator token.' });
        }
        const { code, expiresInSec } = operatorGate.createLoginCode();
        const base = `http://${req.headers.host || `127.0.0.1:${operatorGate.port}`}`;
        return sendJson(res, 200, { ok: true, code, expiresInSec, url: `${base}/?login=${code}` });
      }
      if (req.method === 'POST' && pathname === '/api/operator/enforce') {
        if (operatorVia !== 'token' && operatorVia !== 'session') {
          return sendJson(res, 403, { ok: false, error: 'operator_token_required', message: 'Enforcing sign-in needs the operator token or a signed-in browser.' });
        }
        return sendJson(res, 200, { ok: true, operatorAuth: operatorGate.enforce('operator') });
      }
      if (req.method === 'POST' && pathname === '/api/operator/logout') {
        operatorGate.revokeSession(req);
        res.setHeader('set-cookie', operatorGate.clearedCookie());
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/teci/mcp-call') {
        if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined) {
          return sendJson(res, 403, { ok: false, error: 'loopback_only' });
        }
        // This route spends the owner's TECI API credit. A lead's TECI MCP server shows its own capability
        // (TEHARNESS_TECI_TOKEN, bound to that lead); anything else needs the operator's credential (or, during
        // the sign-in transition only, nothing, like every other route).
        const teciShown = typeof req.headers[TECI_TOKEN_HEADER] === 'string' ? req.headers[TECI_TOKEN_HEADER].trim() : '';
        if (!teciShown) {
          const verdict = operatorGate.check(req, pathname);
          if (!verdict.ok) {
            res.setHeader('www-authenticate', 'Bearer realm="teharness"');
            return sendJson(res, 401, { ok: false, error: verdict.error === 'operator_auth_invalid' ? verdict.error : 'teci_capability_required',
              message: 'The TECI tool route needs the calling lead\'s TECI capability or the operator token.' });
          }
          if (verdict.via === 'legacy') res.setHeader('x-teharness-operator-auth', 'transition');
        }
        const body = await readJsonBody(req);
        if (teciShown && !operatorGate.checkTeciToken(teciShown, typeof body?.leadId === 'string' ? body.leadId : '')) {
          res.setHeader('www-authenticate', 'Bearer realm="teharness"');
          return sendJson(res, 401, { ok: false, error: 'teci_capability_invalid',
            message: 'This TECI capability does not belong to the lead named in the request.' });
        }
        if (isTeciApiKeyMissing()) {
          return sendJson(res, 401, {
            ok: false,
            error: 'api_key_required',
            signupUrl: TECI_API_SIGNUP_URL,
            message: `Free ToolsEnabled account API key required. Generate a free key at ${TECI_API_SIGNUP_URL} and save it in TELogins.`,
          });
        }
        if (!isTeciApiActive(state)) {
          return sendJson(res, 403, { ok: false, error: 'teci_api_not_enabled' });
        }
        const objective = String(body?.objective || '').trim();
        if (!objective || objective.length > 2_000_000) {
          return sendJson(res, 400, { ok: false, error: 'invalid_objective' });
        }
        const toolName = String(body?.tool || 'teci_mcp_tool');
        const isReadOnlyAssistTool = Boolean(
          isStructuredTeciEnvelope(objective)
          || ['teci_localize_context', 'teci_digest_diff', 'teci_digest_test_log', 'teci_inspect_code', 'teci_lint_config', 'teci_route_effort'].includes(toolName)
        );
        const preflight = preflightContract({
          title: toolName,
          objective,
          mode: 'READ',
          touchedFiles: [],
          checks: ['preflight-0-open', 'read-only-guard'],
          autoFillChecks: true,
        });
        if (preflight.failClosed && !isReadOnlyAssistTool) {
          return sendJson(res, 422, { ok: false, escalateFrontier: true, error: preflight.highStakes.reason || 'high_stakes_fail_closed' });
        }
        if (['teci_lint_config', 'teci_route_effort'].includes(toolName)) {
          const strictRisk = detectStrictSecretOrAuthRisk({ text: objective });
          if (strictRisk.failClosed) {
            return sendJson(res, 422, { ok: false, escalateFrontier: true, error: strictRisk.reason || 'strict_risk_fail_closed' });
          }
        }
        const lead = body?.leadId ? state.leads.find((row) => row.id === body.leadId) : null;
        const placeRes = await apiClient.placeWorker({
          contract: {
            title: toolName.slice(0, 120),
            objective,
            mode: 'READ',
            touchedFiles: [],
            checks: preflight.checks,
          },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: Number.isInteger(Number(body?.maxTokens)) ? Number(body.maxTokens) : 4096,
          timeoutMs: 60_000,
        });
        const hit = Boolean(placeRes.ok && placeRes.offload && !placeRes.fallback && !placeRes.escalateFrontier && placeRes.output);
        if (hit) {
          recordRealOffloadOutcome({
            lead,
            offloaded: true,
            fallback: false,
            teciUsage: placeRes.usage,
            taskClass: String(body?.taskClass || placeRes.taskClass || 'verify-draft'),
            latencyMs: placeRes.latencyMs,
          });
          broadcast('state');
          return sendJson(res, 200, {
            ok: true,
            tool: body?.tool || 'teci_mcp',
            output: scrubSecrets(placeRes.output),
            latencyMs: placeRes.latencyMs,
            usage: placeRes.usage,
          });
        }
        if (placeRes.escalateFrontier) {
          noteTeciEscalation(placeRes.reason || 'escalate_frontier');
        }
        recordRealOffloadOutcome({
          lead,
          offloaded: false,
          fallback: true,
          taskClass: placeRes.escalateFrontier ? 'high-stakes' : String(body?.taskClass || 'verify-draft'),
          latencyMs: placeRes.latencyMs,
        });
        broadcast('state');
        const errStatus = (placeRes.httpStatus === 401 || placeRes.httpStatus === 403)
          ? placeRes.httpStatus
          : (placeRes.escalateFrontier ? 422 : 503);
        return sendJson(res, errStatus, {
          ok: false,
          escalateFrontier: Boolean(placeRes.escalateFrontier),
          reason: placeRes.reason || 'teci_api_fallback',
          ...(placeRes.signupUrl ? { signupUrl: placeRes.signupUrl } : {}),
          ...(placeRes.errorMessage ? { message: placeRes.errorMessage } : {}),
        });
      }

      if (req.method === 'GET' && pathname === '/api/savings') {
        const teciPol = currentTeciNodesPolicy(state);
        const apiDetail = apiClient.getStatusDetail();
        const liveTeciReachable = apiDetail.teciApiReachable !== null ? apiDetail.teciApiReachable : teciApiProbe.reachable;
        const snapshot = buildSavingsSnapshot({
          state: {
            ...state,
            teciApiKeyMissing: isTeciApiKeyMissing(),
            teciApiSignupUrl: TECI_API_SIGNUP_URL,
            apiStatus: apiDetail.status,
            apiAuthError: apiDetail.authError,
            teciApiReachable: liveTeciReachable,
          },
          teciPolicy: teciPol,
          activeTeciNodes: activeTeciNodeCount(),
        });
        return sendJson(res, 200, { ok: true, ...snapshot });
      }

      if (req.method === 'POST' && pathname === '/api/teci/context-digest') {
        if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined) {
          return sendJson(res, 403, { ok: false, error: 'loopback_only' });
        }
        const body = await readJsonBody(req);
        const content = typeof body?.content === 'string' ? body.content : '';
        const files = body?.files && typeof body.files === 'object' && !Array.isArray(body.files) ? body.files : null;
        if (!content && !files) {
          return sendJson(res, 400, { ok: false, error: 'missing_content_or_files' });
        }
        const teciPol = currentTeciNodesPolicy(state);
        const lead = body?.leadId ? state.leads.find((row) => row.id === body.leadId) : null;
        const result = await digestContextWithTeci({
          content,
          files,
          kind: body?.kind || 'auto',
          query: typeof body?.query === 'string' ? body.query : '',
          label: typeof body?.label === 'string' ? body.label : 'context',
          pointer: typeof body?.pointer === 'string' ? body.pointer : '',
          minChars: Number.isFinite(Number(body?.minChars)) ? Math.max(64, Math.floor(Number(body.minChars))) : 2400,
          maxTokens: Number.isFinite(Number(body?.maxTokens)) ? Math.max(128, Math.floor(Number(body.maxTokens))) : 1600,
          teciApiEnabled: teciPol.apiActive,
          teciNodes: teciPol.effectiveNodes,
          activationPreset: body?.preset || state.activationLayer?.preset || 'auto',
          policyMode: state.offloadPolicy?.mode || 'auto',
          riskContext: state.activationLayer?.riskContext || 'standard',
          isTesiWorkflow: body?.tesiWorkflow !== false,
          apiClient,
          fleetBudget,
          recordRealOffloadOutcome,
          onTeciEscalation: (reason) => noteTeciEscalation(reason),
          lead,
        });
        if (result.digested || result.fallback) broadcast('state');
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/teci/workflow-plan') {
        if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined) {
          return sendJson(res, 403, { ok: false, error: 'loopback_only' });
        }
        const body = await readJsonBody(req);
        const target = body?.contract || body?.workflow || body;
        if (!target || typeof target !== 'object') {
          return sendJson(res, 400, { ok: false, error: 'missing_workflow_input' });
        }
        const teciPol = currentTeciNodesPolicy(state);
        const folder = typeof body?.folder === 'string' && body.folder.trim()
          ? expandLocalPath(body.folder.trim())
          : (expandLocalPath(state.leads.find((l) => l.id === state.activeLeadId)?.workspace) || ROOT_DIR);
        const plan = planTesiTeciWorkflow(target, {
          teciApiEnabled: teciPol.apiActive,
          teciNodes: teciPol.effectiveNodes,
          activationPreset: body?.preset || state.activationLayer?.preset || 'auto',
          policyMode: state.offloadPolicy?.mode || 'auto',
          riskContext: state.activationLayer?.riskContext || 'standard',
          isTesiWorkflow: body?.tesiWorkflow !== false,
          workspaceDir: folder,
        });
        return sendJson(res, 200, { ok: true, plan });
      }

      if (req.method === 'GET' && pathname === OPERATOR_PROOF_PATH) {
        // Before a TEHarness program sends its token, it asks the hub to prove it already holds it.
        const answer = operatorGate.proofFor(url.searchParams.get('nonce'));
        if (!answer) return sendJson(res, 400, { ok: false, error: 'invalid_nonce' });
        res.setHeader('cache-control', 'no-store');
        return sendJson(res, 200, { ok: true, ...answer });
      }
      if (req.method === 'GET' && pathname === '/health') {
        const apiStatus = apiClient.getApiStatus();
        const teloginsSnap = teloginsStore.getPublicSnapshot({
          localLlmReachable: apiClient.telemetry.localLlmReachable,
        });
        const cliEntries = Object.entries(teloginsSnap.detectedClis || {});
        const driverSummary = {
          total: cliEntries.length,
          installed: cliEntries.filter(([, info]) => info.installed).length,
          healthy: cliEntries.filter(([, info]) => info.healthy).length,
          versions: Object.fromEntries(cliEntries.map(([prov, info]) => [prov, info.version || null])),
        };
        const storeHealth = store.getHealth();
        const docSnap = doctorEngine.getSnapshot();
        return sendJson(res, 200, {
          doctor: {
            enabled: docSnap.enabled,
            state: docSnap.state,
            activeProvider: docSnap.activeRoute?.provider || null,
            activeModel: docSnap.activeRoute?.model || null,
            activeEffort: docSnap.activeRoute?.effort || null,
            alertsCount: (docSnap.activeAlerts || []).length,
            rolesHealthy: (docSnap.roles || []).filter((r) => r.status === 'healthy').length,
            rolesTotal: (docSnap.roles || []).length,
          },
          ok: true,
          service: 'teharness',
          version: state.version,
          execMode: state.execMode,
          operatorAuth: operatorGate.publicStatus(),
          uptimeSec: Math.round((Date.now() - serverStartedAt) / 1000),
          activeChildPids: getActiveChildPids(),
          storeHealthy: Boolean(storeHealth.healthy),
          driverSummary,
          automaticComputeManagement: state.automaticComputeManagement !== false,
          autoManageLeads: state.autoManageLeads,
          leadsCount: state.leads.length,
          sideLeadsCount: state.sideLeadIds.length,
          apiStatus,
          teloginsSummary: teloginsSnap.summary,
          telemetry: apiClient.telemetry,
        });
      }

      if (req.method === 'GET' && pathname === '/api/approvals') {
        return sendJson(res, 200, { ok: true, approvals: approvalBroker.list() });
      }

      if (req.method === 'GET' && pathname === '/api/away') {
        const since = parseAwaySince(url.searchParams.get('since'));
        if (!since) return sendJson(res, 400, { error: 'invalid_since' });
        const digest = createAwayDigest(since, url.searchParams.get('limit'));
        const coverage = await store.scanAudit(digest.visit);
        return sendJson(res, 200, digest.result(coverage));
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        scheduleGitRefresh();
        flushPendingStateForConnect();
        const { serverTime, snapshotVersion, ...rest } = fullSnapshot();
        const body = scrubWorkerRunTokens(JSON.stringify(rest));
        if (sseClients.size === 0 && body !== lastStateBody) {
          pushStateNow({ serverTime, snapshotVersion, body });
        }
        const tail = `${body.length > 2 ? ',' : ''}"serverTime":${JSON.stringify(serverTime ?? null)},"snapshotVersion":${JSON.stringify(snapshotVersion)}}`;
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        };
        if (body === lastStateBody && lastStateFull) headers['x-teharness-state-seq'] = String(stateSeq);
        res.writeHead(200, headers);
        return res.end(`${body.slice(0, -1)}${tail}`);
      }

      if (req.method === 'POST' && pathname === '/api/computer/open') {
        if (!localOperatorRequest(req, host)) {
          return sendJson(res, 403, { ok: false, message: 'Open computer cards from the local operator window.' });
        }
        const body = await readJsonBody(req);
        const cardId = String(body.cardId || '').trim();
        if (!/^[a-f0-9]{32}$/.test(cardId)) {
          return sendJson(res, 400, { ok: false, error: 'invalid_card_id', message: 'Invalid computer card ID.' });
        }
        const viewerScript = path.join(ROOT_DIR, 'tui', 'computer', 'viewer.mjs');
        try {
          const spawnViewer = options.spawnImpl || spawn;
          const child = spawnViewer(process.execPath, [viewerScript, cardId], { detached: true, stdio: 'ignore' });
          child.unref?.();
          return sendJson(res, 200, { ok: true, cardId });
        } catch (err) {
          return sendJson(res, 500, { ok: false, message: err?.message || 'Could not start the computer viewer.' });
        }
      }

      if (pathname === '/api/vault' || pathname === '/api/vault/logins' || pathname === '/api/vault/chat-login'
          || pathname === '/api/vault/chat-card' || pathname === '/api/vault/records' || pathname === '/api/vault/cards'
          || pathname === '/api/vault/tokens' || pathname === '/api/vault/policy') {
        if (!localVaultRequest(req, host)) {
          return sendJson(res, 403, { ok: false, message: 'Open TEVault from the local TEHarness window.' });
        }
        if (state.execMode !== 'live-cli') {
          return sendJson(res, 403, { ok: false, message: 'Switch to Live CLI in Settings to use the vault on this computer.' });
        }
        const inlineLogin = pathname === '/api/vault/chat-login';
        const inlineCard = pathname === '/api/vault/chat-card';
        const writing = req.method !== 'GET';
        if (!['GET', 'POST', 'DELETE'].includes(req.method) || (req.method === 'GET' && pathname !== '/api/vault'))
          return sendJson(res, 405, { ok: false });
        if (writing && (req.headers['content-type'] || '').split(';')[0].trim() !== 'application/json') {
          return sendJson(res, 415, { ok: false });
        }
        const body = writing ? await readJsonBody(req) : {};
        let vaultScope;
        let workspaceId = writing ? body.workspaceId : url.searchParams.get('workspaceId');
        let inlineLead = null;
        let inlineMessage = null;
        if (inlineLogin) {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false });
          inlineLead = state.leads.find(item => item.id === body.leadId);
          inlineMessage = inlineLead?.messages.find(item => item.id === body.messageId && item.role === 'assistant');
          if (!inlineMessage?.vaultLoginSite || inlineMessage.streaming) {
            return sendJson(res, 404, { ok: false, message: 'This login request is unavailable.' });
          }
          workspaceId = inlineMessage.vaultLoginWorkspaceId;
          if ((body.workspaceId ?? null) !== workspaceId || (inlineLead.workspaceId || null) !== workspaceId) {
            return sendJson(res, 409, { ok: false, message: 'The workspace changed. Reopen this request before saving.' });
          }
          body.site = inlineMessage.vaultLoginSite;
        } else if (inlineCard) {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false });
          inlineLead = state.leads.find(item => item.id === body.leadId);
          inlineMessage = inlineLead?.messages.find(item => item.id === body.messageId && item.role === 'assistant');
          if (!inlineMessage?.vaultCard || inlineMessage.streaming) {
            return sendJson(res, 404, { ok: false, message: 'This TEVault capture card is unavailable.' });
          }
          workspaceId = inlineMessage.vaultCardWorkspaceId;
          if ((body.workspaceId ?? null) !== workspaceId || (inlineLead.workspaceId || null) !== workspaceId) {
            return sendJson(res, 409, { ok: false, message: 'The workspace changed. Reopen this card before saving.' });
          }
          const checked = validateVaultCardSubmission(inlineMessage.vaultCard, body.values);
          if (!checked.ok) {
            return sendJson(res, 400, { ok: false, message: checked.message });
          }
          body.values = checked.values;
        }
        try {
          const effWsId = workspaceId || state.defaultWorkspaceId;
          const wsObj = state.workspaces?.find((w) => w.id === effWsId) || null;
          const pkExplicit = passkeySharingManager.getPublicState().configured || wsObj?.passkeySharing === 'off' || wsObj?.passkeySharing === 'on';
          vaultScope = resolveWorkspaceVault({ stateDir, workspaces: state.workspaces,
            defaultWorkspaceId: state.defaultWorkspaceId, workspaceId,
            passkeyAllowed: pkExplicit ? passkeySharingManager.isWorkspacePasskeyAllowed(effWsId) : null });
        } catch (error) { return sendJson(res, error.status || 400, { ok: false, error: error.code || 'invalid_workspace' }); }
        if (inlineLogin) {
          const resetId = inlineMessage.resetPasswordId;
          const accessId = resetId || inlineMessage.signInId;
          if (accessId) {
            const workflow = resetId ? 'resetPasswordWorkflow' : 'signInWorkflow';
            const flow = inlineLead[workflow];
            const assisted = !resetId && flow?.assisted;
            const current = () => {
              const scope = signInScope(inlineLead);
              const ready = assisted ? flow.phase === 'waiting' && flow.messageId === inlineMessage.id &&
                needsPrivateLogin(flow, flow.browserReceipt) : flow?.phase === 'save';
              return flow && flow === inlineLead[workflow] && ready && flow.id === accessId &&
                flow.workspaceId === scope.workspaceId && flow.vaultScope === scope.vaultScope && flow.site === body.site;
            };
            if (assisted) {
              if (signInBusy.has(inlineLead.id) || !current() || !accountName(body.username) ||
                  (flow.account && body.username !== flow.account) || (body.label && body.label !== body.username))
                return sendJson(res, 409, { ok: false, message: 'Use the current private login card for the intended account.' });
              signInBusy.add(inlineLead.id);
              try {
                const awaitingPerson = ['challenge', 'passkey_pending', 'passkey_unavailable', 'wrong_account'].includes(flow.browserReceipt.reason);
                const next = { ...flow, account: body.username, hasLogin: true };
                if (awaitingPerson) next.savedLoginAfterChallenge = true;
                else {
                  next.phase = 'browser';
                  delete next.browserReceipt;
                  delete next.browserAttempted;
                }
                if (!await saveSignInLogin(next, body.password, vaultScope, { replace: false }) || !current())
                  throw new Error();
                const savedAt = nowIso();
                inlineMessage.vaultLoginSaved = { site: flow.site, savedAt };
                const previousMessage = { text: inlineMessage.text, turnStatus: inlineMessage.turnStatus,
                  localSignIn: inlineMessage.localSignIn };
                inlineLead[workflow] = next;
                // Continue in the hub with the saved login; no model turn.
                if (awaitingPerson) inlineMessage.text = browserSignInMessage(next, next.browserReceipt);
                else Object.assign(inlineMessage, { turnStatus: 'working', localSignIn: true,
                  text: 'TEVault saved the login. Signing in to ' + next.site + ' as ' + next.account + '…' +
                    (next.cardId ? '\n[TEHarness computer: ' + next.cardId + ']' : '') });
                if (!store.saveSync(state)) {
                  inlineLead[workflow] = flow;
                  delete inlineMessage.vaultLoginSaved;
                  Object.assign(inlineMessage, previousMessage);
                  if (previousMessage.localSignIn === undefined) delete inlineMessage.localSignIn;
                  throw new Error();
                }
                broadcast('state');
                if (!awaitingPerson) startLocalSignIn(inlineLead, next);
                return sendJson(res, 200, { ok: true, savedAt });
              } catch {
                return sendJson(res, 503, { ok: false, message: 'I couldn’t confirm the saved login and continue sign-in.' });
              } finally { signInBusy.delete(inlineLead.id); }
            }
            if (signInBusy.has(inlineLead.id) || !current() || body.username !== flow.account || (body.label && body.label !== flow.account))
              return sendJson(res, 409, { ok: false, message: 'Use the active reset card for the exact account.' });
            signInBusy.add(inlineLead.id);
            try {
              if (!await saveSignInLogin(flow, body.password, vaultScope) || !current()) throw new Error();
              const savedAt = nowIso();
              const previous = inlineMessage.text;
              inlineMessage.vaultLoginSaved = { site: flow.site, savedAt };
              inlineMessage.text = 'TEVault saved and verified the new login. ' + verificationInstruction(flow) +
                (flow.cardId ? '\n[TEHarness computer: ' + flow.cardId + ']' : '');
              inlineLead[workflow] = { ...flow, phase: resetId ? 'verify' : 'browser' };
              if (!store.saveSync(state)) {
                inlineMessage.text = previous;
                delete inlineMessage.vaultLoginSaved;
                inlineLead[workflow] = flow;
                throw new Error();
              }
              broadcast('state');
              return sendJson(res, 200, { ok: true, savedAt });
            } catch {
              return sendJson(res, 503, { ok: false, message: 'The exact TEVault save and readback could not be confirmed.' });
            } finally { signInBusy.delete(inlineLead.id); }
          }
          const [status, result] = await vaultResponse('save_login', {
            site: body.site, username: body.username, password: body.password, label: body.label, replace: body.replace === true,
          }, vaultScope);
          if (result.ok) {
            inlineMessage.vaultLoginSaved = { site: body.site, savedAt: nowIso() };
            saveState();
            broadcast('state');
            if (body.notifyAgent === true && leadIsAvailable(inlineLead) && leadPlacementAllowed(inlineLead)) {
              submitLeadMessages([inlineLead], `Saved TEVault login for ${body.site}. Continue using TEVault.`, {}, {});
            }
          }
          return sendJson(res, status, result.ok ? { ok: true, savedAt: inlineMessage.vaultLoginSaved?.savedAt } : result);
        }
        if (inlineCard) {
          const card = inlineMessage.vaultCard;
          const [status, result] = await vaultResponse('save_record', {
            title: card.title,
            scope: card.scope,
            site: card.site || null,
            kind: card.kind,
            fields: card.fields,
            values: body.values,
            ref: inlineMessage.vaultCardSaved?.ref || undefined,
          }, vaultScope);
          if (result.ok && result.record) {
            inlineMessage.vaultCardSaved = {
              ref: result.record.ref,
              title: result.record.title,
              scope: result.record.scope,
              site: result.record.site || null,
              fieldCount: result.record.fieldCount,
              keys: result.record.keys,
              savedAt: nowIso(),
            };
            saveState();
            broadcast('state');
            if (body.notifyAgent === true && leadIsAvailable(inlineLead) && leadPlacementAllowed(inlineLead)) {
              const fieldsDesc = result.record.keys.join(', ');
              submitLeadMessages(
                [inlineLead],
                `Saved TEVault opaque card "${result.record.title}" (ref: ${result.record.ref}, fields: ${fieldsDesc}). Raw values are stored encrypted in TEVault.`,
                {},
                {},
              );
            }
          }
          return sendJson(res, status, result.ok ? { ok: true, record: result.record } : result);
        }
        const action = body.action;
        const operation = pathname === '/api/vault/cards' ? (action === 'delete_card' || req.method === 'DELETE' ? 'delete_card' : 'save_card')
          : pathname === '/api/vault/tokens' ? (action === 'delete_token' || req.method === 'DELETE' ? 'delete_token' : 'save_token')
            : pathname === '/api/vault/records' ? (action === 'delete_record' || req.method === 'DELETE' ? 'delete_record' : 'save_record')
              : pathname === '/api/vault/policy' ? 'policy'
                : (action === 'delete_login' || req.method === 'DELETE' ? 'delete_login' : (writing ? 'save_login' : 'list'));
        const [status, result] = await vaultResponse(operation, body, vaultScope);
        return sendJson(res, status, result);
      }

      if (req.method === 'GET' && pathname === '/api/telogins') {
        const apiDetail = apiClient.getStatusDetail();
        const liveTeciReachable = apiDetail.teciApiReachable !== null ? apiDetail.teciApiReachable : teciApiProbe.reachable;
        const snap = teloginsStore.getPublicSnapshot({
          localLlmReachable: apiClient.telemetry.localLlmReachable,
          byoLocalReachable: byoLocalReachable(),
          teciApiReachable: liveTeciReachable,
          teciApiAuthError: apiDetail.authError,
        });
        return sendJson(res, 200, {
          ok: true,
          execMode: state.execMode,
          apiStatus: apiClient.getApiStatus(),
          apiClient: apiClient.getStatusDetail(),
          ...snap,
        });
      }

      if (req.method === 'POST' && pathname === '/api/telogins') {
        const body = await readJsonBody(req);
        if (body.action === 'probe_sync') {
          await teloginsStore.probeAccounts({ syncRegistry: true });
          syncProvidersFromTelogins();
          const snap = fullSnapshot();
          broadcast('state', snap);
          const apiDetail = apiClient.getStatusDetail();
          const liveTeciReachable = apiDetail.teciApiReachable !== null ? apiDetail.teciApiReachable : teciApiProbe.reachable;
          return sendJson(res, 200, {
            ok: true,
            telogins: teloginsStore.getPublicSnapshot({
              localLlmReachable: apiClient.telemetry.localLlmReachable,
              byoLocalReachable: byoLocalProbe.reachable,
              teciApiReachable: liveTeciReachable,
              teciApiAuthError: apiDetail.authError,
            }),
            state: snap,
          });
        }
        let probes;
        const action = String(body.action || '').trim().toLowerCase().replaceAll('-', '_');
        if (['add_custom_provider', 'upsert_custom_provider'].includes(action)
          && isSafeCliCommand(body.command) && typeof body.kind === 'string' && ['cli', 'custom-cli'].includes(body.kind.trim().toLowerCase())) {
          await refreshCliPathCacheAsync({ bins: [body.command.trim()] });
        }
        if (action === 'test') {
          const [, driverProbes] = await Promise.all([
            localLlmUrl ? apiClient.probeLocalHealth().catch(() => {}) : Promise.resolve(),
            probeDrivers().catch(() => null),
          ]);
          probes = driverProbes;
        }
        const isAddOrUpsert = action === 'add' || action === 'upsert';
        const isTeciApiTarget = body.provider === 'teci' || body.id === 'acc-teci-api';
        const hasSecretWrite = Object.prototype.hasOwnProperty.call(body, 'apiKey');
        const teloginsFingerprint = () => {
          const pub = teloginsStore.getPublicSnapshot({
            localLlmReachable: apiClient.telemetry.localLlmReachable,
          });
          const stripVolatile = (val) => {
            if (Array.isArray(val)) return val.map(stripVolatile);
            if (val && typeof val === 'object') {
              const out = {};
              for (const k of Object.keys(val).sort()) {
                if (k === 'lastCheckedAt' || k === 'generatedAt' || k === 'probedAt' || k === 'updatedAt') continue;
                out[k] = stripVolatile(val[k]);
              }
              return out;
            }
            return val;
          };
          const rawTeciKey = isTeciApiTarget ? String(teloginsStore.getEffectiveApiKey?.() || '') : '';
          return JSON.stringify({
            pub: stripVolatile(pub),
            byoUrl: enabledByoUrl(),
            teciNodes: state.teciNodes,
            teciNodesSaved: state.teciNodesSaved,
            apiStatus: apiClient.getApiStatus(),
            teciKeyHash: rawTeciKey ? crypto.createHash('sha256').update(rawTeciKey).digest('hex') : '',
          });
        };
        const beforeFingerprint = isAddOrUpsert && !hasSecretWrite ? teloginsFingerprint() : null;
        const previousByoUrl = enabledByoUrl();
        const mutation = teloginsStore.applyMutation(body, {
          probes,
          localLlmReachable: apiClient.telemetry.localLlmReachable,
        });
        if (!mutation.ok) {
          return sendJson(res, mutation.status || 400, {
            ok: false,
            error: mutation.error,
            message: mutation.message || mutation.error,
          });
        }
        if (enabledByoUrl() !== previousByoUrl) {
          byoProbeGeneration++;
          reachableByoUrl = '';
        }
        syncProvidersFromTelogins();
        recomputeTxLayer();
        const prevTeciN = state.teciNodes;
        const nextTeciPol = currentTeciNodesPolicy(state);
        state.teciNodesSaved = nextTeciPol.savedNodes;
        state.teciNodes = nextTeciPol.effectiveNodes;
        if (nextTeciPol.effectiveNodes !== prevTeciN) {
          try { persistFleetPolicy(); } catch {}
          if (nextTeciPol.effectiveNodes > 0) void runResourceSweep().catch(() => {});
        }
        const unchangedMutation = beforeFingerprint !== null && teloginsFingerprint() === beforeFingerprint;
        if (!unchangedMutation) {
          saveState();
          store.appendEvent({
            type: 'telogins_mutated',
            action: mutation.action,
            apiStatus: apiClient.getApiStatus(),
          });
        }
        const snapshot = fullSnapshot();
        if (!unchangedMutation) {
          broadcast('state', snapshot);
          resumeSubscriptionWork();
        }
        return sendJson(res, 200, {
          ok: true,
          ...(unchangedMutation ? { unchanged: true } : {}),
          action: mutation.action,
          result: mutation.result,
          apiStatus: snapshot.apiStatus,
          apiClient: snapshot.apiClient,
          telogins: snapshot.telogins,
          state: snapshot,
        });
      }

      if (req.method === 'POST' && pathname === '/api/teci-api/health') {
        const body = await readJsonBody(req);
        const probe = await probeTeciApiHealthOnDemand({
          urlOverride: typeof body.url === 'string' ? body.url : (typeof body.apiUrl === 'string' ? body.apiUrl : ''),
          timeoutMs: 4000,
        });
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, probe.probed ? 200 : 400, {
          ok: Boolean(probe.reachable),
          probe,
          state: snap,
        });
      }

      if (req.method === 'POST' && pathname === '/api/byo-local/health') {
        const body = await readJsonBody(req);
        const probe = await probeByoLocalHealthOnDemand({
          urlOverride: typeof body.url === 'string' ? body.url : '',
          timeoutMs: 2000,
        });
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, probe.probed ? 200 : 400, {
          ok: Boolean(probe.reachable),
          probe,
          state: snap,
        });
      }

      if (req.method === 'GET' && pathname === '/api/connect') {
        return sendJson(res, 200, {
          ok: true,
          connect: teloginsStore.getConnectConfig(),
        });
      }

      if (req.method === 'POST' && pathname === '/api/connect') {
        const body = await readJsonBody(req);
        const mutation = teloginsStore.applyMutation({ action: 'set_connect', ...body }, {
          localLlmReachable: apiClient.telemetry.localLlmReachable,
        });
        if (!mutation.ok) {
          return sendJson(res, mutation.status || 400, {
            ok: false,
            error: mutation.error,
            message: mutation.message || mutation.error,
          });
        }
        syncProvidersFromTelogins();
        saveState();
        connectHub.sync().catch(() => {});
        store.appendEvent({
          type: 'connect_updated',
          enabled: mutation.result.enabled,
          mode: mutation.result.mode,
        });
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 200, {
          ok: true,
          connect: mutation.result,
          state: snap,
        });
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.teharnessPatches = url.searchParams.get('patch') === '1';
        flushPendingStateForConnect();
        if (sseClients.size === 0) {
          const { serverTime, snapshotVersion, ...rest } = fullSnapshot();
          const body = scrubWorkerRunTokens(JSON.stringify(rest));
          if (body !== lastStateBody) pushStateNow({ serverTime, snapshotVersion, body });
        }
        const rawSinceSeq = url.searchParams.get('sinceSeq');
        const sinceSeq = rawSinceSeq !== null && /^\d+$/.test(rawSinceSeq) ? Number(rawSinceSeq) : null;
        const rawSinceInstance = url.searchParams.get('sinceInstance');
        const instanceMatches = !rawSinceInstance || rawSinceInstance === snapshotInstance;
        if (res.teharnessPatches && sinceSeq !== null && sinceSeq > 0 && instanceMatches) {
          if (sinceSeq === stateSeq) {
            res.teharnessSeq = stateSeq;
            try { res.write(`: synced ${stateSeq}\n\n`); } catch { return; }
          } else {
            const chain = catchUpPatchesSince(sinceSeq, stateSeq, lastStateFull.length);
            if (chain && chain.length > 0) {
              for (const entry of chain) writeFrame(res, entry.frame, entry.seq);
            } else {
              writeFrame(res, lastStateFull, stateSeq);
            }
          }
        } else {
          writeFrame(res, lastStateFull, stateSeq);
        }
        res.on('drain', () => {
          if (!res.teharnessStale) return;
          res.teharnessStale = false;
          if (lastStateFull) writeFrame(res, lastStateFull, stateSeq);
        });
        sseClients.add(res);
        scheduleGitRefresh();
        const keepalive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepalive);
            sseClients.delete(res);
          }
        }, 15000);
        req.on('close', () => {
          clearInterval(keepalive);
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/connect/this-computer') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error: 'request_refused'});
        return sendJson(res, 200, {ok: true, ...(await connectHub.status())});
      }

      if (req.method === 'POST' && pathname === '/api/connect/this-computer') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error: 'request_refused'});
        const body = await readJsonBody(req);
        const started = await connectHub.startPairing({name: typeof body.name === 'string' ? body.name : undefined});
        if (!started.ok) return sendJson(res, started.status || 400, {ok: false, error: started.error, message: started.message});
        return sendJson(res, 200, {ok: true, pairing: started.pairing});
      }

      if (req.method !== 'GET' && req.method !== 'POST' && pathname === '/api/connect/this-computer') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error: 'request_refused'});
        return sendJson(res, 405, {error: 'method_not_allowed'});
      }

      if (pathname === '/api/connected-computers') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error: 'request_refused'});
        if (req.method !== 'GET') return sendJson(res, 405, {error: 'method_not_allowed'});
        if ([...url.searchParams.keys()].some(key => key !== 'workspaceId') || url.searchParams.size > 1)
          return sendJson(res, 400, {error: 'unexpected_query'});
        const id = url.searchParams.get('workspaceId') ?? state.defaultWorkspaceId;
        if (!state.workspaces.some(ws => ws.id === id)) return sendJson(res, 404, {error: 'workspace_not_found'});
        const inventory = await workspaceInventory(id);
        if (inventory.status === 200 && Array.isArray(inventory.body?.devices)) {
          inventory.body.devices.push(...await connectHub.devices());
        }
        return sendJson(res, inventory.status, inventory.body);
      }

      if (req.method === 'GET' && pathname === '/api/fleet') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const includeOptions = url.searchParams.get('options') === '1';
        const detail = await fleetHubBridge.getDetailedStatus({ includeOptions, refreshLiveContracts: true });
        return sendJson(res, 200, { ok: true, fleet: detail });
      }

      if (req.method === 'GET' && pathname === '/api/fleet/placement') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const wsId = (url.searchParams.get('workspaceId') || '').trim()
          || state.leads.find((l) => l.id === state.activeLeadId)?.workspaceId
          || state.defaultWorkspaceId
          || state.workspaces[0]?.id
          || null;
        const ws = state.workspaces.find((w) => w.id === wsId) || state.workspaces[0] || null;
        const wsAllowed = Array.isArray(ws?.allowedWorkerComputers) ? ws.allowedWorkerComputers : [];
        const stubComputerId = (ws?.computerId && (!wsAllowed.length || wsAllowed.includes(ws.computerId)))
          ? ws.computerId
          : (wsAllowed[0] || LOCAL_COMPUTER_ID);
        const stubFolder = (Array.isArray(ws?.folders)
          ? ws.folders.find((f) => f?.computerId === stubComputerId && typeof f?.path === 'string' && f.path.trim())?.path?.trim()
          : '') || ws?.path || '';
        const leadStub = {
          id: 'placement-preview',
          workspaceId: ws?.id || wsId,
          computerId: stubComputerId,
          workspace: stubFolder,
          provider: url.searchParams.get('provider') || 'auto',
          mode: 'ACT',
        };
        const previewBody = {
          objective: url.searchParams.get('objective') || 'Run independent verification task',
          effort: url.searchParams.get('effort') || '',
          provider: url.searchParams.get('provider') || '',
          folder: url.searchParams.get('folder') || '',
        };
        const ignoreFleetOff = url.searchParams.get('preview') === '1' || url.searchParams.get('ignoreFleetOff') === '1';
        const result = await resolveAutoWorkerTarget({ lead: leadStub, body: previewBody, delegation: false, ignoreFleetOff });
        return sendJson(res, 200, {
          ok: true,
          workspaceId: leadStub.workspaceId,
          fleetMode: state.fleetMode,
          ignoreFleetOff,
          chosenComputerId: result.computerId,
          chosenLabel: result.connectComp?.label || result.sshComp?.name || displayComputerName(result.computerId),
          transport: result.connectComp ? 'ToolsEnabled Connect' : (result.sshComp ? 'SSH' : 'local'),
          folder: result.folder,
          decision: result.decision,
          candidates: result.candidates,
        });
      }

      if (req.method === 'POST' && pathname === '/api/fleet') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        {
          const body = await readJsonBody(req);
          const action = String(body?.action || '').trim().toLowerCase();
          if (action === 'reconcile' || action === 'sync') {
            await fleetHubBridge.ensureStarted();
            const synced = await fleetHubBridge.reconcileFraComputers();
            const snap = fullSnapshot();
            broadcast('state', snap);
            return sendJson(res, 200, { ok: true, action: 'reconcile', ...synced, fleet: fleetHubBridge.getQuickSummary(), state: snap });
          }
          if (action === 'set-allow-workers') {
            const out = await applyComputerAllowWorkers({
              id: body.id,
              computerId: body.computerId,
              pairId: body.pairId,
              allowWorkers: body.allowWorkers,
              req,
            });
            return sendJson(res, out.ok ? 200 : (out.status || 400), out);
          }
          if (action === 'options') {
            const out = await fleetHubBridge.callTool('fleet.contract.options', {}, { timeoutSec: 30 });
            return sendJson(res, out.ok ? 200 : 400, { ok: out.ok, ...out.data });
          }
          if (action === 'plan-split' || action === 'split-plan') {
            const target = body?.contract || body?.graph;
            if (!target || typeof target !== 'object') {
              return sendJson(res, 400, { ok: false, error: 'missing_contract' });
            }
            const teciPol = currentTeciNodesPolicy(state);
            const plan = buildQuotaSaverSplitPlan(target, {
              preset: body.preset || state.activationLayer?.preset || 'auto',
              teciApiEnabled: teciPol.apiActive,
              teciNodes: teciPol.effectiveNodes,
              policyMode: state.offloadPolicy?.mode || 'auto',
              workspaceDir: typeof body.folder === 'string' && body.folder.trim()
                ? expandLocalPath(body.folder.trim())
                : (expandLocalPath(state.leads.find((l) => l.id === state.activeLeadId)?.workspace) || ROOT_DIR),
            });
            return sendJson(res, 200, { ok: true, plan });
          }
          if (action === 'submit-split' || action === 'execute-split') {
            const target = body?.contract || body?.graph;
            if (!target || typeof target !== 'object') {
              return sendJson(res, 400, { ok: false, error: 'missing_contract' });
            }
            const lead = (body.leadId ? state.leads.find((l) => l.id === body.leadId) : null)
              || state.leads.find((l) => l.id === state.activeLeadId)
              || state.leads[0]
              || null;
            const folder = typeof body.folder === 'string' && body.folder.trim()
              ? expandLocalPath(body.folder.trim())
              : (expandLocalPath(target?.scope?.folder || lead?.workspace) || ROOT_DIR);
            const teciPol = currentTeciNodesPolicy(state);
            const plan = buildQuotaSaverSplitPlan(target, {
              preset: body.preset || state.activationLayer?.preset || 'auto',
              teciApiEnabled: teciPol.apiActive,
              teciNodes: teciPol.effectiveNodes,
              policyMode: state.offloadPolicy?.mode || 'auto',
              workspaceDir: folder,
            });
            activeTeciSplitCount += 1;
            let execution;
            try {
              execution = await executeQuotaSaverSplitPlan({
                plan,
                cwd: folder,
                apiClient,
                fleetBudget,
                getEffectiveTeciNodes: () => currentTeciNodesPolicy(state).effectiveNodes,
                recordRealOffloadOutcome,
                onTeciEscalation: (reason, nodeObj) => noteTeciEscalation(reason, nodeObj),
                onTeciSuccess: () => {
                  apiClient.recordTeciVerifiedSuccess(state.activationLayer);
                  recomputeTxLayer();
                },
                lead,
                executeFrontierNode: async ({ node, dependencyOutputs, fallbackFrom, fallbackReason }) => {
                  if (fleetHubBridge.enabled && body.useFleetHub !== false) {
                    const depSummary = dependencyOutputs.length
                      ? `\n\nVerified TECI context:\n${dependencyOutputs.map((d) => `- [${d.id}]: ${d.output}`).join('\n')}`
                      : '';
                    const subContract = {
                      objective: `${node.objective}${depSummary}`,
                      scope: node.scope || { mode: 'folder', access: node.mode === 'READ' ? 'read-only' : 'read-write', folder, prompt: node.title || node.id },
                      ...(Array.isArray(node.checks) && node.checks.length ? { checks: node.checks } : {}),
                    };
                    const key = `th-qs-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
                    const sub = await fleetHubBridge.submitContract({ idempotencyKey: key, contract: subContract });
                    const submittedId = sub?.data?.contract?.contractId || sub?.data?.contractId || null;
                    if (sub?.ok && submittedId && lead?.id) {
                      fleetHubBridge.watchLeadContract?.({ leadId: lead.id, contractId: submittedId, title: node.title || node.id });
                    }
                    return { ok: sub.ok, output: JSON.stringify(sub.data || {}), fallbackFrom, fallbackReason };
                  }
                  if (lead && state.execMode === 'live-cli' && body.dispatchFrontierWorkers === true) {
                    const depSummary = dependencyOutputs.length
                      ? `\n\nVerified TECI context:\n${dependencyOutputs.map((d) => `- [${d.id}]: ${d.output}`).join('\n')}`
                      : '';
                    const wOut = await workerRunner.dispatchWorker(lead, {
                      title: node.title || node.id,
                      objective: `${node.objective}${depSummary}`,
                      mode: node.mode || 'ACT',
                      folder,
                      _skipAutoTeci: true,
                    });
                    return { ok: wOut.ok, output: wOut.worker?.id || wOut.message || '', fallbackFrom, fallbackReason };
                  }
                  return {
                    ok: true,
                    output: `Frontier handoff ready for ${node.id}${fallbackFrom ? ` (fail-closed fallback from ${fallbackFrom}: ${fallbackReason})` : ''}`,
                    fallbackFrom,
                    fallbackReason,
                  };
                },
              });
            } finally {
              activeTeciSplitCount = Math.max(0, activeTeciSplitCount - 1);
            }
            saveState();
            const snap = fullSnapshot();
            broadcast('state', snap);
            return sendJson(res, execution.ok ? 200 : 422, { ok: execution.ok, ...execution, state: snap });
          }
          if (action === 'review') {
            if (!body?.contract || typeof body.contract !== 'object') return sendJson(res, 400, { ok: false, error: 'missing_contract' });
            const out = await fleetHubBridge.reviewContract(body.contract);
            return sendJson(res, out.ok ? 200 : 400, { ok: out.ok, review: out.data });
          }
          if (action === 'submit') {
            if (!body?.contract || typeof body.contract !== 'object') return sendJson(res, 400, { ok: false, error: 'missing_contract' });
            const key = String(body.idempotencyKey || `th-fleet-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
            const out = await fleetHubBridge.submitContract({ idempotencyKey: key, contract: body.contract });
            return sendJson(res, out.ok ? 200 : 422, { ok: out.ok, idempotencyKey: key, result: out.data });
          }
          if (action === 'inspect') {
            const out = await fleetHubBridge.inspectContract({
              contractId: body.contractId ? String(body.contractId) : '',
              idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : '',
              timeoutSec: 25,
            });
            return sendJson(res, out.ok ? 200 : 404, { ok: out.ok, contract: out.data });
          }
          return sendJson(res, 400, { ok: false, error: 'unknown_fleet_action' });
        }
      }

      if (req.method === 'GET' && pathname === '/api/computers/resources') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const wantRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
        const payload = await readAllComputerResources({ force: wantRefresh });
        return sendJson(res, 200, payload);
      }

      if (req.method === 'GET' && pathname === '/api/computers') {
        return sendJson(res, 200, {
          ok: true,
          computers: listAllComputers(),
          loadError: computersStore.getLoadError(),
        });
      }

      if (req.method === 'POST' && pathname === '/api/computers') {
        const body = await readJsonBody(req);
        const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
        if (action === 'upsert') {
          let result;
          try {
            result = computersStore.upsert(body);
          } catch (err) {
            return sendJson(res, err.status || 409, { ok: false, error: err.code || 'computers_error', message: err.message });
          }
          if (!result.ok) {
            return sendJson(res, result.status || 400, { ok: false, error: result.error, message: result.message });
          }
          let probe = null;
          let probeError = null;
          if (body.probe === true) {
            const pr = await computersStore.probe(result.computer.id, { folder: body.folder || null });
            if (pr.ok) probe = pr.probe;
            else probeError = { error: pr.error, message: pr.message, status: pr.status };
          }
          teloginsStore.recomputeHealth();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, {
            ok: true,
            action: 'upsert',
            computer: snap.computers.find((c) => c.id === result.computer.id) || computersStore.get(result.computer.id) || result.computer,
            probe,
            ...(probeError && { probeError }),
            computers: snap.computers,
            state: snap,
          });
        }
        if (action === 'remove') {
          const id = typeof body.id === 'string' ? body.id.trim() : '';
          const inUseBy = (state.leads || [])
            .filter((l) => (l.computerId || LOCAL_COMPUTER_ID) === id)
            .map((l) => l.name);
          let result;
          try {
            result = computersStore.remove(id, { inUseBy });
          } catch (err) {
            return sendJson(res, err.status || 409, { ok: false, error: err.code || 'computers_error', message: err.message });
          }
          if (!result.ok) {
            return sendJson(res, result.status || 400, { ok: false, error: result.error, message: result.message });
          }
          state.workspaces = state.workspaces.map(ws => {
            const computers = ws.computers.filter(member => member.computerId !== id);
            if (computers.length === ws.computers.length) return ws;
            return {
              ...ws,
              computers,
              allowedWorkerComputers: ws.allowedWorkerComputers.filter(memberId => memberId !== id),
              computerId: ws.computerId === id ? computers[0]?.computerId ?? null : ws.computerId,
            };
          });
          saveState();
          teloginsStore.recomputeHealth();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, {
            ok: true,
            action: 'remove',
            removedId: result.removedId,
            computers: snap.computers,
            state: snap,
          });
        }
        if (action === 'probe') {
          const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : LOCAL_COMPUTER_ID;
          const folder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : null;
          if (id === LOCAL_COMPUTER_ID) {
            const detection = teloginsStore.applyMutation({ action: 'test' });
            if (!detection.ok) return sendJson(res, detection.status, detection);
            const clis = localClisMap();
            const probe = {
              at: nowIso(),
              reachable: true,
              clis,
              home: '~',
              folder,
              folderExists: folder ? Boolean(expandLocalPath(folder)) : null,
              error: null,
              elapsedMs: 0,
            };
            const snap = fullSnapshot();
            broadcast('state', snap);
            return sendJson(res, 200, {
              ok: true,
              action: 'probe',
              computer: snap.computers.find((c) => c.id === LOCAL_COMPUTER_ID),
              probe,
              computers: snap.computers,
              state: snap,
            });
          }
          const result = await computersStore.probe(id, { folder });
          if (!result.ok) {
            return sendJson(res, result.status || 404, { ok: false, error: result.error, message: result.message });
          }
          teloginsStore.recomputeHealth();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, {
            ok: true,
            action: 'probe',
            computer: snap.computers.find((c) => c.id === id) || result.computer,
            probe: result.probe,
            computers: snap.computers,
            state: snap,
          });
        }
        if (action === 'set-allow-workers') {
          const out = await applyComputerAllowWorkers({
            id: body.id,
            computerId: body.computerId,
            pairId: body.pairId,
            allowWorkers: body.allowWorkers,
            req,
          });
          return sendJson(res, out.ok ? 200 : (out.status || 400), out);
        }
        if (action === 'set-passkey-target' || action === 'toggle-passkey-target') {
          if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
          const out = await passkeySharingManager.applyMutation({
            action: 'toggle-target',
            computerId: body.id || body.computerId || body.pairId,
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          });
          if (!out.ok) return sendJson(res, out.status || 400, out);
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, { ...out, state: snap });
        }
        return sendJson(res, 400, {
          ok: false,
          error: 'invalid_action',
          message: 'Use action "upsert", "remove", "probe", "set-allow-workers", or "toggle-passkey-target".',
        });
      }

      if (req.method === 'GET' && pathname === '/api/passkey-sharing') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const detail = await passkeySharingManager.getDetailedStatus({ refreshConnect: url.searchParams.get('refresh') !== '0' });
        return sendJson(res, 200, { ok: true, passkeySharing: detail });
      }

      if (req.method === 'POST' && pathname === '/api/passkey-sharing') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const body = await readJsonBody(req);
        const out = await passkeySharingManager.applyMutation(body);
        if (!out.ok) return sendJson(res, out.status || 400, out);
        store.appendEvent({
          type: 'passkey_sharing_updated',
          action: out.action,
          enabled: out.passkeySharing.enabled,
          sourceComputerId: out.passkeySharing.sourceComputerId,
          targetComputerIds: out.passkeySharing.targetComputerIds,
        });
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 200, { ...out, state: snap });
      }

      if (req.method === 'POST' && pathname === '/api/passkey-sharing/bridge/heartbeat') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const body = await readJsonBody(req);
        const out = passkeySharingManager.handleBridgeHeartbeat(body);
        return sendJson(res, out.ok ? 200 : (out.status || 400), out);
      }

      if (req.method === 'POST' && pathname === '/api/passkey-sharing/bridge/poll') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const body = await readJsonBody(req);
        const out = passkeySharingManager.handleBridgePoll(body);
        return sendJson(res, out.ok ? 200 : (out.status || 400), out);
      }

      if (req.method === 'POST' && pathname === '/api/passkey-sharing/bridge/keepalive') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const body = await readJsonBody(req);
        const out = passkeySharingManager.handleBridgeKeepalive(body);
        return sendJson(res, out.ok ? 200 : (out.status || 400), out);
      }

      if (req.method === 'POST' && pathname === '/api/passkey-sharing/bridge/respond') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, { ok: false, error: 'request_refused' });
        const body = await readJsonBody(req);
        const out = passkeySharingManager.handleBridgeRespond(body);
        return sendJson(res, out.ok ? 200 : (out.status || 400), out);
      }

      if (req.method === 'GET' && pathname === '/api/models') {
        return sendJson(res, 200, {
          ok: true,
          modelCatalog: modelCatalogInfo,
          providers: Object.fromEntries(
            Object.entries(instanceProviders).map(([k, p]) => [k, { id: p.id, name: p.name, short: p.short, models: structuredClone(p.models) }])
          ),
        });
      }

      if (req.method === 'POST' && pathname === '/api/models/reload') {
        const nextLoaded = loadModelCatalog(accessPath(stateDir));
        if (nextLoaded.info.error) {
          return sendJson(res, 400, {
            ok: false,
            error: 'models_json_invalid',
            message: nextLoaded.info.error,
            modelCatalog: modelCatalogInfo,
          });
        }
        modelCatalogLoaded = nextLoaded;
        modelCatalogInfo = nextLoaded.info;
        applyModelCatalog(nextLoaded.catalog, instanceProviders);
        syncProvidersFromTelogins();
        saveState();
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 200, {
          ok: true,
          modelCatalog: modelCatalogInfo,
          providers: snap.providers,
          state: snap,
        });
      }

      if (pathname === '/api/workspace-files' || pathname.startsWith('/api/workspace-files/')) {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error:'request_refused'});
        try {
          const filesContext = {stateDir, tesiProfile, req, res, url, bodyObject:readJsonBody, sendJson};
          if (req.method === 'GET' && pathname === '/api/workspace-files/computers') {
            await serveWorkspaceFiles({...filesContext, workspaceInventory: id => connectConfig.brokerUrl && connectConfig.tokenFile
              ? getConnectedComputers({...connectConfig, workspaceId:id}) : null});
            return;
          }
          if (await serveWorkspaceFiles(filesContext)) return;
          return sendJson(res, 404, {error:'Unknown workspace Files route'});
        } catch (error) {
          return sendJson(res, error.status || 503, {error:error.status ? error.message : 'Workspace Files unavailable'});
        }
      }
      if (pathname === '/api/tesi-workspaces') {
        if (!allowsDeviceInventory(req)) return sendJson(res, 403, {error: 'request_refused'});
        if (req.method !== 'GET' || url.search) return sendJson(res, 400, {error: 'unexpected_request'});
        try {
          const {status, body} = await readBrowserTesiCatalog(tesiProfile, req.headers.cookie, url.hostname);
          return sendJson(res, status, body);
        } catch {
          return sendJson(res, 503, {error: 'tesi_catalog_unavailable'});
        }
      }
      if (req.method === 'GET' && pathname === '/api/workspaces/isolation-host') {
        const host = probeMicroVmHost(process.env, stateDir);
        let registry = { version: 1, workspaces: {} };
        try { registry = readIsolationRegistry(stateDir); } catch {}
        const runningVms = microVmRuntime.listRunningWorkspaceVms();
        // What each tier actually encrypts at rest today (docs/WORKSPACE-ISOLATION.md).
        const atRestEncryption = { standard: 'host-disk', 'encrypted-folder': 'host-disk', 'microvm-luks2': 'luks2' };
        return sendJson(res, 200, { ok: true, microVmMode: Boolean(state.microVmMode), host, registry, runningVms, atRestEncryption });
      }

      const wsRuntimeMatch = pathname.match(/^\/api\/workspaces\/([a-zA-Z0-9_-]+)\/runtime(?:\/(start|stop|exec))?$/);
      if (wsRuntimeMatch) {
        const wsId = wsRuntimeMatch[1];
        const sub = wsRuntimeMatch[2] || '';
        const wsObj = state.workspaces?.find((w) => w.id === wsId);
        if (!wsObj) return sendJson(res, 404, { ok: false, error: 'workspace_not_found' });

        if (!sub && req.method === 'GET') {
          try {
            let vm = microVmRuntime.getWorkspaceVmStatus(wsId);
            if (!vm.running) {
              const adopted = await microVmRuntime.probeExistingDiskRuntime(wsId);
              if (adopted) vm = microVmRuntime.getWorkspaceVmStatus(wsId);
            }
            let liveProbe = null;
            if (vm.running && url.searchParams.get('probe') === '1') {
              try {
                liveProbe = await microVmRuntime.callWorkspaceVmPortal(wsId, 'status', {}, { timeoutMs: 5000 });
                vm = microVmRuntime.getWorkspaceVmStatus(wsId);
              } catch (err) {
                liveProbe = { ok: false, error: err.message };
              }
            }
            return sendJson(res, 200, {
              ok: true,
              workspaceId: wsId,
              isolationMode: wsObj.isolationMode || 'standard',
              knowledgeMode: wsObj.knowledgeMode || workspaceKnowledgeMode(wsObj),
              fencedFolder: wsObj.fencedFolder || null,
              microvm: vm,
              ...(liveProbe ? { liveProbe } : {}),
              keyring: inspectWorkspaceKeyring(stateDir, wsId),
              // Only the LUKS2 MicroVM tier encrypts workspace files on disk; Tier 2 keeps a keyring and a fence.
              filesEncryptedAtRest: (wsObj.isolationMode || 'standard') === 'microvm-luks2',
            });
          } catch (err) {
            return sendJson(res, err.status || 500, { ok: false, error: err.code || 'runtime_status_failed', message: err.message });
          }
        }

        if (sub === 'start' && req.method === 'POST') {
          const body = await readJsonBody(req);
          try {
            if (!state.microVmMode && body.enableMicroVmMode !== true && wsObj.isolationMode !== 'microvm-luks2') {
              return sendJson(res, 409, {
                ok: false,
                error: 'microvm_mode_disabled',
                message: 'MicroVM Mode is off in Settings. Enable microVmMode first or pass enableMicroVmMode: true.',
              });
            }
            if (body.enableMicroVmMode === true && !state.microVmMode) {
              state.microVmMode = true;
            }
            if (wsObj.isolationMode !== 'microvm-luks2') {
              assertWorkspaceIsolationMode(stateDir, wsId, 'microvm-luks2');
              wsObj.isolationMode = 'microvm-luks2';
              if (body.knowledgeMode === 'isolated' || body.knowledgeMode === 'host') {
                wsObj.knowledgeMode = body.knowledgeMode;
              } else if (!wsObj.knowledgeMode) {
                wsObj.knowledgeMode = 'isolated';
              }
              if (typeof body.isolatedVault === 'boolean') {
                wsObj.isolatedVault = body.isolatedVault;
              } else if (wsObj.isolatedVault === undefined) {
                wsObj.isolatedVault = true;
              }
              registerProtectedWorkspace(stateDir, wsId, { mode: 'microvm-luks2', label: wsObj.name || wsId });
              saveState();
            }
            const vm = await microVmRuntime.startWorkspaceVm(wsId, {
              diskSizeMiB: Number(body.diskSizeMiB) || 512,
              memMiB: Number(body.memMiB) || 384,
              vcpus: Number(body.vcpus) || 2,
              label: wsObj.name || wsId,
            });
            broadcast('state', fullSnapshot());
            return sendJson(res, 200, { ok: true, workspaceId: wsId, isolationMode: wsObj.isolationMode, vm });
          } catch (err) {
            return sendJson(res, err.status || 500, { ok: false, error: err.code || 'microvm_start_failed', message: err.message });
          }
        }

        if (sub === 'stop' && req.method === 'POST') {
          try {
            const vm = await microVmRuntime.stopWorkspaceVm(wsId);
            broadcast('state', fullSnapshot());
            return sendJson(res, 200, { ok: true, workspaceId: wsId, vm });
          } catch (err) {
            return sendJson(res, err.status || 500, { ok: false, error: err.code || 'microvm_stop_failed', message: err.message });
          }
        }

        if (sub === 'exec' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const op = String(body.op || 'exec').trim().toLowerCase();
          if (!['ping', 'status', 'list', 'read', 'write', 'delete', 'exec'].includes(op)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_portal_op', message: 'op must be ping, status, list, read, write, delete, or exec.' });
          }
          try {
            const result = await microVmRuntime.callWorkspaceVmPortal(wsId, op, {
              path: body.path,
              data: body.data ?? body.content,
              command: body.command,
              cwd: body.cwd,
              timeoutMs: body.timeoutMs,
            }, { timeoutMs: Math.max(1000, Math.min(300000, Number(body.timeoutMs) || 30000)) });
            return sendJson(res, 200, { ok: true, workspaceId: wsId, op, result });
          } catch (err) {
            return sendJson(res, err.status || 500, { ok: false, error: err.code || 'microvm_portal_failed', message: err.message });
          }
        }
      }

      const wsEncMatch = pathname.match(/^\/api\/workspaces\/([a-zA-Z0-9_-]+)\/encryption$/);
      if (wsEncMatch) {
        const wsId = wsEncMatch[1];
        const wsObj = state.workspaces?.find((w) => w.id === wsId);
        if (!wsObj) return sendJson(res, 404, { ok: false, error: 'workspace_not_found' });
        if (req.method === 'GET') {
          try {
            return sendJson(res, 200, {
              ok: true,
              isolationMode: wsObj.isolationMode || 'standard',
              keyring: inspectWorkspaceKeyring(stateDir, wsId),
            });
          } catch (err) {
            return sendJson(res, err.status || 500, { ok: false, error: err.code || 'keyring_read_failed', message: err.message });
          }
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const action = String(body.action || '').trim().toLowerCase();
          try {
            let keyring;
            if (action === 'init') {
              keyring = initWorkspaceKeyring({
                stateDir,
                workspaceId: wsId,
                ownerMemberId: body.memberId || 'owner',
                ownerSecret: body.secret,
              });
            } else if (action === 'grant') {
              keyring = grantWorkspaceKeyMember({
                stateDir,
                workspaceId: wsId,
                granterMemberId: body.granterMemberId || 'owner',
                granterSecret: body.granterSecret,
                newMemberId: body.memberId,
                newMemberSecret: body.secret,
              });
            } else if (action === 'revoke') {
              keyring = revokeWorkspaceKeyMember({
                stateDir,
                workspaceId: wsId,
                revokerMemberId: body.revokerMemberId || 'owner',
                revokerSecret: body.revokerSecret,
                targetMemberId: body.memberId,
              });
            } else {
              return sendJson(res, 400, { ok: false, error: 'invalid_encryption_action', message: 'action must be init, grant, or revoke.' });
            }
            return sendJson(res, 200, { ok: true, action, keyring });
          } catch (err) {
            return sendJson(res, err.status || 400, { ok: false, error: err.code || 'workspace_encryption_error', message: err.message });
          }
        }
      }

      if (req.method === 'GET' && pathname === '/api/workspaces') {
        return sendJson(res, 200, {
          ok: true,
          defaultWorkspaceId: state.defaultWorkspaceId, workspaces: state.workspaces,
        });
      }

      const wsMatch = pathname.match(/^\/api\/workspaces\/([a-zA-Z0-9_-]+)$/);
      if ((req.method === 'POST' && pathname === '/api/workspaces') || (wsMatch && req.method === 'PATCH')) {
        const body = await readJsonBody(req);
        const id = wsMatch?.[1] ?? body.id ?? newWorkspaceId();
        // Re-read the current membership after earlier edits to this workspace finish.
        const writeKey = typeof id === 'string' ? id.trim() : id;
        const previous = workspaceWrites.get(writeKey) ?? Promise.resolve();
        const write = previous.catch(() => {}).then(() => updateWorkspace(req, res, id, body, wsMatch));
        workspaceWrites.set(writeKey, write);
        try {
          return await write;
        } finally {
          if (workspaceWrites.get(writeKey) === write) workspaceWrites.delete(writeKey);
        }
      }

      if (req.method === 'POST' && pathname === '/api/feedback') {
        const body = await readJsonBody(req);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (!message) {
          return sendJson(res, 400, {
            ok: false,
            error: 'empty_feedback',
            message: 'Please enter a feedback message.',
          });
        }
        const cleanEmail = typeof body.email === 'string' && body.email.trim()
          ? body.email.trim().slice(0, 160)
          : null;
        const record = {
          id: `fb_${crypto.randomBytes(4).toString('hex')}`,
          at: nowIso(),
          to: 'support@toolsenabled.ai',
          category: typeof body.category === 'string' && body.category.trim() ? body.category.trim().slice(0, 40) : 'general',
          surface: typeof body.surface === 'string' && body.surface.trim() ? body.surface.trim().slice(0, 24) : 'unknown',
          email: cleanEmail,
          message: scrubSecrets(message.slice(0, 4000)),
        };
        const feedbackFile = path.join(stateDir, 'feedback.jsonl');
        fs.appendFileSync(accessPath(feedbackFile), `${JSON.stringify(record)}\n`, { mode: 0o600 });
        try { fs.chmodSync(accessPath(feedbackFile), 0o600); } catch {}
        store.appendEvent({
          type: 'feedback_saved_locally',
          id: record.id,
          category: record.category,
          surface: record.surface,
          hasEmail: Boolean(cleanEmail),
        });
        return sendJson(res, 200, {
          ok: true,
          id: record.id,
          savedLocally: true,
          to: 'support@toolsenabled.ai',
        });
      }

      if (pathname === '/api/launch-limits' && ['GET', 'POST'].includes(req.method)) {
        const patch = req.method === 'POST' ? await readJsonBody(req) : null;
        const scope = {
          workspaceId: url.searchParams.get('workspaceId') || null,
          computerId: url.searchParams.get('computerId') || null,
        };
        const workspace = state.workspaces.find(ws => ws.id === scope.workspaceId);
        if (scope.workspaceId && !workspace) return sendJson(res, 404, { ok: false, error: 'workspace_not_found' });
        if (scope.computerId) {
          const allowed = workspace
            ? workspace.allowedWorkerComputers?.includes(scope.computerId)
            : computersStore.exists(scope.computerId)
              || Boolean(findConnectLeadComputerSync(scope.computerId))
              || state.workspaces.some(ws => ws.allowedWorkerComputers?.includes(scope.computerId));
          if (!allowed) return sendJson(res, 404, { ok: false, error: 'computer_not_in_scope',
            message: 'Choose a launch computer available to this workspace.' });
        }
        if (req.method === 'POST') {
          const scoped = Boolean(scope.workspaceId || scope.computerId);
          if (!patch || Array.isArray(patch) || typeof patch !== 'object'
            || Object.entries(patch).some(([field, value]) =>
              !Object.hasOwn(launchFields, field) || (value !== null || !scoped) && !launchFields[field](value))) {
            return sendJson(res, 400, { ok: false, error: 'invalid_resource_setting',
              message: 'Enter a valid positive limit. An empty override uses the default.' });
          }
          const previous = state.launchOverrides;
          const defaults = launchDefaults(state);
          if (scoped) {
            const limits = { ...previous.find(rule => launchScopeEquals(rule, scope))?.limits };
            for (const [field, value] of Object.entries(patch)) {
              if (value === null) delete limits[field];
              else limits[field] = value;
            }
            state.launchOverrides = previous.filter(rule => !launchScopeEquals(rule, scope));
            if (Object.keys(limits).length) state.launchOverrides.push({ ...scope, limits });
          } else {
            Object.assign(state, patch);
          }
          if (!store.saveSync(state)) {
            state.launchOverrides = previous;
            Object.assign(state, defaults);
            return sendJson(res, 503, { ok: false, error: 'launch_limits_not_saved', message: 'Could not save launch limits.' });
          }
          void runResourceSweep().catch(console.error);
          broadcast('state');
        }
        return sendJson(res, 200, { ok: true, ...launchLimitsView(scope) });
      }

      if (req.method === 'GET' && pathname === '/api/settings') {
        const currentSettings = {
          execMode: state.execMode,
          uiTheme: ['dark', 'light'].includes(state.uiTheme) ? state.uiTheme : 'dark',
          turnTimeoutSec: state.turnTimeoutSec,
          maxTurnTimeoutContinuations: state.doctorPolicy?.maxTurnTimeoutContinuations
            ?? defaultDoctorPolicy().maxTurnTimeoutContinuations,
          actPermission: state.actPermission,
          microVmMode: Boolean(state.microVmMode),
          automaticComputeManagement: state.automaticComputeManagement !== false,
          autoManageLeads: Boolean(state.autoManageLeads),
          resumeOnRestart: state.resumeOnRestart,
          approvalTimeoutSec: state.approvalTimeoutSec,
          maxLoadPerCore: state.maxLoadPerCore,
          maxCpuPercent: state.maxCpuPercent,
          currentCpuPercent: currentCpuPercent(),
          maxConcurrentClis: state.maxConcurrentClis,
          remoteFallbackSec: state.remoteFallbackSec,
          offloadPolicy: state.offloadPolicy?.mode || 'auto',
          offloadMode: state.offloadPolicy?.mode || 'auto',
          sideChatsExplicit: Boolean(state.sideChatsExplicit),
          fleetLimits: normalizeFleetLimits(state.fleetLimits),
          fleetMode: state.fleetMode,
          fleetCustomLimit: state.fleetCustomLimit,
          teciNodes: currentTeciNodesPolicy(state).effectiveNodes,
          teciNodesSaved: currentTeciNodesPolicy(state).savedNodes,
          teciNodesActive: activeTeciNodeCount(),
          teciApiActive: currentTeciNodesPolicy(state).apiActive,
        };
        return sendJson(res, 200, {
          ok: true,
          ...currentSettings,
          settings: currentSettings,
        });
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        if (outdatedSelection(req, Boolean(body.activeLeadId), Array.isArray(body.sideLeadIds))) {
          delete body.activeLeadId;
          delete body.sideLeadIds;
          if (!Object.keys(body).length) return sendJson(res, 200, { ok: true, superseded: true, state: fullSnapshot() });
        }
        if (body.approvalTimeoutSec !== undefined && !validApprovalTimeout(body.approvalTimeoutSec)) {
          return sendJson(res, 400, { ok: false, error: 'invalid_approval_timeout',
            message: `Approval wait must be an integer from 1 to ${MAX_APPROVAL_TIMEOUT_SEC} seconds.` });
        }
        if (body.turnTimeoutSec !== undefined && parseTurnTimeoutSec(body.turnTimeoutSec) === undefined) {
          return sendJson(res, 400, { ok: false, error: 'invalid_turn_timeout',
            message: 'Turn time limit must be "unlimited" (or 0), a number of seconds, or a duration such as 90m, 2h or 1d.' });
        }
        if (body.maxTurnTimeoutContinuations !== undefined && parseMaxContinuations(body.maxTurnTimeoutContinuations) === undefined) {
          return sendJson(res, 400, { ok: false, error: 'invalid_turn_continuations',
            message: 'Automatic continuations must be "unlimited" or a whole number from 0.' });
        }
        if (body.maxCpuPercent !== undefined && !validCpuLimit(body.maxCpuPercent)) {
          return sendJson(res, 400, { ok: false, error: 'invalid_resource_setting',
            message: 'CPU launch limit must be a whole percentage from 1 to 100.' });
        }
        if (body.maxLoadPerCore !== undefined && !validLoadSetting(body.maxLoadPerCore)) {
          return sendJson(res, 400, { ok: false, error: 'invalid_resource_setting', message: 'Load per CPU must be a positive number.' });
        }
        for (const field of ['maxConcurrentClis', 'remoteFallbackSec']) {
          if (body[field] !== undefined && !validCapacitySetting(body[field])) {
            return sendJson(res, 400, { ok: false, error: 'invalid_resource_setting', message: `${field} must be a positive integer.` });
          }
        }
        // maxWorkersPerLead / maxWorkersPerTurn from older clients are ignored: those limits no longer exist.
        const hasFleetMode = Object.hasOwn(body, 'fleetMode');
        const hasFleetCustomLimit = Object.hasOwn(body, 'fleetCustomLimit');
        const resolvedFleetMode = hasFleetMode ? resolveParallelismAlias(body.fleetMode) : null;
        if ((hasFleetMode && !resolvedFleetMode)
          || (hasFleetCustomLimit && body.fleetCustomLimit !== null
            && (!Number.isSafeInteger(body.fleetCustomLimit) || body.fleetCustomLimit <= 0
              || (hasFleetMode && !isFleetMode(resolvedFleetMode))))) {
          return sendJson(res, 400, { ok: false, error: 'invalid_fleet_mode',
            message: 'Choose a Fleet mode (off, native, standard, efficient-fast, max-ship, twin) or a positive whole number of agents.' });
        }
        let validatedFleetLimits = null;
        if (Object.hasOwn(body, 'fleetLimits')) {
          const check = validateFleetLimitsPatch(body.fleetLimits);
          if (!check.ok) {
            return sendJson(res, 400, { ok: false, error: 'invalid_fleet_limits', field: check.invalidField, message: check.message });
          }
          validatedFleetLimits = check.value;
        }
        const hasTeciNodes = Object.hasOwn(body, 'teciNodes') || Object.hasOwn(body, 'teciNodesSaved');
        const rawTeciNodes = Object.hasOwn(body, 'teciNodes') ? body.teciNodes : body.teciNodesSaved;
        const parsedTeciNodes = hasTeciNodes ? parseTeciNodesValue(rawTeciNodes) : undefined;
        if (hasTeciNodes && parsedTeciNodes === undefined) {
          return sendJson(res, 400, {
            ok: false,
            error: 'invalid_teci_nodes',
            message: 'TECI max concurrent nodes (n) must be a whole number from 1 to 256.',
          });
        }
        if (body.resetDemo === true
          && (state.leads.some((lead) => leadIsBusy(lead) || lead.queue?.length) || deletingLeads.size)) {
          return sendJson(res, 409, { error: 'lead_work_pending', message: 'Finish or clear pending lead work before resetting the demo.' });
        }
        const rawOffloadPolicy = typeof body.offloadPolicy === 'string'
          ? body.offloadPolicy.trim()
          : (typeof body.offloadPolicy?.mode === 'string'
              ? body.offloadPolicy.mode.trim()
              : (typeof body.offloadMode === 'string' ? body.offloadMode.trim() : ''));
        const disableHosted = rawOffloadPolicy === 'frontier-only' || rawOffloadPolicy === 'local-only' || body.teciApiEnabled === false || body.optInTeciApi === false;
        // TECI API ON (TUI Alt+O, GUI policy buttons): turning a hosted route on must also enable the hosted API,
        // otherwise the chosen mode is saved but every worker still runs on the CLIs.
        const enableHosted = !disableHosted
          && (body.teciApiEnabled === true || body.optInTeciApi === true)
          && (!rawOffloadPolicy || rawOffloadPolicy === 'auto' || rawOffloadPolicy === 'teci-api');
        const wasHosted = teloginsStore.isTeciApiEnabled();
        if (disableHosted || (enableHosted && !wasHosted)) {
          const change = teloginsStore.applyMutation({ action: 'set_teci_api', enabled: enableHosted }, {
            localLlmReachable: apiClient.telemetry.localLlmReachable,
          });
          if (!change.ok) return sendJson(res, change.status, change);
        }
        // Keep the old state available until the whole settings change is committed.
        // Active turns hold references to individual leads, so retain those objects.
        const previous = state;
        if (body.resetDemo === true) {
          state = makeFreshState('preview');
          state.execMode = defaultExecMode;
          state.doctorPolicy = normalizeDoctorPolicyForServer(previous.doctorPolicy);
          state.workspaces = previous.workspaces;
          state.defaultWorkspaceId = previous.defaultWorkspaceId;
          if (previous.legacyWorkspaceCatalog) state.legacyWorkspaceCatalog = previous.legacyWorkspaceCatalog;
          for (const lead of state.leads) lead.workspaceId = state.defaultWorkspaceId;
        } else {
          state = { ...previous, board: [...previous.board], offloadPolicy: { ...previous.offloadPolicy },
            providers: structuredClone(previous.providers) };
        }
        if (body.resetDemo === true) {
          state.fleetMode = previous.fleetMode;
          state.fleetCustomLimit = previous.fleetCustomLimit;
          state.fleetLimits = previous.fleetLimits;
          state.teciNodesSaved = previous.teciNodesSaved;
          state.teciNodes = previous.teciNodes;
        }
        if (hasFleetMode || hasFleetCustomLimit) {
          const nextCustom = hasFleetCustomLimit ? (body.fleetCustomLimit ?? null) : null;
          const nextMode = resolvedFleetMode
            ?? (nextCustom !== null ? (isFleetMode(state.fleetMode) ? state.fleetMode : 'normal') : state.fleetMode);
          state.fleetMode = nextMode;
          state.fleetCustomLimit = isFleetMode(nextMode) ? nextCustom : null;
        }
        if (validatedFleetLimits) {
          state.fleetLimits = normalizeFleetLimits({ ...state.fleetLimits, ...validatedFleetLimits });
        }
        if (hasTeciNodes && parsedTeciNodes !== undefined) {
          state.teciNodesSaved = parsedTeciNodes;
        }
        if (typeof body.uiTheme === 'string' && ['dark', 'light'].includes(body.uiTheme.trim().toLowerCase())) {
          state.uiTheme = body.uiTheme.trim().toLowerCase();
        }
        if (typeof body.resumeOnRestart === 'boolean') state.resumeOnRestart = body.resumeOnRestart;
        if (body.approvalTimeoutSec !== undefined) state.approvalTimeoutSec = body.approvalTimeoutSec;
        if (body.maxCpuPercent !== undefined) state.maxCpuPercent = body.maxCpuPercent;
        if (body.maxLoadPerCore !== undefined) state.maxLoadPerCore = body.maxLoadPerCore;
        if (body.maxConcurrentClis !== undefined) state.maxConcurrentClis = body.maxConcurrentClis;
        if (body.remoteFallbackSec !== undefined) state.remoteFallbackSec = body.remoteFallbackSec;
        if (typeof body.execMode === 'string' && ['preview', 'live', 'live-cli'].includes(body.execMode.trim().toLowerCase())) {
          const nextMode = normalizeExecMode(body.execMode);
          if (nextMode !== state.execMode) {
            state.execMode = nextMode;
            addBoardActivity({
              id: `b_${crypto.randomBytes(3).toString('hex')}`,
              at: nowIso(),
              author: 'teharness',
              provider: 'teci',
              tag: 'MODE',
              text: nextMode === 'live-cli'
                ? 'Switched execution mode to Live CLI (structured local CLI / GPU drivers enabled).'
                : 'Switched execution mode to Preview (zero-token instant simulation).',
            });
          }
        }
        if (body.turnTimeoutSec !== undefined) state.turnTimeoutSec = parseTurnTimeoutSec(body.turnTimeoutSec);
        if (body.maxTurnTimeoutContinuations !== undefined) {
          doctorEngine.updatePolicy({ maxTurnTimeoutContinuations: parseMaxContinuations(body.maxTurnTimeoutContinuations) });
        }
        if (typeof body.actPermission === 'string' && ['ask', 'accept-edits', 'full'].includes(body.actPermission.trim())) {
          state.actPermission = body.actPermission.trim();
        }
        if (typeof body.microVmMode === 'boolean' && body.microVmMode !== Boolean(state.microVmMode)) {
          state.microVmMode = body.microVmMode;
          if (body.microVmMode) autoStartEnrolledMicroVms();
          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: 'teharness',
            provider: 'teci',
            tag: 'MODE',
            text: body.microVmMode
              ? 'Enabled MicroVM Mode (opt-in KVM + LUKS2 hardware isolation available for protected workspaces).'
              : 'Disabled MicroVM Mode (protected workspaces use lightweight Fenced Folders with a workspace key + OS fence; their files are not encrypted on disk).',
          });
        }
        if (typeof body.automaticComputeManagement === 'boolean') {
          state.automaticComputeManagement = body.automaticComputeManagement;
        }
        if (typeof body.autoManageLeads === 'boolean') {
          state.autoManageLeads = body.autoManageLeads;
          state.autoManageNote = body.autoManageLeads
            ? MANAGE_LEADS_NOTE
            : 'Direct mode active — you spawn and talk to each individual lead directly.';
          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: 'teharness',
            provider: 'teci',
            tag: 'MODE',
            text: body.autoManageLeads
              ? 'Switched to "Manage My Leads" (opt-in auto-coordinator enabled).'
              : 'Switched to Direct Leads mode (manual per-lead steering).',
          });
        }
        const selected = state.leads.find((lead) => lead.id === body.activeLeadId);
        const previousUnread = selected?.unread;
        if (selected) {
          state.activeLeadId = selected.id;
          selected.unread = 0;
        }
        if (Array.isArray(body.sideLeadIds)) {
          state.sideLeadIds = body.sideLeadIds
            .filter((id) => state.leads.some((l) => l.id === id))
            .slice(-1);
          state.sideChatsExplicit = true;
        }
        if (rawOffloadPolicy && ['auto', 'teci-api', 'teci-local', 'frontier-only', 'local-only'].includes(rawOffloadPolicy)) {
          state.offloadPolicy.mode = rawOffloadPolicy;
        }
        const nextTeciPol = currentTeciNodesPolicy(state);
        state.teciNodesSaved = nextTeciPol.savedNodes;
        state.teciNodes = nextTeciPol.effectiveNodes;
        const teciChanged = state.teciNodesSaved !== previous.teciNodesSaved || state.teciNodes !== previous.teciNodes;
        syncProvidersFromTelogins();
        trimBoard();
        if (!store.saveSync(state)) {
          if (selected) selected.unread = previousUnread;
          state = previous;
          if ((disableHosted || enableHosted) && teloginsStore.isTeciApiEnabled() !== wasHosted) {
            const restored = teloginsStore.applyMutation({ action: 'set_teci_api', enabled: wasHosted });
            if (!restored.ok) return sendJson(res, restored.status, restored);
          }
          return sendJson(res, 503, { ok: false, error: 'Could not save settings. Try again when storage is available.' });
        }
        if (hasFleetMode || hasFleetCustomLimit || validatedFleetLimits || hasTeciNodes || teciChanged || disableHosted || enableHosted || body.resetDemo === true) {
          try { persistFleetPolicy(); }
          catch {
            state.fleetMode = previous.fleetMode;
            state.fleetCustomLimit = previous.fleetCustomLimit;
            state.fleetLimits = previous.fleetLimits;
            state.teciNodesSaved = previous.teciNodesSaved;
            state.teciNodes = previous.teciNodes;
            saveState();
            return sendJson(res, 503, { ok: false, error: 'fleet_policy_unavailable',
              message: 'Could not save the hub Fleet policy.' });
          }
        }
        if (body.resetDemo === true) gitDiffCache.clear();
        if ((body.maxCpuPercent !== undefined && body.maxCpuPercent !== previous.maxCpuPercent)
          || (state.teciNodes > (previous.teciNodes || 0))) {
          void runResourceSweep().catch(console.error);
        }
        if (selected || Array.isArray(body.sideLeadIds) || body.resetDemo === true) {
          confirmSelection(req, Boolean(selected) || body.resetDemo === true, Array.isArray(body.sideLeadIds) || body.resetDemo === true);
        }
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 200, { ok: true, state: snap });
      }

        if (req.method === 'POST' && pathname === '/api/leads') {
        const body = await readJsonBody(req);
        const workspaceId = body.workspaceId === undefined ? state.defaultWorkspaceId : body.workspaceId;
        const linkedWorkspace = state.workspaces.find(ws => ws.id === workspaceId);
        if (!linkedWorkspace) return sendJson(res, 404, {error: 'workspace_not_found'});
        const rawReqComp = typeof body.computerId === 'string' ? body.computerId.trim() : '';
        const explicitAutoLead = rawReqComp.toLowerCase() === 'auto';
        const rawBodyFolder = (typeof body.workspace === 'string' && body.workspace.trim())
          || (typeof body.folder === 'string' && body.folder.trim())
          || '';
        const wsPrimaryPath = String(linkedWorkspace.path || linkedWorkspace.folders?.find(f => f.computerId === (linkedWorkspace.computerId || LOCAL_COMPUTER_ID))?.path || '').trim();
        const hasExplicitFolder = Boolean(rawBodyFolder);
        const isCustomSubfolder = Boolean(rawBodyFolder && rawBodyFolder !== wsPrimaryPath);
        const wsHasConnectPeers = Boolean(linkedWorkspace.computers?.some(m => m?.allowWorkers && String(m.computerId || '').startsWith('pair-')));
        const spillBlockedExplicitLocal = rawReqComp === LOCAL_COMPUTER_ID
          && state.automaticComputeManagement !== false
          && body.pinComputer !== true
          && !hasExplicitFolder
          && wsHasConnectPeers
          && !resources.check({ computerId: LOCAL_COMPUTER_ID, workspaceId }).ok;
        const autoOrOmittedComp = !rawReqComp || explicitAutoLead || spillBlockedExplicitLocal;
        const autoBalanceLead = explicitAutoLead || (state.automaticComputeManagement !== false && !hasExplicitFolder);
        if (!autoOrOmittedComp && (rawReqComp.startsWith('pair-') || rawReqComp.startsWith('device-'))) {
          await resolveConnectWorkerComputer(rawReqComp);
        } else if (autoOrOmittedComp && wsHasConnectPeers) {
          await fleetHubBridge.reconcileFraComputers().catch(() => null);
          const primaryId = linkedWorkspace.computerId || LOCAL_COMPUTER_ID;
          const primaryBlocked = !resources.check({ computerId: primaryId, workspaceId }).ok;
          if ((autoBalanceLead || primaryBlocked) && (!computerResourcesCache || (Date.now() - computerResourcesCache.atMs) > 30_000)) {
            await readAllComputerResources().catch(() => null);
          }
        }
        let computerId = autoOrOmittedComp ? null : rawReqComp;
        let autoLeadSpilled = false;
        if (autoOrOmittedComp) {
          const explicitProv = typeof body.provider === 'string' && body.provider.trim() && body.provider.trim().toLowerCase() !== 'auto'
            ? body.provider.trim()
            : null;
          const rawCandidatesAll = [...new Set([linkedWorkspace.computerId, ...(linkedWorkspace.allowedWorkerComputers || [])].filter(Boolean))];
          const activeConnectNames = new Set();
          for (const id of rawCandidatesAll) {
            if (id === LOCAL_COMPUTER_ID || computersStore.exists(id)) continue;
            const c = findConnectLeadComputerSync(id);
            if (c && c.status !== 'offline' && c.status !== 'paused') {
              const key = normComputerNameKey(c.label || c.name || displayComputerName(id));
              if (key) activeConnectNames.add(key);
            }
          }
          const rawCandidates = rawCandidatesAll.filter((id) => {
            if (id === LOCAL_COMPUTER_ID) return true;
            const sshComp = computersStore.get(id);
            if (!sshComp) return true;
            const key = normComputerNameKey(sshComp.name || sshComp.sshTarget || id);
            return !(key && activeConnectNames.has(key));
          });
          const leadCandidates = [];
          for (const id of rawCandidates) {
            const isLocal = id === LOCAL_COMPUTER_ID;
            const sshComp = !isLocal ? computersStore.get(id) : null;
            const connComp = !isLocal && !sshComp ? findConnectLeadComputerSync(id) : null;
            const folder = (id === linkedWorkspace.computerId && linkedWorkspace.path)
              || linkedWorkspace.folders?.find(f => f.computerId === id)?.path
              || connComp?.folder
              || sshComp?.probe?.home
              || undefined;
            const candidateWorkspace = (id === linkedWorkspace.computerId ? (body.workspace || body.folder || folder) : folder)
              || body.workspace || body.folder;
            const allowed = leadPlacementAllowed({ workspaceId, computerId: id, workspace: candidateWorkspace });
            const reachable = isLocal
              ? true
              : sshComp
                ? (sshComp.probe ? sshComp.probe.reachable !== false : true)
                : Boolean(connComp && isConnectWorkComputerEligible(connComp) && (state.execMode !== 'live-cli' || Boolean(getDirectConnectWorkTransport()) || fleetHubBridge.enabled));
            let supportsProvider = true;
            if (explicitProv) {
              if (!isLocal && ['ollama', 'teci', 'custom'].includes(explicitProv)) supportsProvider = false;
              else if (sshComp?.probe?.clis && VENDOR_TO_BIN[explicitProv] && sshComp.probe.clis[VENDOR_TO_BIN[explicitProv]] === false) supportsProvider = false;
              else if (connComp) {
                const provs = await connectComputerProviders(connComp, explicitProv);
                if (!provs.has(explicitProv)) supportsProvider = false;
              }
            }
            const reading = measure(id);
            const allowUnmeasured = Boolean(connComp) && resolveLaunchLimits(state, { computerId: id, workspaceId }).maxCpuPercent === DEFAULT_MAX_CPU_PERCENT;
            const admission = resources.check({ computerId: id, workspaceId }, { allowUnmeasured });
            const hostIds = new Set([id, ...physicalHostSiblings(id)]);
            const workingLeads = state.leads.filter((l) => l.status === 'working' && hostIds.has(l.computerId || LOCAL_COMPUTER_ID)).length;
            let activeSlots = 0;
            for (const hid of hostIds) activeSlots += resources.count({ computerId: hid });
            leadCandidates.push({
              id,
              isPrimary: id === linkedWorkspace.computerId,
              allowed,
              reachable,
              supportsProvider,
              admission,
              cpuPercent: reading?.cpuBusyPercent ?? null,
              cores: reading?.cores ?? null,
              activeSlots,
              workingLeads,
              folder,
            });
          }
          const picked = selectAutoLeadComputer({
            candidates: leadCandidates,
            primaryComputerId: linkedWorkspace.computerId || null,
            mode: autoBalanceLead ? 'auto' : 'spill-when-limited',
          });
          if (explicitAutoLead && !picked.computerId) return sendJson(res, 409, {
            error: 'no_eligible_lead_computer', message: 'No available computer in this workspace supports this lead.'
          });
          computerId = picked.computerId || rawCandidates.find(id => leadPlacementAllowed({
            workspaceId,
            computerId: id,
            workspace: body.workspace || body.folder || (id === linkedWorkspace.computerId && linkedWorkspace.path)
              || linkedWorkspace.folders?.find(f => f.computerId === id)?.path
              || findConnectLeadComputerSync(id)?.folder,
          }));
          autoLeadSpilled = Boolean(picked.spilled);
        }
        if (!computerId) return refuseLeadPlacement(res);
        let remoteComputer = null;
        let connectComputer = null;
        if (!computersStore.exists(computerId)) {
          connectComputer = await resolveConnectWorkerComputer(computerId);
          if (!connectComputer) {
            return sendJson(res, 404, {
              ok: false,
              error: 'computer_not_found',
              message: 'That computer is not saved. Choose This computer or add it under Computers first.',
            });
          }
          if (!isConnectWorkComputerEligible(connectComputer)) {
            return sendJson(res, 403, {
              ok: false,
              error: 'lead_computer_not_allowed',
              message: `${connectComputer.label || computerId} is currently ${connectComputer.allowWorkers === false || connectComputer.deviceWorkAllowed === false ? 'set to Viewer only' : (connectComputer.status || 'unavailable')}.`,
            });
          }
        }
        const isRemote = computerId !== LOCAL_COMPUTER_ID;
        if (isRemote && !connectComputer) remoteComputer = computersStore.get(computerId);
        const computerName = connectComputer ? (connectComputer.label || connectComputer.name || computerId) : displayComputerName(computerId);

        const customProvidersList = teloginsStore.getPublicCustomProviders();
        const requestedCustomId = typeof body.customProviderId === 'string' && body.customProviderId.trim()
          ? body.customProviderId.trim()
          : (typeof body.provider === 'string' && customProvidersList.some((c) => c.id === body.provider.trim())
              ? body.provider.trim()
              : null);
        const isCustom = body.provider === 'custom' || Boolean(requestedCustomId);

        let provider;
        let customProvider = null;
        if (isCustom) {
          customProvider = customProvidersList.find((c) => c.id === requestedCustomId) || null;
          if (!customProvider) {
            return sendJson(res, 400, { ok: false, error: 'custom_provider_not_found', message: 'Selected custom provider was not found.' });
          }
          provider = 'custom';
        } else if (body.provider !== undefined && body.provider !== null && String(body.provider).trim() !== '') {
          const reqProv = String(body.provider).trim();
          if (!instanceProviders[reqProv]) {
            return sendJson(res, 400, {
              ok: false,
              error: 'unknown_provider',
              message: `Unknown vendor "${reqProv}". Choose claude, codex, antigravity, grok, or ollama.`,
            });
          }
          provider = reqProv;
        } else {
          // Zero-config default: pick the first vendor whose CLI exists on the chosen computer.
          if (connectComputer) {
            const wsDefaultProv = linkedWorkspace?.defaultProvider;
            const supported = await connectComputerProviders(connectComputer, wsDefaultProv || 'antigravity');
            if (wsDefaultProv && supported.has(wsDefaultProv)) {
              provider = wsDefaultProv;
            } else {
              const priority = Array.isArray(state.providerPriority) ? state.providerPriority : ['antigravity', 'codex', 'grok', 'claude'];
              provider = priority.find((p) => supported.has(p)) || [...supported][0] || 'claude';
            }
          } else {
            const compEntry = listAllComputers().find((c) => c.id === computerId);
            provider = (compEntry?.vendors && compEntry.vendors[0]) || 'antigravity';
          }
        }

        if (isRemote && (provider === 'ollama' || provider === 'teci')) {
          return sendJson(res, 400, {
            ok: false,
            error: 'remote_provider_unsupported',
            message: 'BYO Local / Ollama runs only on This computer. Choose a CLI vendor or switch to This computer.',
          });
        }
        if (isRemote && provider !== 'custom' && remoteComputer?.probe) {
          if (!remoteComputer.probe.reachable) {
            return sendJson(res, 400, {
              ok: false,
              error: 'computer_unreachable',
              message: `${computerName} could not be reached. Check its SSH connection and probe it again.`,
            });
          }
          const bin = VENDOR_TO_BIN[provider];
          if (bin && remoteComputer.probe.clis?.[bin] === false) {
            return sendJson(res, 400, {
              ok: false,
              error: 'cli_not_installed',
              message: `"${bin}" was not found on ${computerName}. Install it there or choose an installed vendor.`,
            });
          }
        }

        if (connectComputer) {
          const bindingError = connectAccountError(body.accountId);
          if (bindingError) return sendJson(res, bindingError.status, bindingError);
        }
        let accountId = null;
        if (provider !== 'custom') {
          const accCheck = teloginsStore.validateCliAccount(provider, body.accountId, computerId);
          if (!accCheck.ok) {
            return sendJson(res, 400, { ok: false, error: accCheck.error, message: accCheck.message });
          }
          accountId = accCheck.accountId;
        }

        const name = String(body.name || '').trim() || allocateLeadName();
        const id = `lead-${crypto.randomBytes(3).toString('hex')}`;
        const branch = String(body.branch || '').trim() || `feat/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}`;
        const defaultFolder = isRemote
          ? (connectComputer?.folder || remoteComputer?.probe?.home || '~')
          : (options.defaultWorkspace || '~/workspace/teharness');
        const requestedWsPath = String(body.workspace || body.folder || '').trim();
        const ignorePrimaryPathOnSpill = (autoLeadSpilled || explicitAutoLead || spillBlockedExplicitLocal)
          && computerId !== linkedWorkspace.computerId
          && requestedWsPath
          && requestedWsPath === wsPrimaryPath;
        const workspace = (ignorePrimaryPathOnSpill ? '' : requestedWsPath) || (computerId === linkedWorkspace.computerId && linkedWorkspace.path) || linkedWorkspace.folders?.find(f => f.computerId === computerId)?.path || defaultFolder;
        const parallelism = normalizeParallelism(body.parallelism, body.speed);
        const speedTier = SPEED_TIERS.includes(body.speedTier) ? body.speedTier : 'standard';
        const agents = typeof body.agents === 'number' && Number.isFinite(body.agents) && body.agents >= 1 && body.agents <= 256
          ? Math.round(body.agents)
          : (provider === 'teci' ? 16 : 8);

        let provName;
        let provProtocol;
        let resolvedModel;
        let effort;
        if (provider === 'custom' && customProvider) {
          provName = customProvider.label;
          provProtocol = customProvider.kind === 'custom-cli'
            ? `cli:${customProvider.command}`
            : `${customProvider.protocol}-api`;
          const customModel = typeof body.model === 'string' && body.model.trim()
            ? body.model.trim().slice(0, 128)
            : customProvider.model;
          resolvedModel = {
            id: customModel,
            label: customModel,
            short: shortenModelLabel(customModel, customProvider.label),
            efforts: [],
          };
          effort = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unlimited'].includes(body.effort) ? body.effort : 'high';
        } else {
          const prov = instanceProviders[provider];
          provName = prov.name;
          provProtocol = prov.protocol;
          resolvedModel = resolveModel(provider, body.model);
          const effCheck = validateEffortForModel(resolvedModel, body.effort);
          if (!effCheck.ok) {
            return sendJson(res, 400, { ok: false, error: effCheck.error, message: effCheck.message });
          }
          effort = effCheck.effort;
        }

        const accInfo = teloginsStore.describeLeadAccount(provider, accountId, computerId, computerName);

        const newLead = {
          id,
          name,
          computerId,
          computerName,
          accountId,
          accountLabel: accInfo.label,
          accountInfo: accInfo,
          provider,
          customProviderId: customProvider ? customProvider.id : null,
          customProviderLabel: customProvider ? customProvider.label : null,
          workspaceId,
          cliSessionId: null,
          providerSessionId: null,
          threadId: null,
          pendingHandoffContext: null,
          model: resolvedModel.id,
          modelLabel: resolvedModel.label,
          modelShort: resolvedModel.short,
          modelEfforts: [...(resolvedModel.efforts || [])],
          workspace,
          branch: isRemote ? 'remote' : branch,
          status: 'ready',
          mode: body.mode === 'READ' ? 'READ' : 'ACT',
          effort,
          parallelism,
          speedTier,
          agents,
          unread: 0,
          offloadPct: 0,
          tokensSavedK: 0,
          tokensUsed: 0,
          totalTurns: 0,
          offloadedTurns: 0,
          prStatus: null,
          messages: [
            {
              id: `m_${crypto.randomBytes(4).toString('hex')}`,
              role: 'assistant',
              at: nowIso(),
              elapsedSec: 0.12,
              provider,
              providerLabel: provName,
              customProviderId: customProvider ? customProvider.id : null,
              model: resolvedModel.label,
              modelId: resolvedModel.id,
              modelLabel: resolvedModel.label,
              modelShort: resolvedModel.short,
              routeBadge: `${provName} · ${resolvedModel.short} · ${isRemote ? computerName : 'Local Lead Ready'}`,
              text: isRemote
                ? `Spawned **${name}** on **${computerName}** (\`${workspace}\`) using **${provName} · ${resolvedModel.label}** (${accInfo.label}).\n\nRuns over ${connectComputer ? 'ToolsEnabled Connect' : 'SSH (`BatchMode`, scrubbed env)'} without copying credentials.`
                : `Spawned **${name}** on \`${branch}\` using **${provName} · ${resolvedModel.label}** (\`${provProtocol}\`, ${accInfo.label}).\n\nRuns 100% locally by default with \`f(x)\` fail-closed contract checks and zero phone-home.`,
            },
          ],
          asks: [],
          workers: [],
          diffs: [],
          isGitRepo: false,
        };
        ensureLeadFields(newLead);
        if (!leadPlacementAllowed(newLead)) return refuseLeadPlacement(res);
        if (!isRemote) {
          await refreshLeadGitState(newLead, { force: true }).catch(() => false);
        }
        if (!leadPlacementAllowed(newLead)) return refuseLeadPlacement(res);
        state.leads.push(newLead);
        if (body.pinToSide && state.activeLeadId) {
          state.sideLeadIds = [id];
          state.sideChatsExplicit = true;
        } else {
          state.activeLeadId = id;
        }
        addBoardActivity({
          id: `b_${crypto.randomBytes(3).toString('hex')}`,
          at: nowIso(),
          author: id,
          provider,
          tag: 'SPAWN',
          text: isRemote
            ? `Spawned direct lead "${name}" on ${computerName} (${provName} · ${resolvedModel.short}).`
            : `Spawned direct lead "${name}" on ${provName} (${branch}).`,
        });
        store.appendEvent({
          type: 'lead_spawned',
          leadId: id,
          computerId,
          provider,
          customProviderId: customProvider ? customProvider.id : null,
          accountId,
          model: resolvedModel.id,
          effort,
          isGitRepo: Boolean(newLead.isGitRepo),
        });
        saveState();
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 201, { ok: true, lead: publicLead(newLead), state: snap });
      }

      const leadMatch = pathname.match(/^\/api\/leads\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
      if (leadMatch) {
        const leadId = leadMatch[1];
        const sub = leadMatch[2] || '';
        let message;
        if (req.method === 'POST' && sub === 'message') {
          const body = await readJsonBody(req);
          const text = stripCursorGlyphs(String(body.text || '')).trim();
          if ((isWebsiteSignIn(text) || isWebsitePasswordReset(text) || isFormCompletion(text) || isBareLoginRequest(text) || websiteAccessCommand(text)) && !localOperatorRequest(req, host))
            return sendJson(res, 403, { ok: false, message: 'Use this command from the local operator window.' });
          // A completed admission can outlive its addressed or automatically selected lead.
          const request = checkMessageRequest(body, pathname, text);
          if (request.response) return sendJson(res, request.status, request.response);
          message = { body, text, request };
        }
        const lead = state.leads.find((l) => l.id === leadId);
        if (!lead) {
          return sendJson(res, 404, {
            ok: false,
            error: 'lead_not_found',
            message: `Lead "${leadId}" was not found.`,
          });
        }

        if (req.method === 'GET' && !sub) {
          ensureLeadFields(lead);
          const msgs = Array.isArray(lead.messages) ? lead.messages : [];
          return sendJson(res, 200, {
            ok: true,
            lead: clientLeadView(lead),
            totalMessages: msgs.length,
          });
        }

        if (req.method === 'GET' && sub === 'messages') {
          const all = Array.isArray(lead.messages) ? lead.messages : [];
          const q = url.searchParams;
          const beforeRaw = Number.parseInt(q.get('before') ?? '', 10);
          const end = Number.isFinite(beforeRaw) ? Math.min(all.length, Math.max(0, beforeRaw)) : all.length;
          const limitRaw = Number.parseInt(q.get('limit') ?? '', 10);
          const limit = Number.isFinite(limitRaw) ? Math.min(2000, Math.max(1, limitRaw)) : 200;
          const start = Math.max(0, end - limit);
          return sendJson(res, 200, { ok: true, total: all.length, start, messages: all.slice(start, end) });
        }

        if (req.method === 'PATCH' && !sub) {
          const body = await readJsonBody(req);
          const workspaceId = body.workspaceId === undefined ? lead.workspaceId : body.workspaceId;
          const leadComputerId = lead.computerId || LOCAL_COMPUTER_ID;
          if (body.computerId !== undefined && body.computerId !== leadComputerId)
            return sendJson(res, 400, {error: 'lead_computer_immutable'});
          const nextWorkspace = typeof body.workspace === 'string' && body.workspace.trim()
            ? body.workspace.trim()
            : (typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : '');
          const moving = workspaceId !== lead.workspaceId ||
            Boolean(nextWorkspace && nextWorkspace !== lead.workspace);
          if (moving) {
            if (signInBusy.has(lead.id)) return sendJson(res, 409, { error: 'website_sign_in_busy' });
            const targetWs = state.workspaces.find(ws => ws.id === workspaceId);
            const currentWs = state.workspaces.find(ws => ws.id === lead.workspaceId);
            if (!targetWs) return sendJson(res, 404, {error: 'workspace_not_found'});
            if (!computersStore.exists(leadComputerId) && !findConnectLeadComputerSync(leadComputerId)) return sendJson(res, 404, {error: 'computer_not_found'});
            if (!leadPlacementAllowed({ ...lead, workspaceId, workspace: nextWorkspace || lead.workspace, computerId: leadComputerId })) return refuseLeadPlacement(res);
            const crossesIsolationBoundary = workspaceId !== lead.workspaceId && (
              targetWs.isolatedVault || currentWs?.isolatedVault
              || workspaceKnowledgeMode(targetWs) === 'isolated' || workspaceKnowledgeMode(currentWs) === 'isolated'
              || targetWs.isolationMode === 'encrypted-folder' || currentWs?.isolationMode === 'encrypted-folder'
              || targetWs.isolationMode === 'microvm-luks2' || currentWs?.isolationMode === 'microvm-luks2'
            );
            if (crossesIsolationBoundary && (leadIsBusy(lead) || lead.queue?.length)) {
              return sendJson(res, 409, {error: 'lead_busy'});
            }
          }
          const isRemoteLead = leadComputerId !== LOCAL_COMPUTER_ID;

          const prevProvider = lead.provider;
          const prevCustomProviderId = lead.customProviderId || null;
          const prevAccountId = lead.accountId || null;
          const prevProviderMeta = getLeadProviderMeta(lead);
          const customProvidersList = teloginsStore.getPublicCustomProviders();

          const wantsCustom = body.provider === 'custom'
            || (typeof body.customProviderId === 'string' && body.customProviderId.trim().length > 0)
            || (typeof body.provider === 'string' && customProvidersList.some((c) => c.id === body.provider.trim()));

          let nextProvider = lead.provider;
          let providerChanged = false;
          let targetCustomProvider = null;

          if (wantsCustom) {
            const targetCustomId = typeof body.customProviderId === 'string' && body.customProviderId.trim()
              ? body.customProviderId.trim()
              : (typeof body.provider === 'string' && body.provider !== 'custom'
                  ? body.provider.trim()
                  : lead.customProviderId);
            targetCustomProvider = customProvidersList.find((c) => c.id === targetCustomId) || null;
            if (!targetCustomProvider) {
              return sendJson(res, 400, { ok: false, error: 'custom_provider_not_found', message: 'Selected custom provider was not found.' });
            }
            if (lead.provider !== 'custom' || lead.customProviderId !== targetCustomProvider.id) {
              providerChanged = true;
            }
            nextProvider = 'custom';
          } else if (typeof body.provider === 'string' && instanceProviders[body.provider]) {
            if (isRemoteLead && (body.provider === 'ollama' || body.provider === 'teci')) {
              return sendJson(res, 400, {
                ok: false,
                error: 'remote_provider_unsupported',
                message: 'BYO Local / Ollama runs only on This computer.',
              });
            }
            if (body.provider !== lead.provider || lead.customProviderId) {
              providerChanged = true;
            }
            nextProvider = body.provider;
          }

          if ((moving || wantsCustom) && !leadPlacementAllowed({ ...lead, workspaceId, workspace: nextWorkspace || lead.workspace, computerId: leadComputerId, provider: nextProvider }))
            return refuseLeadPlacement(res);
          if (Object.prototype.hasOwnProperty.call(body, 'accountId')) {
            if (nextProvider === 'custom') {
              lead.accountId = null;
            } else {
              const accCheck = teloginsStore.validateCliAccount(nextProvider, body.accountId, leadComputerId);
              if (!accCheck.ok) {
                return sendJson(res, 400, { ok: false, error: accCheck.error, message: accCheck.message });
              }
              if (lead.accountId !== accCheck.accountId) {
                delete lead.cliSession;
              }
              lead.accountId = accCheck.accountId;
            }
          } else if (providerChanged) {
            lead.accountId = null;
          }

          if (['READ', 'ACT'].includes(body.mode)) lead.mode = body.mode;
          const normPar = typeof body.parallelism === 'string' ? body.parallelism.trim().toLowerCase() : '';
          // Compatibility for older clients with an explicit Fleet toolbar action.
          // Lead creation, forks and turns never choose the hub's Fleet mode.
          const requestedFleetMode = resolveParallelismAlias(normPar)
            || (['normal', 'fast', 'ultrafast'].includes(body.speed) ? normalizeParallelism(null, body.speed) : null);
          if (SPEED_TIERS.includes(body.speedTier)) lead.speedTier = body.speedTier;
          // Compatibility for older clients sending `{ agents: N }` on a lead patch: update hub-wide global TECI n.
          const requestedTeciNodes = parseTeciNodesValue(body.agents);
          if (requestedTeciNodes !== undefined) lead.agents = requestedTeciNodes;

          if (moving) {
            delete lead.cliSession;
            lead.cliSessionId = null;
            Object.assign(lead, { workspaceId, computerId: leadComputerId });
          }
          if (wantsCustom && targetCustomProvider) {
            lead.provider = 'custom';
            lead.customProviderId = targetCustomProvider.id;
            lead.customProviderLabel = targetCustomProvider.label;
            const nextModel = typeof body.model === 'string' && body.model.trim()
              ? body.model.trim().slice(0, 128)
              : targetCustomProvider.model;
            lead.model = nextModel;
            lead.modelLabel = nextModel;
            lead.modelShort = shortenModelLabel(nextModel, targetCustomProvider.label);
            lead.modelEfforts = [];
            if (['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unlimited'].includes(body.effort)) {
              lead.effort = body.effort;
            }
          } else {
            if (providerChanged) {
              lead.provider = nextProvider;
              lead.customProviderId = null;
              lead.customProviderLabel = null;
              delete lead.cliSession;
            }
            if (lead.provider === 'custom') {
              if (typeof body.model === 'string' && body.model.trim()) {
                const nextModel = body.model.trim().slice(0, 128);
                lead.model = nextModel;
                lead.modelLabel = nextModel;
                lead.modelShort = shortenModelLabel(nextModel, lead.customProviderLabel || 'Custom');
              }
              if (['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unlimited'].includes(body.effort)) {
                lead.effort = body.effort;
              }
            } else {
              if (typeof body.model === 'string' && body.model.trim()) {
                const resolvedModel = resolveModel(lead.provider, body.model);
                lead.model = resolvedModel.id;
                lead.modelLabel = resolvedModel.label;
                lead.modelShort = resolvedModel.short;
                lead.modelEfforts = [...(resolvedModel.efforts || [])];
              } else if (providerChanged) {
                const resolvedModel = resolveModel(lead.provider);
                lead.model = resolvedModel.id;
                lead.modelLabel = resolvedModel.label;
                lead.modelShort = resolvedModel.short;
                lead.modelEfforts = [...(resolvedModel.efforts || [])];
              }
              const currentModel = resolveModel(lead.provider, lead.model);
              if (Object.prototype.hasOwnProperty.call(body, 'effort')) {
                const effCheck = validateEffortForModel(currentModel, body.effort);
                if (!effCheck.ok) {
                  return sendJson(res, 400, { ok: false, error: effCheck.error, message: effCheck.message });
                }
                lead.effort = effCheck.effort;
              } else {
                lead.effort = effectiveEffort(currentModel, lead.effort);
              }
            }
          }

          const vendorSwitched = (lead.provider !== prevProvider)
            || ((lead.customProviderId || null) !== prevCustomProviderId);
          const accountSwitched = !vendorSwitched && prevAccountId !== (lead.accountId || null);
          if (vendorSwitched) {
            delete lead.cliSession;
            lead.cliSessionId = null;
            lead.providerSessionId = null;
            lead.threadId = null;
            const handoffFrom = typeof lead.pendingHandoffFrom === 'string' ? lead.pendingHandoffFrom : prevProviderMeta.name;
            if (Array.isArray(lead.messages) && lead.messages.length > 0) {
              lead.pendingHandoffContext = buildHandoffContext(lead, handoffFrom, STATE_HANDOFF_OPTS);
              if (lead.pendingHandoffContext || leadIsBusy(lead)) lead.pendingHandoffFrom = handoffFrom;
              else delete lead.pendingHandoffFrom;
            } else {
              delete lead.pendingHandoffFrom;
            }
            const nextProviderMeta = getLeadProviderMeta(lead);
            const ts = nowIso();
            const fromTag = prevProvider === 'custom' && prevCustomProviderId ? `custom:${prevCustomProviderId}` : prevProvider;
            const toTag = lead.provider === 'custom' && lead.customProviderId ? `custom:${lead.customProviderId}` : lead.provider;
            const switchNote = leadIsBusy(lead)
              ? 'context will hand off once current turn finishes'
              : 'context handed off';
            const handoffMsg = {
              id: `m_${crypto.randomBytes(4).toString('hex')}`,
              role: 'system',
              kind: 'handoff',
              ts,
              at: ts,
              text: `Switched lead → ${nextProviderMeta.name} · ${lead.modelLabel || lead.model} (${switchNote})`,
              fromProvider: fromTag,
              toProvider: toTag,
              model: lead.model,
            };
            if (!Array.isArray(lead.messages)) lead.messages = [];
            lead.messages.push(handoffMsg);
            store.appendEvent({
              type: 'lead_vendor_switched',
              leadId: lead.id,
              fromProvider: fromTag,
              toProvider: toTag,
              model: lead.model,
              hasHandoffContext: Boolean(lead.pendingHandoffContext),
            });
          } else if (accountSwitched) {
            delete lead.cliSession;
            lead.cliSessionId = null;
            lead.providerSessionId = null;
            lead.threadId = null;
            const handoffFrom = typeof lead.pendingHandoffFrom === 'string' ? lead.pendingHandoffFrom : prevProviderMeta.name;
            if (Array.isArray(lead.messages) && lead.messages.length > 0) {
              lead.pendingHandoffContext = buildHandoffContext(lead, handoffFrom, STATE_HANDOFF_OPTS);
              if (lead.pendingHandoffContext || leadIsBusy(lead)) lead.pendingHandoffFrom = handoffFrom;
              else delete lead.pendingHandoffFrom;
            } else {
              delete lead.pendingHandoffFrom;
            }
          }

          if (typeof body.name === 'string' && body.name.trim()) lead.name = body.name.trim();
          if (nextWorkspace) {
            lead.workspace = nextWorkspace;
            if (!isRemoteLead) {
              await refreshLeadGitState(lead, { force: true }).catch(() => false);
            }
          }
          if (body.active === true) {
            state.activeLeadId = lead.id;
            lead.unread = 0;
          }
          if (body.clearUnread === true) {
            lead.unread = 0;
          }
          if (typeof body.pinnedSide === 'boolean') {
            state.sideChatsExplicit = true;
            if (body.pinnedSide) {
              state.sideLeadIds = [lead.id];
            } else {
              state.sideLeadIds = state.sideLeadIds.filter((id) => id !== lead.id);
            }
          }
          ensureLeadFields(lead);
          if ((requestedFleetMode && (requestedFleetMode !== state.fleetMode || state.fleetCustomLimit !== null))
            || (requestedTeciNodes !== undefined && requestedTeciNodes !== state.teciNodesSaved)) {
            const previousFleet = fleetPolicy(state);
            const previousTeciSaved = state.teciNodesSaved;
            const previousTeciEffective = state.teciNodes;
            if (requestedFleetMode) {
              state.fleetMode = requestedFleetMode;
              state.fleetCustomLimit = null;
            }
            if (requestedTeciNodes !== undefined) {
              state.teciNodesSaved = requestedTeciNodes;
              state.teciNodes = currentTeciNodesPolicy(state).effectiveNodes;
            }
            try { persistFleetPolicy(); }
            catch {
              state.fleetMode = previousFleet.mode;
              state.fleetCustomLimit = previousFleet.customLimit;
              state.teciNodesSaved = previousTeciSaved;
              state.teciNodes = previousTeciEffective;
              return sendJson(res, 503, { ok: false, error: 'fleet_policy_unavailable',
                message: 'Could not save the hub Fleet policy.' });
            }
            if (state.teciNodes > previousTeciEffective) void runResourceSweep().catch(() => {});
          }
          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, { ok: true, lead: publicLead(lead), vendorSwitched, state: snap });
        }

        if (req.method === 'DELETE' && !sub) {
          if (!leadIsAvailable(lead) || lead.queue?.length) {
            return sendJson(res, 409, { error: 'lead_work_pending', message: 'Clear the lead queue before deleting the lead.' });
          }
          if (state.leads.filter((l) => !l.twinOf).length <= 1 && state.execMode !== 'live-cli') {
            return sendJson(res, 400, {
              ok: false,
              error: 'last_lead_protected',
              message: 'Cannot delete the last remaining lead.',
            });
          }
          deletingLeads.add(lead.id);
          try {
            await interruptLead(lead, 'Lead deleted', { silent: true, cause: 'lead_deleted' });
            await workerRunner.stopAllForLead(lead, 'Lead deleted');
          } finally {
            deletingLeads.delete(lead.id);
          }
          // Its Fleet twin goes with it. The twin's transcript is kept in lead history, not offered as a chat of its own.
          const deletedTwin = twinOfLead(lead);
          if (deletedTwin) {
            deletingLeads.add(deletedTwin.id);
            try {
              await interruptLead(deletedTwin, 'Lead deleted', { silent: true, cause: 'lead_deleted' });
              await workerRunner.stopAllForLead(deletedTwin, 'Lead deleted');
            } finally {
              deletingLeads.delete(deletedTwin.id);
            }
            store.saveLeadHistorySync(deletedTwin);
          }
          // Durably flush full transcript + archive metadata (title, model, workspace, computer, cliSession)
          // before removing the lead from active state so /resume always restores it cleanly.
          store.saveLeadHistorySync(lead);
          const archiveProvMeta = getLeadProviderMeta(lead);
          const archiveCompName = computersStore.displayName(lead.computerId || LOCAL_COMPUTER_ID);
          const archiveWsName = resolveWorkspaceName(lead.workspaceId);
          const archivedRecord = chatArchive.archiveLead(lead, {
            workspaceName: archiveWsName,
            providerLabel: archiveProvMeta.name,
            computerName: archiveCompName,
            closedAt: nowIso(),
          });
          state.leads = state.leads.filter((l) => l.id !== lead.id && l.twinOf !== lead.id);
          state.sideLeadIds = (state.sideLeadIds || []).filter((id) => id !== lead.id);
          if (state.activeLeadId === lead.id) {
            const nextActive = state.leads.find((l) => !l.twinOf) || null;
            state.activeLeadId = nextActive ? nextActive.id : null;
            if (nextActive) nextActive.unread = 0;
          }
          store.appendEvent({
            type: 'lead_deleted',
            leadId: lead.id,
            provider: lead.provider,
            model: lead.model,
            workspaceId: lead.workspaceId || null,
            workspace: lead.workspace || '',
            computerId: lead.computerId || LOCAL_COMPUTER_ID,
            computerName: archiveCompName,
            archived: Boolean(archivedRecord),
            detail: `Deleted lead "${lead.name}"`,
          });
          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: 'teharness',
            provider: lead.provider,
            tag: 'DELETE',
            text: `Closed lead "${lead.name}" (${lead.branch}) — archived for /resume.`,
          });
          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, {
            ok: true,
            deletedId: lead.id,
            archivedChat: enrichArchivedChat(archivedRecord),
            activeLeadId: state.activeLeadId,
            state: snap,
          });
        }

        if (req.method === 'POST' && sub === 'select') {
          if (outdatedSelection(req, true, false)) return sendJson(res, 200, { ok: true, superseded: true, state: fullSnapshot() });
          const previous = state.activeLeadId;
          const unread = lead.unread;
          state.activeLeadId = lead.id;
          lead.unread = 0;
          if (!store.saveSync(state)) {
            state.activeLeadId = previous;
            lead.unread = unread;
            return sendJson(res, 503, { ok: false, error: 'Could not save the selected lead. Try again when storage is available.' });
          }
          confirmSelection(req, true, false);
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, { ok: true, leadId: lead.id, lead: publicLead(lead), state: snap });
        }

        if (req.method === 'POST' && sub === 'fork') {
          const body = await readJsonBody(req);
          if (!leadPlacementAllowed(lead)) return refuseLeadPlacement(res);
          const computerId = lead.computerId || LOCAL_COMPUTER_ID;
          const isRemote = computerId !== LOCAL_COMPUTER_ID;
          const computerName = displayComputerName(computerId);
          const prevProviderMeta = getLeadProviderMeta(lead);
          const customProvidersList = teloginsStore.getPublicCustomProviders();

          const hasExplicitProvider = body.provider !== undefined && body.provider !== null && String(body.provider).trim() !== '';
          const requestedCustomId = typeof body.customProviderId === 'string' && body.customProviderId.trim()
            ? body.customProviderId.trim()
            : (hasExplicitProvider && customProvidersList.some((c) => c.id === String(body.provider).trim())
                ? String(body.provider).trim()
                : (!hasExplicitProvider && lead.provider === 'custom' ? (lead.customProviderId || null) : null));
          const wantsCustom = body.provider === 'custom'
            || Boolean(requestedCustomId)
            || (!hasExplicitProvider && lead.provider === 'custom');

          let targetProvider;
          let targetCustomProvider = null;
          if (wantsCustom) {
            targetCustomProvider = customProvidersList.find((c) => c.id === requestedCustomId) || null;
            if (!targetCustomProvider) {
              return sendJson(res, 400, { ok: false, error: 'custom_provider_not_found', message: 'Selected custom provider was not found.' });
            }
            targetProvider = 'custom';
          } else if (hasExplicitProvider) {
            const reqProv = String(body.provider).trim();
            if (!instanceProviders[reqProv]) {
              return sendJson(res, 400, {
                ok: false,
                error: 'unknown_provider',
                message: `Unknown vendor "${reqProv}". Choose claude, codex, antigravity, grok, or ollama.`,
              });
            }
            targetProvider = reqProv;
          } else {
            targetProvider = instanceProviders[lead.provider] ? lead.provider : 'antigravity';
          }

          if (isRemote && (targetProvider === 'ollama' || targetProvider === 'teci')) {
            return sendJson(res, 400, {
              ok: false,
              error: 'remote_provider_unsupported',
              message: 'BYO Local / Ollama runs only on This computer. Choose a CLI vendor or switch to This computer.',
            });
          }

          const sameProvider = targetProvider === lead.provider
            && ((targetCustomProvider ? targetCustomProvider.id : null) === (lead.customProviderId || null));

          let targetAccountId = null;
          if (targetProvider !== 'custom') {
            if (Object.prototype.hasOwnProperty.call(body, 'accountId')) {
              const accCheck = teloginsStore.validateCliAccount(targetProvider, body.accountId, computerId);
              if (!accCheck.ok) {
                return sendJson(res, 400, { ok: false, error: accCheck.error, message: accCheck.message });
              }
              targetAccountId = accCheck.accountId;
            } else if (sameProvider) {
              targetAccountId = lead.accountId || null;
            }
          }

          let provName;
          let resolvedModel;
          let targetEffort;
          if (targetProvider === 'custom' && targetCustomProvider) {
            provName = targetCustomProvider.label;
            const customModel = typeof body.model === 'string' && body.model.trim()
              ? body.model.trim().slice(0, 128)
              : (sameProvider && lead.model ? lead.model : targetCustomProvider.model);
            resolvedModel = {
              id: customModel,
              label: customModel,
              short: shortenModelLabel(customModel, targetCustomProvider.label),
              efforts: [],
            };
            targetEffort = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unlimited'].includes(body.effort)
              ? body.effort
              : (lead.effort || 'high');
          } else {
            const prov = instanceProviders[targetProvider];
            provName = prov.name;
            const requestedModel = typeof body.model === 'string' && body.model.trim()
              ? body.model.trim()
              : (sameProvider ? lead.model : undefined);
            resolvedModel = resolveModel(targetProvider, requestedModel);
            if (Object.prototype.hasOwnProperty.call(body, 'effort')) {
              const effCheck = validateEffortForModel(resolvedModel, body.effort);
              if (!effCheck.ok) {
                return sendJson(res, 400, { ok: false, error: effCheck.error, message: effCheck.message });
              }
              targetEffort = effCheck.effort;
            } else {
              targetEffort = effectiveEffort(resolvedModel, sameProvider ? lead.effort : null);
            }
          }

          const sameModel = sameProvider && resolvedModel.id === lead.model;
          const targetParallelism = normalizeParallelism(body.parallelism ?? lead.parallelism, body.speed);
          const targetSpeedTier = SPEED_TIERS.includes(body.speedTier)
            ? body.speedTier
            : (sameProvider && sameModel && SPEED_TIERS.includes(lead.speedTier) ? lead.speedTier : 'standard');

          // Deep-clone messages up to optional upToMessageId (zero mutation of parent messages).
          const srcMessages = Array.isArray(lead.messages) ? lead.messages : [];
          let sliceEnd = srcMessages.length;
          if (typeof body.upToMessageId === 'string' && body.upToMessageId.trim()) {
            const matchIdx = srcMessages.findIndex((m) => m && m.id === body.upToMessageId.trim());
            if (matchIdx >= 0) sliceEnd = matchIdx + 1;
          }
          const clonedMsgs = srcMessages.slice(0, sliceEnd).map((m) => {
            const copy = structuredClone(m);
            copy.id = `m_${crypto.randomBytes(4).toString('hex')}`;
            return copy;
          });

          const forkedAt = nowIso();
          const pendingHandoffContext = buildHandoffContext(
            { id: lead.id, name: lead.name, branch: lead.branch, messages: clonedMsgs },
            prevProviderMeta.name,
            { maxTurns: 12, maxChars: 4000 }
          );

          const fromTag = lead.provider === 'custom' && lead.customProviderId ? `custom:${lead.customProviderId}` : lead.provider;
          const toTag = targetProvider === 'custom' && targetCustomProvider ? `custom:${targetCustomProvider.id}` : targetProvider;
          const dividerText = sameProvider
            ? `Forked from "${lead.name}" (${clonedMsgs.length} msg${clonedMsgs.length === 1 ? '' : 's'}) · independent branch`
            : `Forked from "${lead.name}" (${clonedMsgs.length} msg${clonedMsgs.length === 1 ? '' : 's'}) → ${provName} · ${resolvedModel.label} · independent branch`;

          const forkDividerMsg = {
            id: `m_${crypto.randomBytes(4).toString('hex')}`,
            role: 'system',
            kind: 'handoff',
            ts: forkedAt,
            at: forkedAt,
            text: dividerText,
            fromLeadId: lead.id,
            fromProvider: fromTag,
            toProvider: toTag,
            model: resolvedModel.id,
          };

          // Compute clean unique fork name capped at <= 80 chars.
          let forkName;
          if (typeof body.name === 'string' && body.name.trim()) {
            forkName = body.name.trim().slice(0, 80);
          } else {
            const existingNames = new Set((state.leads || []).map((l) => String(l.name || '').toLowerCase()));
            const makeCandidate = (suffix) => {
              const maxBase = Math.max(1, 80 - suffix.length);
              return `${String(lead.name || 'Lead').slice(0, maxBase)}${suffix}`;
            };
            forkName = makeCandidate(' (fork)');
            let n = 2;
            while (existingNames.has(forkName.toLowerCase()) && n < 1000) {
              forkName = makeCandidate(` (fork ${n})`);
              n += 1;
            }
          }

          const forkId = `lead-${crypto.randomBytes(3).toString('hex')}`;
          const accInfo = teloginsStore.describeLeadAccount(targetProvider, targetAccountId, computerId, computerName);

          const forkLead = {
            id: forkId,
            name: forkName,
            computerId,
            computerName,
            accountId: targetAccountId,
            accountLabel: accInfo.label,
            accountInfo: accInfo,
            provider: targetProvider,
            customProviderId: targetCustomProvider ? targetCustomProvider.id : null,
            customProviderLabel: targetCustomProvider ? targetCustomProvider.label : null,
            workspaceId: lead.workspaceId || null,
            sessionId: null,
            cliSessionId: null,
            providerSessionId: null,
            threadId: null,
            pendingHandoffContext,
            ...(pendingHandoffContext ? { pendingHandoffFrom: prevProviderMeta.name } : {}),
            forkedFromLeadId: lead.id,
            forkedFromLeadName: lead.name,
            forkedFromSessionId: lead.sessionId || lead.cliSession?.threadId || lead.cliSessionId || null,
            forkedAt,
            model: resolvedModel.id,
            modelLabel: resolvedModel.label,
            modelShort: resolvedModel.short,
            modelEfforts: [...(resolvedModel.efforts || [])],
            workspace: lead.workspace || (options.defaultWorkspace || '~/workspace/teharness'),
            branch: lead.branch || (isRemote ? 'remote' : 'main'),
            status: 'ready',
            mode: lead.mode === 'READ' ? 'READ' : 'ACT',
            effort: targetEffort,
            parallelism: targetParallelism,
            speedTier: targetSpeedTier,
            offloadMode: lead.offloadMode ?? null,
            txPreset: lead.txPreset ?? null,
            txRisk: lead.txRisk ?? null,
            agents: typeof lead.agents === 'number' && Number.isFinite(lead.agents) ? lead.agents : 8,
            unread: 0,
            offloadPct: 0,
            tokensSavedK: 0,
            tokensUsed: 0,
            totalTurns: 0,
            offloadedTurns: 0,
            prStatus: null,
            activeRun: null,
            messages: [...clonedMsgs, forkDividerMsg],
            asks: [],
            workers: [],
            diffs: isRemote ? [] : structuredClone(Array.isArray(lead.diffs) ? lead.diffs : []),
            isGitRepo: Boolean(lead.isGitRepo && !isRemote),
          };
          ensureLeadFields(forkLead);
          if (!leadPlacementAllowed(forkLead)) return refuseLeadPlacement(res);
          state.leads.push(forkLead);

          if (body.pinToSide === true) {
            state.sideLeadIds = [forkId];
            state.sideChatsExplicit = true;
          } else {
            state.activeLeadId = forkId;
          }

          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: forkedAt,
            author: forkId,
            provider: targetProvider,
            tag: 'FORK',
            text: `Forked "${lead.name}" → "${forkName}" (${clonedMsgs.length} msg${clonedMsgs.length === 1 ? '' : 's'}, ${provName} · ${resolvedModel.short}).`,
          });

          store.appendEvent({
            type: 'lead_forked',
            leadId: forkId,
            forkedFromLeadId: lead.id,
            clonedMessages: clonedMsgs.length,
            computerId,
            provider: targetProvider,
            model: resolvedModel.id,
            effort: targetEffort,
            pinToSide: Boolean(body.pinToSide === true),
          });

          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 201, { ok: true, lead: publicLead(forkLead), forkedFrom: lead.id, state: snap });
        }

        const approvalMatch = sub.match(/^(?:workers\/([a-zA-Z0-9_-]+)\/)?approvals\/([a-zA-Z0-9_-]+)$/);
        if (req.method === 'POST' && approvalMatch) {
          const [, workerId, approvalId] = approvalMatch;
          const { decision } = await readJsonBody(req);
          if (decision !== 'approve' && decision !== 'deny') {
            return sendJson(res, 400, { ok: false, error: 'invalid_approval_decision' });
          }
          const owner = workerId ? lead.workers.find((entry) => entry.id === workerId) : lead;
          const saved = owner?.approvals?.find((card) => card.id === approvalId);
          if (saved && saved.status !== 'pending') {
            return sendJson(res, 409, { ok: false, error: 'approval_closed', approval: saved });
          }
          const reply = await approvalBroker.resolve(lead.id, workerId || null, approvalId, decision);
          return reply.ok
            ? sendJson(res, 200, reply)
            : sendJson(res, reply.status, { ok: false, error: reply.error });
        }

        if (req.method === 'POST' && sub === 'interrupt') {
          const body = await readJsonBody(req);
          const reason = typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim().slice(0, 120)
            : 'Interrupted by operator';
          const byRequest = Object.hasOwn(body, 'submittedRequestId');
          const targeted = byRequest || Object.hasOwn(body, 'assistantMessageId');
          let target = lead;
          let outcome;
          let queueId;
          let userId;
          let replyId = body.assistantMessageId;
          if (byRequest) {
            const receipts = state.messageReceipts || {};
            const requestId = body.submittedRequestId;
            const accepted = typeof requestId === 'string' && Object.hasOwn(receipts, requestId)
              ? receipts[requestId].accepted : null;
            if (!accepted || (accepted.leadId !== lead.id && accepted.autoRoutedFrom !== lead.id)) {
              outcome = { interrupted: false, stopResult: 'not_accepted' };
            } else {
              target = state.leads.find(item => item.id === accepted.leadId);
              queueId = accepted.queueId;
              userId = accepted.userMsg?.id;
              replyId = accepted.assistantMsg?.id;
            }
          }
          if (targeted && !outcome) {
            const queue = target?.queue || [];
            const pending = queue.find(item => (queueId && queueId === item.id) || (userId && userId === item.userId)
              || (replyId && [item.wait?.replyId, item.queuedAssistantId, item.resumeFromMessageId].includes(replyId)));
            if (pending) {
              if (!commitLeadQueues([[target, queue.filter(item => item !== pending)]], { stopReason: reason })) return queueSaveError(res);
              broadcast('state');
              scheduleLeadQueue(target);
              outcome = pending.wait ? { interrupted: true } : { interrupted: false, stopResult: 'removed_from_queue' };
            } else {
              const activeRun = target && activeRuns.get(target.id);
              const active = activeRun?.assistantMsg;
              const matches = active && ((replyId && runMatchesExpectedReply(activeRun, replyId)) || (queueId && target.inflight?.id === queueId)
                || (userId && target.inflight?.userId === userId));
              if (!matches) outcome = { interrupted: false, stopResult: 'already_finished' };
            }
          }
          outcome ??= await interruptLead(target, reason, { activeOnly: targeted });
          if (outcome.saveFailed) return queueSaveError(res);
          const snap = fullSnapshot();
          return sendJson(res, 200, {
            ok: true,
            interrupted: outcome.interrupted,
            killedPid: outcome.killedPid,
            remoteStop: outcome.remoteStop || null,
            ...(outcome.stopResult ? { stopResult: outcome.stopResult } : {}),
            lead: publicLead(target || lead),
            state: snap,
          });
        }

        if (req.method === 'GET' && sub === 'queue') {
          return sendJson(res, 200, { ok: true, leadId, items: (lead.queue || []).map(({ id, text, opts, at, statusLine }) => ({ id, text, opts, at, ...(statusLine ? { statusLine } : {}) })) });
        }

        if (req.method === 'POST' && sub === 'queue/clear') {
          if (!leadIsAvailable(lead)) return sendJson(res, 409, { error: 'lead_unavailable' });
          const removed = lead.queue?.length || 0;
          if (removed && !commitLeadQueues([[lead, []]], { stopReason: 'Cleared by operator' })) return queueSaveError(res);
          if (removed) broadcast('state');
          return sendJson(res, 200, { ok: true, leadId, removed, queue: summarizeLeadQueue(lead) });
        }

        const queueMatch = sub.match(/^queue\/([a-zA-Z0-9_-]+)$/);
        if (queueMatch && (req.method === 'DELETE' || req.method === 'PATCH')) {
          const editing = req.method === 'PATCH';
          const body = editing ? await readJsonBody(req) : null;
          if (!leadIsAvailable(lead)) return sendJson(res, 409, { error: 'lead_unavailable' });
          const queue = (lead.queue || []).slice();
          const index = queue.findIndex((item) => item.id === queueMatch[1]);
          if (index === -1) return sendJson(res, 404, { error: 'queue_item_not_found' });
          const [item] = queue.splice(index, 1);
          if (editing) {
            if (!body || (!Object.hasOwn(body, 'text') && !Object.hasOwn(body, 'position'))) {
              return sendJson(res, 400, { error: 'invalid_queue_edit' });
            }
            const text = Object.hasOwn(body, 'text') ? body.text : item.text;
            const position = Object.hasOwn(body, 'position') ? body.position : index + 1;
            if (typeof text !== 'string' || !text.trim()) return sendJson(res, 400, { error: 'empty_message' });
            if (!Number.isSafeInteger(position) || position < 1 || position > queue.length + 1) {
              return sendJson(res, 400, { error: 'invalid_queue_position' });
            }
            const edited = { ...item, text: scrubWorkerRunTokens(text.trim()) };
            if (edited.text !== item.text) delete edited.effectivePrompt;
            queue.splice(position - 1, 0, edited);
          }
          if (!commitLeadQueues([[lead, queue]], { stopReason: editing ? null : 'Removed by operator' })) return queueSaveError(res);
          scheduleLeadQueue(lead);
          broadcast('state');
          return sendJson(res, 200, { ok: true, leadId, queueId: item.id, queue: summarizeLeadQueue(lead) });
        }

        if (req.method === 'GET' && sub === 'goal') {
          return sendJson(res, 200, {
            ok: true,
            leadId,
            goal: lead.goal || null,
            capability: providerGoalLoopCapability(lead.provider, state.execMode),
          });
        }

        if (req.method === 'POST' && sub === 'goal') {
          const body = await readJsonBody(req);
          const result = await handleLeadGoalCommand(lead, body, { mode: body.mode, model: body.model, effort: body.effort });
          return sendJson(res, result.status, result.body);
        }

        if (req.method === 'GET' && sub === 'loop') {
          return sendJson(res, 200, {
            ok: true,
            leadId,
            loop: lead.loop || null,
          });
        }

        if (req.method === 'POST' && sub === 'loop') {
          const body = await readJsonBody(req);
          const result = await handleLeadLoopCommand(lead, body, { mode: body.mode, model: body.model, effort: body.effort });
          return sendJson(res, result.status, result.body);
        }

        if (req.method === 'GET' && sub === 'scheduler') {
          return sendJson(res, 200, {
            ok: true,
            leadId,
            scheduler: lead.scheduler || null,
          });
        }

        if (req.method === 'POST' && sub === 'scheduler') {
          const body = await readJsonBody(req);
          const result = await handleLeadSchedulerCommand(lead, body, { mode: body.mode, model: body.model, effort: body.effort });
          return sendJson(res, result.status, result.body);
        }

        if (message) {
          const { body, text, request } = message;
          if (!text) return sendJson(res, 400, { ok: false, error: 'empty_message', message: 'Message text cannot be empty.' });
          if (!leadIsAvailable(lead)) return sendJson(res, 409, { error: 'lead_unavailable' });
          if (!leadPlacementAllowed(lead)) return refuseLeadPlacement(res);
          if (browserCompletionReply(text)) {
            const observing = browserObservations.get(lead.signInWorkflow);
            if (observing) {
              await observing.catch(() => {});
              const replay = checkMessageRequest(body, pathname, text);
              if (replay.response) return sendJson(res, replay.status, replay.response);
            }
            const confirmed = lead.messages.at(-1);
            if (!lead.signInWorkflow && confirmed?.completedBrowserStep && confirmed.role === 'assistant' &&
                confirmed.turnStatus === 'done' && confirmed.browserSignIn?.state === 'signed_in') {
              if (!localOperatorRequest(req, host)) return sendJson(res, 403, { ok: false, message: 'Continue browser sign-in from the local operator window.' });
              const scope = signInScope(lead);
              if (confirmed.completedBrowserStep.workspaceId === scope.workspaceId && confirmed.completedBrowserStep.vaultScope === scope.vaultScope) {
                const result = acknowledgeBrowserStep(lead, text, request, confirmed);
                return sendJson(res, result.status, result.body);
              }
            }
          }
          const followup = assistedSignInReply(text, lead.signInWorkflow);
          if (followup && !localOperatorRequest(req, host))
            return sendJson(res, 403, { ok: false, message: 'Continue browser sign-in from the local operator window.' });
          const localCommand = followup
            ? (lead.signInWorkflow.phase === 'waiting' ? '/sign-in' : '/sign-in ' + text)
            : (websiteAccessCommand(text) || (isBareLoginRequest(text) ? '/sign-in' : null));
          let signInWorkflowPrompt = null;
          let signInHubCard = false;
          let formCompletionWorkflow = false;
          const continuedForm = !followup && !lead.signInWorkflow && continuedFormRequest(text, lead.messages, lead.workspaceId || null);
          if (isFormCompletion(text) || continuedForm) {
            if (!localOperatorRequest(req, host)) return sendJson(res, 403, { ok: false, message: 'Continue the form from the local operator window.' });
            const signInContext = currentWebsiteContext(lead.messages, lead.workspaceId || null);
            const lastBlocker = signInContext.blocker || lead.messages.at(-1)?.signInBlocker;
            const blockerOrigin = lastBlocker && lastBlocker.workspaceId === (lead.workspaceId || null)
              && lead.messages.find(m => m.id === lastBlocker.userId && m.role === 'user');
            const blockedTask = blockerOrigin ? { site: lastBlocker.site, text: blockerOrigin.text } : null;
            const pkState = passkeySharingManager.getPublicState();
            const passkeyAllowed = passkeySharingManager.isWorkspacePasskeyAllowed(lead.workspaceId || state.defaultWorkspaceId);
            const promptInput = (continuedForm?.text || text).replace(/^\/form-completion(?:\s+|$)/i, '').trim()
              || 'Prepare the requested form in a Computer card so only review and submit remain.';
            formCompletionWorkflow = true;
            signInWorkflowPrompt = buildFormCompletionWorkflowPrompt(promptInput, {
              blockedSite: blockedTask?.site || null,
              blockedTaskText: blockedTask?.text || '',
              passkey: { connected: Boolean(pkState?.connected), allowed: passkeyAllowed },
              savedSites: await savedSitesFor(lead),
            });
          } else if (localCommand || isWebsiteSignIn(text) || isWebsitePasswordReset(text)) {
            // Owner 2026-12-05: "/sign-in is owned by the hub, not the model". The hub answers
            // every /sign-in with a TEVault or Computer card in this same response, on every
            // provider, model and computer; the operator's own request runs once signed in.
            const effectiveAccessText = localCommand || text;
            const task = followup ? '' : signInTaskText(effectiveAccessText, lead.signInWorkflow);
            const result = await hubSignIn(lead, effectiveAccessText, request,
              { displayText: text, ...(task ? { originalTask: task, workflowPrompt: true } : {}) });
            return sendJson(res, result.status, result.body);
          }
          if (isGoalSlashMessage(text)) {
            const goalRes = await handleLeadGoalCommand(lead, text, { mode: body.mode, model: body.model, effort: body.effort, request });
            return sendJson(res, goalRes.status, goalRes.body);
          }
          if (isLoopSlashMessage(text)) {
            const loopRes = await handleLeadLoopCommand(lead, text, { mode: body.mode, model: body.model, effort: body.effort, request });
            return sendJson(res, loopRes.status, loopRes.body);
          }
          if (isSchedulerSlashMessage(text)) {
            const schedRes = await handleLeadSchedulerCommand(lead, text, { mode: body.mode, model: body.model, effort: body.effort, request });
            return sendJson(res, schedRes.status, schedRes.body);
          }
          if (body.busyAction !== undefined && !['steer', 'queue'].includes(body.busyAction)) {
            return sendJson(res, 400, { error: 'invalid_busy_action' });
          }
          const isIncomingNativeSlash = Boolean(!signInWorkflowPrompt && (body.nativeSlash === true || (text.startsWith('/') && parseNativeSlashInvocation(text))));
          const autoRouted = Boolean(!signInWorkflowPrompt && !isIncomingNativeSlash && body.allowAutoRoute && state.autoManageLeads && !(body.busyAction && leadIsBusy(lead)));
          const targetLead = autoRouted ? pickMessageLead(lead) : lead;
          const autoRoutedFrom = targetLead !== lead ? lead.id : null;
          const targetProvider = getLeadProviderMeta(targetLead);
          const autoRouteReason = !autoRouted ? null : autoRoutedFrom
            ? `Manage My Leads routed from "${lead.name}" to "${targetLead.name}" (${targetProvider.name}, highest-priority healthy lead)`
            : `Manage My Leads kept turn on "${targetLead.name}" (${targetProvider.name}, highest-priority healthy lead)`;

          if (targetLead.provider !== 'custom' && Object.prototype.hasOwnProperty.call(body, 'effort')) {
            const targetModel = resolveModel(targetLead.provider, body.model || targetLead.model);
            const effCheck = validateEffortForModel(targetModel, body.effort);
            if (!effCheck.ok) {
              return sendJson(res, 400, { ok: false, error: effCheck.error, message: effCheck.message });
            }
            body.effort = effCheck.effort;
          }

          // Fleet Twin: the request also goes to the lead's twin, which then checks the lead's answer.
          const twinCycleId = !signInWorkflowPrompt && !isIncomingNativeSlash && twinModeApplies(targetLead)
            ? `tw_${crypto.randomBytes(4).toString('hex')}` : null;
          const options = {
            mode: signInWorkflowPrompt ? (body.mode || 'ACT') : body.mode,
            model: body.model, effort: body.effort, touchedFiles: body.touchedFiles,
            nativeSlash: signInWorkflowPrompt ? false : (body.nativeSlash === true),
            autoRoutedFrom, autoRouteReason,
            ...(twinCycleId ? { twinRun: { cycleId: twinCycleId, leadId: targetLead.id, kind: 'request', round: 0 } } : {}),
            ...(signInWorkflowPrompt ? {
              promptOverride: signInWorkflowPrompt,
              signInWorkflowPrompt: true,
              ...(signInHubCard ? { signInHubCard: true } : {}),
              ...(formCompletionWorkflow ? { formCompletionWorkflow: true,
                ...(continuedForm ? { formCompletionSourceId: continuedForm.id } : {}) } : {}),
            } : {}),
          };
          const routeReceipt = { autoRouted, autoRoutedFrom, autoRouteReason };
          const previousSignInWorkflow = signInWorkflowPrompt ? lead.signInWorkflow : undefined;
          if (signInWorkflowPrompt && lead.signInWorkflow) lead.signInWorkflow = null;
          const undoTwinCycle = twinCycleId ? prepareTwinCycle(targetLead, text, twinCycleId) : null;
          const steered = targetLead === lead && body.busyAction === 'steer'
            ? steerLeadMessage(lead, text, body, request, routeReceipt, options) : null;
          const [result] = steered ? [await steered]
            : submitLeadMessages([targetLead], text, options, { request, routeReceipt }) || [];
          if (!result || result.saveFailed) {
            if (signInWorkflowPrompt && previousSignInWorkflow !== undefined) lead.signInWorkflow = previousSignInWorkflow;
            undoTwinCycle?.();
            return queueSaveError(res);
          }
          if (twinCycleId) {
            startTwinWork(targetLead, text, twinCycleId);
            saveState();
            broadcast('state');
          }
          return sendJson(res, result.queued ? 202 : 200, {
            ok: true,
            autoRouted,
            autoRoutedFrom,
            autoRouteReason,
            ...result,
          });
        }

        if (req.method === 'POST' && sub === 'pr') {
          if (scopedWorkspace(state.workspaces.find(ws => ws.id === lead.workspaceId)))
            return sendJson(res, 403, {error: 'workspace_git_outside_scope'});
          if ((lead.computerId || LOCAL_COMPUTER_ID) !== LOCAL_COMPUTER_ID) {
            return sendJson(res, 400, {
              ok: false,
              error: 'remote_not_available',
              message: 'PR staging is not available for leads on another computer yet.',
            });
          }
          const body = await readJsonBody(req);
          if (body.baseBranch !== undefined && !isSafeGitBranchName(body.baseBranch)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_base_branch', message: 'That base branch name is not valid.' });
          }
          const staged = await stageLeadPr({
            workspace: lead.workspace,
            branch: lead.branch,
            title: body.title || `${lead.name} (${lead.branch})`,
            baseBranch: body.baseBranch || 'main',
          });
          await refreshLeadGitState(lead, { force: true }).catch(() => false);
          const stagedFiles = Array.isArray(lead.diffs)
            ? lead.diffs.map((d) => d.file).filter(Boolean)
            : [];
          const summary = `Staged on ${staged.branch} — ready to push & open PR`;
          lead.prStatus = {
            title: staged.title,
            url: staged.url,
            at: staged.stagedAt,
            mode: staged.mode,
            isGitRepo: staged.isGitRepo,
            branch: staged.branch,
            headSha: staged.headSha,
            aheadCount: staged.aheadCount,
            dirtyCount: staged.dirtyCount,
            stagedFiles,
            statSummary: staged.statSummary,
            summary,
            ghAvailable: staged.ghAvailable,
            readyCommand: staged.readyCommand,
          };
          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: nowIso(),
            author: lead.id,
            provider: lead.provider,
            tag: 'PR',
            text: staged.isGitRepo
              ? `${summary} (${staged.headSha || 'HEAD'}, ${staged.dirtyCount} changed).`
              : `${summary} (local staging prepared).`,
          });
          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, {
            ok: true,
            mode: staged.mode,
            branch: staged.branch,
            stagedFiles,
            summary,
            pr: lead.prStatus,
            state: snap,
          });
        }

        if (req.method === 'POST' && sub === 'worktree') {
          if (scopedWorkspace(state.workspaces.find(ws => ws.id === lead.workspaceId)))
            return sendJson(res, 403, {error: 'workspace_git_outside_scope'});
          if ((lead.computerId || LOCAL_COMPUTER_ID) !== LOCAL_COMPUTER_ID) {
            return sendJson(res, 400, {
              ok: false,
              error: 'remote_not_available',
              message: 'Git worktrees are not available for leads on another computer yet.',
            });
          }
          const body = await readJsonBody(req);
          try {
            const wt = await createLeadWorktree(lead.id, {
              repoRoot: body.repoRoot || lead.workspace,
              ref: body.ref || 'HEAD',
              branchName: body.branchName || null,
              copyFiles: Array.isArray(body.copyFiles) ? body.copyFiles : [],
            });
            lead.worktreePath = wt.worktreePath;
            lead.workspace = wt.worktreePath;
            lead.branch = wt.branch;
            lead.isGitRepo = true;
            await refreshLeadGitState(lead, { force: true }).catch(() => false);
            addBoardActivity({
              id: `b_${crypto.randomBytes(3).toString('hex')}`,
              at: nowIso(),
              author: lead.id,
              provider: lead.provider,
              tag: 'WORKTREE',
              text: `Created isolated worktree for "${lead.name}" on branch ${wt.branch} (${wt.blockedCredentials.length} secret files fenced).`,
            });
            saveState();
            const snap = fullSnapshot();
            broadcast('state', snap);
            return sendJson(res, 201, { ok: true, worktree: wt, lead: publicLead(lead), state: snap });
          } catch (err) {
            if (err instanceof WorktreeRefusedError || err instanceof WorktreeIndeterminateError) {
              return sendJson(res, 400, { ok: false, error: err.code, message: err.message });
            }
            throw err;
          }
        }

        const workerResultMatch = sub.match(/^workers\/([a-zA-Z0-9_-]+)\/result$/);
        if (req.method === 'GET' && workerResultMatch) {
          const result = findWorkerResult(lead, workerResultMatch[1]);
          if (!result) return sendJson(res, 404, { ok: false, error: 'worker_not_found' });
          if (!isTerminalWorkerStatus(result.status)) return sendJson(res, 409, { ok: false, error: 'worker_result_pending' });
          return sendJson(res, 200, { ok: true, worker: result });
        }

        const stopWorkerMatch = sub.match(/^workers\/([a-zA-Z0-9_-]+)\/stop$/);
        if (req.method === 'POST' && stopWorkerMatch) {
          const body = await readJsonBody(req);
          const reason = typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim().slice(0, 120)
            : 'Stopped by operator';
          const workerId = stopWorkerMatch[1];
          const parkedLeadWorker = clearParkedLeadTurns(lead, reason, workerId);
          if (parkedLeadWorker === null) return queueSaveError(res);
          const connectStopped = !parkedLeadWorker ? await stopConnectWorker(lead, workerId, reason) : null;
          const out = parkedLeadWorker
            ? { ok: true, stopped: true, workerId, killedPid: null, remoteStop: null, worker: lead.workers.find((row) => row.id === workerId) }
            : (connectStopped || await workerRunner.stopWorker(lead, workerId, reason));
          if (!out.ok) {
            const { status, ...result } = out;
            if (result.worker) result.worker = clientWorkerView(result.worker);
            return sendJson(res, status || 404, result);
          }
          const snap = fullSnapshot();
          return sendJson(res, 200, {
            ok: true,
            stopped: out.stopped,
            workerId: out.workerId,
            killedPid: out.killedPid,
            remoteStop: out.remoteStop || null,
            worker: clientWorkerView(out.worker),
            state: snap,
          });
        }

        if (req.method === 'POST' && (sub === 'dispatch-worker' || sub === 'workers')) {
          const body = await readJsonBody(req);
          const rawComputerId = typeof body.computerId === 'string' ? body.computerId.trim() : '';
          const explicitAuto = rawComputerId.toLowerCase() === 'auto';
          const leadCompId = lead.computerId || LOCAL_COMPUTER_ID;
          const leadCompLimited = !resources.check({ computerId: leadCompId, workspaceId: lead.workspaceId }).ok;
          const implicitAuto = !rawComputerId && (state.automaticComputeManagement !== false || leadCompId === LOCAL_COMPUTER_ID || leadCompLimited);
          const rawResCheck = (rawComputerId && !explicitAuto)
            ? resources.check({ computerId: rawComputerId, workspaceId: lead.workspaceId })
            : null;
          const rawHostResourceLimited = Boolean(
            rawResCheck && !rawResCheck.ok
            && ['cpu', 'load', 'memory', 'capacity', 'cpu_unverified', 'resources_unverified'].includes(rawResCheck.code)
          );
          const rawHostAllowedToRun = rawComputerId === LOCAL_COMPUTER_ID
            || (computersStore.exists(rawComputerId) && computersStore.get(rawComputerId)?.allowWorkers !== false)
            || isConnectWorkComputerEligible(findConnectLeadComputerSync(rawComputerId));
          const blockedHostSpill = Boolean(rawComputerId && !explicitAuto)
            && state.automaticComputeManagement !== false
            && body.pinComputer !== true
            && rawHostAllowedToRun
            && rawHostResourceLimited;
          const isTeciKind = body.kind === 'teci' || body.kind === 'teci-api' || body.provider === 'teci';
          let targetComputerId = (rawComputerId && !explicitAuto)
            ? rawComputerId
            : leadCompId;
          let autoPlacement = null;
          if ((explicitAuto || implicitAuto || blockedHostSpill) && !isTeciKind) {
            const leadWsNorm = typeof lead?.workspace === 'string' ? lead.workspace.trim() : '';
            const spillBody = blockedHostSpill
              ? {
                  ...body,
                  ...(typeof body.folder === 'string' && body.folder.trim() === leadWsNorm ? { folder: '' } : {}),
                  ...(typeof body.workspace === 'string' && body.workspace.trim() === leadWsNorm ? { workspace: '' } : {}),
                }
              : body;
            const resolved = await resolveAutoWorkerTarget({ lead, body: spillBody, delegation: false });
            const chosenConnectAdmitted = Boolean(resolved?.connectComp)
              && !(resolved?.candidates || []).some((c) => c.computerId === resolved.computerId && c.admissionOk === false);
            if (chosenConnectAdmitted || ((explicitAuto || implicitAuto) && !resolved?.connectComp)) {
              autoPlacement = resolved;
              targetComputerId = autoPlacement.computerId || LOCAL_COMPUTER_ID;
            }
          }
          if (!computersStore.exists(targetComputerId)) {
            const connectComp = autoPlacement?.connectComp || await resolveConnectWorkerComputer(targetComputerId);
            if (connectComp) {
              const out = await dispatchConnectWorker(lead, connectComp, {
                ...body,
                ...(autoPlacement?.connectComp && autoPlacement?.folder ? { folder: autoPlacement.folder } : {}),
                ...(autoPlacement?.decision ? { placementDecision: autoPlacement.decision } : {}),
              });
              if (!out.ok) {
                return sendJson(res, out.status || 400, { ok: false, error: out.error, message: out.message });
              }
              return sendJson(res, out.status || 201, { ok: true, worker: clientWorkerView(out.worker), preflight: out.preflight, state: out.state });
            }
            return sendJson(res, 404, {
              ok: false,
              error: 'computer_not_found',
              message: 'That computer is not saved. Choose This computer or add it under Computers first.',
            });
          }

          // Fail-closed workspace placement guard
          const requestedFolder = (typeof body.folder === 'string' && body.folder.trim())
            || (typeof body.workspace === 'string' && body.workspace.trim())
            || (autoPlacement?.sshComp ? autoPlacement.folder : null)
            || lead.workspace;
          const { allowed, workspace: leadWs } = workerComputerAllowed(lead, targetComputerId, requestedFolder);
          if (!allowed) {
            return sendJson(res, 400, {
              ok: false,
              error: 'worker_computer_not_allowed',
              message: 'Worker placement requires a grant on both the lead and target computers. Allowed: ' + (leadWs?.allowedWorkerComputers || []).join(', '),
            });
          }

          if (state.execMode !== 'live-cli' && targetComputerId !== LOCAL_COMPUTER_ID) {
            const remoteComp = computersStore.get(targetComputerId);
            if (remoteComp?.probe && remoteComp.probe.reachable === false) {
              return sendJson(res, 400, {
                ok: false,
                error: 'computer_unreachable',
                message: `Computer "${remoteComp.name || targetComputerId}" is currently unreachable.`,
              });
            }
          }

          const wantsHostedTeciWorker = Boolean(
            state.execMode === 'live-cli'
            && teloginsStore.isTeciApiEnabled()
            && state.offloadPolicy?.mode !== 'frontier-only'
            && state.offloadPolicy?.mode !== 'local-only'
            && state.offloadPolicy?.mode !== 'teci-local'
            && (body.kind === 'teci' || body.kind === 'teci-api' || body.provider === 'teci')
          );

          if (wantsHostedTeciWorker) {
            const teciPol = currentTeciNodesPolicy(state);
            if (!teciPol.apiActive || teciPol.effectiveNodes <= 0) {
              return sendJson(res, 400, {
                ok: false,
                error: 'teci_api_disabled',
                message: 'TECI API is off (0n). Enable TECI API to run TECI workers.',
              });
            }
            const workerId = `w_${crypto.randomBytes(3).toString('hex')}`;
            const teciSlotKey = `teci:${workerId}`;
            const teciClaim = typeof fleetBudget?.claimTeci === 'function'
              ? fleetBudget.claimTeci(teciSlotKey, { count: 1 })
              : null;
            if (teciClaim && !teciClaim.admit) {
              const queued = await workerRunner.dispatchWorker(lead, { ...body, computerId: targetComputerId });
              if (!queued.ok) {
                return sendJson(res, queued.status || 400, { ok: false, error: queued.error, message: queued.message });
              }
              return sendJson(res, queued.status || 202, { ok: true, worker: clientWorkerView(queued.worker), preflight: queued.preflight, state: queued.state });
            }
            const wMode = body.mode === 'READ' ? 'READ' : (body.mode === 'ACT' ? 'ACT' : (lead.mode === 'READ' ? 'READ' : 'ACT'));
            const wTitle = String(body.title || body.name || 'Hosted TECI Offload Worker').trim().slice(0, 120);
            const wObjective = String(body.objective || body.prompt || wTitle).trim();
            const wTouched = Array.isArray(body.touchedFiles) ? body.touchedFiles : [];
            const preflight = preflightContract({
              title: wTitle,
              objective: wObjective,
              mode: wMode,
              touchedFiles: wTouched,
              checks: Array.isArray(body.checks) ? body.checks : [],
              autoFillChecks: true,
            });
            const apiBase = normalizeTeciBaseUrl(teloginsStore.getApiUrl());
            const startedAt = Date.now();
            activeHostedTeciWorkers += 1;
            let placeRes;
            try {
              placeRes = await apiClient.placeWorker({
                contract: {
                  title: wTitle,
                  objective: wObjective,
                  mode: wMode,
                  touchedFiles: preflight.touchedFiles,
                  checks: preflight.checks,
                },
                mode: 'teci-api',
                includePreview: body.includePreview !== false,
                maxTokens: Number.isInteger(Number(body.maxTokens)) ? Number(body.maxTokens) : 4096,
              });
            } finally {
              activeHostedTeciWorkers = Math.max(0, activeHostedTeciWorkers - 1);
              if (teciClaim?.admit) {
                fleetBudget.releaseTeci(teciSlotKey);
                void runResourceSweep().catch(() => {});
              }
            }
            const elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
            const offloadedHit = Boolean(placeRes.ok && placeRes.offload && !placeRes.fallback && !placeRes.escalateFrontier);

            if (offloadedHit) {
              recordRealOffloadOutcome({
                lead,
                offloaded: true,
                fallback: false,
                teciUsage: placeRes.usage,
                taskClass: placeRes.taskClass || 'verify-draft',
                latencyMs: placeRes.latencyMs,
              });
            } else {
              if (placeRes.escalateFrontier) {
                noteTeciEscalation(placeRes.reason || 'escalate_frontier');
              }
              recordRealOffloadOutcome({
                lead,
                offloaded: false,
                fallback: true,
                taskClass: placeRes.escalateFrontier ? 'high-stakes' : (placeRes.taskClass || 'verify-draft'),
                latencyMs: placeRes.latencyMs,
              });
            }

            const teciTokens = offloadedHit ? extractUsageTokens(placeRes.usage).totalTok : 0;
            const savedTokensK = offloadedHit && teciTokens > 0 ? Number((teciTokens / 1000).toFixed(3)) : 0;
            const checks = [...preflight.checks, offloadedHit ? 'verified ✓' : { name: placeRes.reason || 'teci-fallback', pass: false }];
            const worker = {
              id: workerId,
              name: wTitle,
              role: offloadedHit ? 'Hosted TECI Offload Worker' : (placeRes.escalateFrontier ? 'Escalated to Frontier' : 'TECI API Fallback'),
              placement: offloadedHit ? 'teci' : 'frontier',
              provider: 'teci',
              computerId: LOCAL_COMPUTER_ID,
              computerName: LOCAL_COMPUTER_NAME,
              folder: lead.workspace || '~/workspace/teharness',
              mode: wMode,
              nodes: 1,
              status: offloadedHit ? 'done' : 'failed',
              elapsedSec,
              checks,
              kvSavings: offloadedHit ? `TECI API (${teciTokens} tok)` : 'Fallback ($0.00)',
              output: placeRes.output || null,
              usage: placeRes.usage || null,
              failClosed: Boolean(placeRes.escalateFrontier || preflight.failClosed),
              logs: [
                `[preflight] f(x) contract validated: ${preflight.openPoints.length} open · ${preflight.compactBytes} B`,
                `[teci-api] POST ${apiBase}/place-worker (HTTP ${placeRes.httpStatus || 0}, ${placeRes.latencyMs || 0}ms)`,
                offloadedHit
                  ? `[receipt] fc_${workerId} offloaded cleanly (${teciTokens} tok measured) ✓`
                  : `[fallback] ${placeRes.reason || 'unavailable'} — $0.00 saved`,
              ],
              receipt: buildContractReceipt({
                id: `fc_${workerId}`,
                title: wTitle,
                placement: offloadedHit ? `Hosted TECI API (${apiBase})` : `Fallback (${placeRes.reason || 'unavailable'})`,
                checks,
                offloaded: offloadedHit,
                savedTokensK,
                elapsedSec,
                failClosed: Boolean(placeRes.escalateFrontier || preflight.failClosed),
                markers: preflight.highStakes.markers,
                mode: wMode,
                taskClass: placeRes.taskClass || 'verify-draft',
                apiStatus: apiClient.getApiStatus(),
                openPoints: preflight.openPoints.length,
              }),
            };
            lead.workers = [worker, ...(lead.workers || [])].slice(0, 12);
            saveState();
            const snap = fullSnapshot();
            broadcast('state', snap);
            return sendJson(res, 201, { ok: true, worker, preflight, placement: placeRes, state: snap });
          }

          const out = await workerRunner.dispatchWorker(lead, autoPlacement
            ? { ...body, computerId: targetComputerId, ...(autoPlacement.sshComp && !body.folder && !body.workspace && autoPlacement.folder ? { folder: autoPlacement.folder } : {}), autoPlaced: true }
            : body);
          if (!out.ok) {
            return sendJson(res, out.status || 400, { ok: false, error: out.error, message: out.message });
          }
          return sendJson(res, out.status || 201, { ok: true, worker: clientWorkerView(out.worker), preflight: out.preflight, state: out.state });
        }

        const askMatch = sub.match(/^asks\/([a-zA-Z0-9_-]+)\/resolve$/);
        if (req.method === 'POST' && askMatch) {
          const body = await readJsonBody(req);
          const ask = (lead.asks || []).find((a) => a.id === askMatch[1]);
          if (!ask) return sendJson(res, 404, { ok: false, error: 'ask_not_found', message: `Ask "${askMatch[1]}" was not found on lead "${lead.name}".` });
          ask.resolved = true;
          ask.answer = String(body.answer || ask.options?.[0] || 'Approved');
          ask.resolvedAt = nowIso();
          const askProv = getLeadProviderMeta(lead);
          const askModelLabel = lead.modelLabel || askProv.model;
          lead.messages.push({
            id: `m_${crypto.randomBytes(4).toString('hex')}`,
            role: 'assistant',
            at: nowIso(),
            elapsedSec: 0.18,
            provider: lead.provider,
            providerLabel: askProv.name,
            model: askModelLabel,
            modelLabel: askModelLabel,
            routeBadge: 'Worker Ask Resolved & Resumed',
            text: `Resumed \`${ask.worker}\` with decision: **${ask.answer}**. Contract checks remain green.`,
          });
          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, { ok: true, ask, state: snap });
        }
      }

      if (req.method === 'GET' && pathname === '/api/native-commands') {
        const provParam = String(url.searchParams.get('provider') || '').trim().toLowerCase() || null;
        const cwdParam = String(url.searchParams.get('cwd') || '').trim() || null;
        const active = (state.leads || []).find((l) => l.id === state.activeLeadId) || state.leads?.[0] || null;
        const effectiveCwd = cwdParam || active?.workspace || options.defaultWorkspace || process.cwd();
        const wantRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
        if (wantRefresh) {
          const targets = provParam && NATIVE_CLI_PROVIDERS.includes(provParam) ? [provParam] : NATIVE_CLI_PROVIDERS;
          await Promise.allSettled(targets.map((p) => nativeCommands.refreshProvider(p, { cwd: effectiveCwd, force: true })));
        } else {
          nativeCommands.triggerBackgroundRefresh({ cwd: effectiveCwd, provider: provParam });
        }
        return sendJson(res, 200, {
          ok: true,
          ...nativeCommands.getSnapshot(provParam),
        });
      }

      if (req.method === 'GET' && pathname === '/api/archived-leads') {
        reconcileChatArchive();
        const activeIds = new Set((state.leads || []).map((l) => l.id));
        const q = url.searchParams.get('q') || '';
        const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, limitRaw)) : 200;
        const { chats, total } = chatArchive.list({ query: q, excludeIds: activeIds, limit });
        return sendJson(res, 200, {
          ok: true,
          chats: chats.map(enrichArchivedChat),
          total,
        });
      }

      const archivedLeadMatch = pathname.match(/^\/api\/archived-leads\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
      if (archivedLeadMatch) {
        const archivedId = archivedLeadMatch[1];
        const sub = archivedLeadMatch[2] || '';

        if (req.method === 'GET' && !sub) {
          reconcileChatArchive();
          const rec = chatArchive.get(archivedId);
          if (!rec) {
            return sendJson(res, 404, {
              ok: false,
              error: 'archived_chat_not_found',
              message: `Archived chat "${archivedId}" was not found.`,
            });
          }
          const hist = store.readLeadHistory(rec.id);
          const allMsgs = Array.isArray(hist?.messages) ? hist.messages : [];
          const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
          const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(2000, limitRaw)) : 50;
          return sendJson(res, 200, {
            ok: true,
            chat: enrichArchivedChat(rec),
            messageCount: allMsgs.length,
            messages: allMsgs.slice(-limit),
          });
        }

        if (req.method === 'POST' && sub === 'resume') {
          const body = await readJsonBody(req);
          const pinToSide = body.pinToSide === true;

          // If this chat is already active in state.leads, focus/pin it cleanly without duplicating.
          const existingActive = (state.leads || []).find((l) => l.id === archivedId);
          if (existingActive) {
            if (pinToSide && state.activeLeadId && state.activeLeadId !== existingActive.id) {
              state.sideLeadIds = [existingActive.id];
              state.sideChatsExplicit = true;
            } else {
              state.activeLeadId = existingActive.id;
              existingActive.unread = 0;
            }
            saveState();
            const snap = fullSnapshot();
            broadcast('state', snap);
            return sendJson(res, 200, {
              ok: true,
              alreadyActive: true,
              resumed: false,
              lead: publicLead(existingActive),
              state: snap,
            });
          }

          reconcileChatArchive();
          const record = chatArchive.get(archivedId);
          if (!record) {
            return sendJson(res, 404, {
              ok: false,
              error: 'archived_chat_not_found',
              message: `Archived chat "${archivedId}" was not found.`,
            });
          }

          const fallbackNotes = [];
          const customProvidersList = teloginsStore.getPublicCustomProviders();

          // Resolve workspace and computer, preserving original placement whenever still allowed.
          let targetWorkspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim()
            ? body.workspaceId.trim()
            : record.workspaceId;
          let targetWorkspaceObj = (state.workspaces || []).find((w) => w.id === targetWorkspaceId) || null;
          if (!targetWorkspaceObj && record.workspace) {
            targetWorkspaceObj = (state.workspaces || []).find((w) =>
              w.path === record.workspace
              || (Array.isArray(w.folders) && w.folders.some((f) => f.path === record.workspace))
            ) || null;
          }
          if (!targetWorkspaceObj) {
            targetWorkspaceObj = (state.workspaces || []).find((w) => w.id === state.defaultWorkspaceId)
              || (state.workspaces || [])[0]
              || null;
            if (record.workspaceId && targetWorkspaceObj && targetWorkspaceObj.id !== record.workspaceId) {
              fallbackNotes.push(`workspace → ${targetWorkspaceObj.name}`);
            }
          }
          targetWorkspaceId = targetWorkspaceObj?.id || null;

          let targetComputerId = typeof body.computerId === 'string' && body.computerId.trim()
            ? body.computerId.trim()
            : (record.computerId || LOCAL_COMPUTER_ID);
          let targetFolder = typeof body.workspace === 'string' && body.workspace.trim()
            ? body.workspace.trim()
            : (record.workspace || '');

          const defaultFolderFor = (cid, wsObj) => {
            const isRem = cid !== LOCAL_COMPUTER_ID;
            const remComp = isRem ? computersStore.get(cid) : null;
            const connComp = isRem && !remComp ? findConnectLeadComputerSync(cid) : null;
            return (wsObj && wsObj.computerId === cid && wsObj.path)
              || wsObj?.folders?.find((f) => f.computerId === cid)?.path
              || (isRem ? (connComp?.folder || remComp?.probe?.home || '~') : (options.defaultWorkspace || '~/workspace/teharness'));
          };

          if (!targetFolder) targetFolder = defaultFolderFor(targetComputerId, targetWorkspaceObj);

          const placementValid = (cid, wsId, folder) => Boolean(
            cid && (computersStore.exists(cid) || findConnectLeadComputerSync(cid))
            && leadPlacementAllowed({ workspaceId: wsId, computerId: cid, workspace: folder })
          );

          if (!placementValid(targetComputerId, targetWorkspaceId, targetFolder)) {
            const candidateComputers = [
              targetComputerId,
              targetWorkspaceObj?.computerId,
              ...(Array.isArray(targetWorkspaceObj?.allowedWorkerComputers) ? targetWorkspaceObj.allowedWorkerComputers : []),
              LOCAL_COMPUTER_ID,
            ].filter(Boolean);
            let recoveredPlacement = null;
            for (const cid of candidateComputers) {
              const candFolder = cid === targetComputerId ? targetFolder : defaultFolderFor(cid, targetWorkspaceObj);
              if (placementValid(cid, targetWorkspaceId, candFolder)) {
                recoveredPlacement = { computerId: cid, folder: candFolder };
                break;
              }
              const wsDefFolder = defaultFolderFor(cid, targetWorkspaceObj);
              if (wsDefFolder !== candFolder && placementValid(cid, targetWorkspaceId, wsDefFolder)) {
                recoveredPlacement = { computerId: cid, folder: wsDefFolder };
                break;
              }
            }
            if (!recoveredPlacement) return refuseLeadPlacement(res);
            if (recoveredPlacement.computerId !== targetComputerId) {
              fallbackNotes.push(`computer → ${displayComputerName(recoveredPlacement.computerId)}`);
            }
            targetComputerId = recoveredPlacement.computerId;
            targetFolder = recoveredPlacement.folder;
          }

          const isRemote = targetComputerId !== LOCAL_COMPUTER_ID;
          const computerName = displayComputerName(targetComputerId);

          // Resolve provider, model, effort, speedTier, and optional pinned account.
          let targetProvider = typeof body.provider === 'string' && body.provider.trim()
            ? body.provider.trim()
            : (record.provider || 'antigravity');
          let targetCustomProvider = null;
          let providerFallback = false;

          if (targetProvider === 'custom' || (record.customProviderId && !body.provider)) {
            const customId = typeof body.customProviderId === 'string' && body.customProviderId.trim()
              ? body.customProviderId.trim()
              : record.customProviderId;
            targetCustomProvider = customProvidersList.find((c) => c.id === customId) || null;
            if (targetCustomProvider) {
              targetProvider = 'custom';
            } else {
              const compEntry = listAllComputers().find((c) => c.id === targetComputerId);
              targetProvider = (compEntry?.vendors && compEntry.vendors[0]) || 'antigravity';
              providerFallback = true;
              fallbackNotes.push(`provider → ${instanceProviders[targetProvider]?.name || targetProvider}`);
            }
          } else if (!instanceProviders[targetProvider]) {
            const compEntry = listAllComputers().find((c) => c.id === targetComputerId);
            targetProvider = (compEntry?.vendors && compEntry.vendors[0]) || 'antigravity';
            providerFallback = true;
            fallbackNotes.push(`provider → ${instanceProviders[targetProvider]?.name || targetProvider}`);
          }

          if (isRemote && (targetProvider === 'ollama' || targetProvider === 'teci')) {
            const compEntry = listAllComputers().find((c) => c.id === targetComputerId);
            targetProvider = (compEntry?.vendors && compEntry.vendors[0]) || 'antigravity';
            providerFallback = true;
            fallbackNotes.push(`provider → ${instanceProviders[targetProvider]?.name || targetProvider}`);
          }

          let targetAccountId = null;
          if (targetProvider !== 'custom' && record.accountId && !providerFallback && targetProvider === record.provider) {
            const accCheck = teloginsStore.validateCliAccount(targetProvider, record.accountId, targetComputerId);
            if (accCheck.ok) targetAccountId = accCheck.accountId;
          }

          let provName;
          let resolvedModel;
          let targetEffort;
          if (targetProvider === 'custom' && targetCustomProvider) {
            provName = targetCustomProvider.label;
            const customModel = typeof body.model === 'string' && body.model.trim()
              ? body.model.trim().slice(0, 128)
              : (record.model || targetCustomProvider.model);
            resolvedModel = {
              id: customModel,
              label: customModel,
              short: shortenModelLabel(customModel, targetCustomProvider.label),
              efforts: [],
            };
            targetEffort = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unlimited'].includes(body.effort || record.effort)
              ? (body.effort || record.effort)
              : 'high';
          } else {
            const prov = instanceProviders[targetProvider];
            provName = prov.name;
            const requestedModel = typeof body.model === 'string' && body.model.trim()
              ? body.model.trim()
              : (providerFallback ? undefined : (record.model || undefined));
            resolvedModel = resolveModel(targetProvider, requestedModel);
            const rawEffort = body.effort !== undefined ? body.effort : record.effort;
            targetEffort = effectiveEffort(resolvedModel, rawEffort);
          }

          const targetSpeedTier = SPEED_TIERS.includes(body.speedTier || record.speedTier)
            ? (body.speedTier || record.speedTier)
            : 'standard';

          // Load full message transcript and worker logs from lead-history/<id>.json.
          const hist = store.readLeadHistory(record.id);
          const restoredMessages = Array.isArray(hist?.messages) ? structuredClone(hist.messages) : [];
          const savedWorkerLogs = hist?.workerLogs && typeof hist.workerLogs === 'object' ? hist.workerLogs : {};
          const restoredWorkers = Array.isArray(record.workers)
            ? record.workers.map((w) => {
                const copy = structuredClone(w);
                if (!isTerminalWorkerStatus(copy.status)) copy.status = 'stopped';
                copy.logs = Array.isArray(savedWorkerLogs[copy.id]) ? structuredClone(savedWorkerLogs[copy.id]) : [];
                return copy;
              })
            : [];

          const leadName = (typeof body.name === 'string' && body.name.trim())
            ? body.name.trim().slice(0, 80)
            : (record.title || record.name || allocateLeadName());
          const branch = record.branch || (isRemote ? 'remote' : 'main');
          const placementChanged = targetComputerId !== (record.computerId || LOCAL_COMPUTER_ID)
            || targetFolder !== (record.workspace || '')
            || targetWorkspaceId !== (record.workspaceId || null);

          const keepCliSession = Boolean(
            record.cliSession?.threadId
            && !placementChanged
            && !providerFallback
            && targetProvider === record.cliSession.provider
            && targetComputerId === (record.cliSession.computerId || LOCAL_COMPUTER_ID)
            && (!targetAccountId || !record.cliSession.accountId || targetAccountId === record.cliSession.accountId)
          );

          const restoredCliSession = keepCliSession ? structuredClone(record.cliSession) : null;
          const pendingHandoffContext = !restoredCliSession && restoredMessages.length > 0
            ? buildHandoffContext(
                { id: record.id, name: leadName, branch, messages: restoredMessages },
                record.providerLabel || provName,
                { maxTurns: 12, maxChars: 6000 }
              )
            : null;

          const resumedAt = nowIso();
          const wsDisplay = targetWorkspaceObj?.name || record.workspaceName || targetFolder || 'Workspace';
          const sessionNote = restoredCliSession ? 'native session' : 'history restored';
          const fallbackSuffix = fallbackNotes.length ? ` · adjusted: ${fallbackNotes.join(', ')}` : '';
          const resumeDivider = {
            id: `m_${crypto.randomBytes(4).toString('hex')}`,
            role: 'system',
            kind: 'handoff',
            ts: resumedAt,
            at: resumedAt,
            text: `Resumed "${leadName}" · ${provName} · ${resolvedModel.label} · ${wsDisplay} (${computerName}) · ${sessionNote}${fallbackSuffix}`,
            toProvider: targetProvider === 'custom' && targetCustomProvider ? `custom:${targetCustomProvider.id}` : targetProvider,
            model: resolvedModel.id,
          };

          const accInfo = teloginsStore.describeLeadAccount(targetProvider, targetAccountId, targetComputerId, computerName, {
            affinityId: restoredCliSession?.accountId || null,
          });

          const resumedLead = {
            id: record.id,
            name: leadName,
            computerId: targetComputerId,
            computerName,
            accountId: targetAccountId,
            accountLabel: accInfo.label,
            accountInfo: accInfo,
            provider: targetProvider,
            customProviderId: targetCustomProvider ? targetCustomProvider.id : null,
            customProviderLabel: targetCustomProvider ? targetCustomProvider.label : null,
            workspaceId: targetWorkspaceId,
            ...(restoredCliSession ? { cliSession: restoredCliSession } : {}),
            cliSessionId: restoredCliSession ? (record.cliSessionId || restoredCliSession.threadId) : null,
            providerSessionId: restoredCliSession ? (record.providerSessionId || null) : null,
            threadId: restoredCliSession ? (record.threadId || restoredCliSession.threadId) : null,
            pendingHandoffContext,
            ...(pendingHandoffContext ? { pendingHandoffFrom: record.providerLabel || provName } : {}),
            model: resolvedModel.id,
            modelLabel: resolvedModel.label,
            modelShort: resolvedModel.short,
            modelEfforts: [...(resolvedModel.efforts || [])],
            workspace: targetFolder,
            branch,
            status: 'ready',
            mode: record.mode === 'READ' ? 'READ' : 'ACT',
            effort: targetEffort,
            parallelism: normalizeParallelism(record.parallelism),
            speedTier: targetSpeedTier,
            offloadMode: record.offloadMode ?? null,
            txPreset: record.txPreset ?? null,
            txRisk: record.txRisk ?? null,
            agents: typeof record.agents === 'number' && Number.isFinite(record.agents) ? record.agents : 8,
            unread: 0,
            offloadPct: Number(record.offloadPct) || 0,
            tokensSavedK: Number(record.tokensSavedK) || 0,
            tokensUsed: Number(record.tokensUsed) || 0,
            totalTurns: Number(record.totalTurns) || 0,
            offloadedTurns: Number(record.offloadedTurns) || 0,
            prStatus: null,
            messages: [...restoredMessages, resumeDivider],
            asks: [],
            workers: restoredWorkers,
            diffs: [],
            isGitRepo: Boolean(record.isGitRepo && !isRemote),
          };
          ensureLeadFields(resumedLead);
          if (!leadPlacementAllowed(resumedLead)) return refuseLeadPlacement(res);
          if (!isRemote) {
            await refreshLeadGitState(resumedLead, { force: true }).catch(() => false);
          }

          store.saveLeadHistorySync(resumedLead);
          state.leads.push(resumedLead);
          chatArchive.remove(record.id);

          if (pinToSide && state.activeLeadId) {
            state.sideLeadIds = [resumedLead.id];
            state.sideChatsExplicit = true;
          } else {
            state.activeLeadId = resumedLead.id;
          }

          addBoardActivity({
            id: `b_${crypto.randomBytes(3).toString('hex')}`,
            at: resumedAt,
            author: resumedLead.id,
            provider: targetProvider,
            tag: 'RESUME',
            text: `Resumed "${leadName}" (${provName} · ${resolvedModel.short} · ${wsDisplay} / ${computerName}).`,
          });
          store.appendEvent({
            type: 'lead_resumed',
            leadId: resumedLead.id,
            name: leadName,
            provider: targetProvider,
            model: resolvedModel.id,
            workspaceId: targetWorkspaceId,
            workspace: targetFolder,
            computerId: targetComputerId,
            computerName,
            restoredNativeSession: Boolean(restoredCliSession),
            messageCount: restoredMessages.length,
          });
          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, {
            ok: true,
            resumed: true,
            restoredNativeSession: Boolean(restoredCliSession),
            lead: publicLead(resumedLead),
            state: snap,
          });
        }
      }

      if (req.method === 'POST' && pathname === '/api/broadcast') {
        const body = await readJsonBody(req);
        const text = stripCursorGlyphs(String(body.text || '')).trim();
        if (isWebsiteSignIn(text) || isWebsitePasswordReset(text) || isFormCompletion(text) || isBareLoginRequest(text) || websiteAccessCommand(text))
          return sendJson(res, 400, { ok: false, message: 'Choose a single lead for sign-in, password recovery, or form completion.' });
        const request = checkMessageRequest(body, pathname, text);
        if (request.response) return sendJson(res, request.status, request.response);
        if (!text) return sendJson(res, 400, { ok: false, error: 'empty_message', message: 'Broadcast message text cannot be empty.' });

        const rawIds = Array.isArray(body.leadIds) && body.leadIds.length > 0
          ? body.leadIds
          : [state.activeLeadId, ...(state.sideLeadIds || []).slice(0, 2)];

        const seen = new Set();
        const targetLeads = [];
        for (const id of rawIds) {
          if (typeof id !== 'string' || seen.has(id)) continue;
          const found = state.leads.find((l) => l.id === id);
          if (found) {
            seen.add(id);
            targetLeads.push(found);
          }
        }
        if (targetLeads.length === 0 && state.leads.length > 0) {
          targetLeads.push(state.leads[0]);
        }
        if (targetLeads.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'no_leads', message: 'Spawn a lead before broadcasting.' });
        }

        if (Object.prototype.hasOwnProperty.call(body, 'effort')) {
          for (const target of targetLeads) {
            if (target.provider === 'custom') continue;
            const targetModel = resolveModel(target.provider, target.model);
            const effCheck = validateEffortForModel(targetModel, body.effort);
            if (!effCheck.ok) {
              return sendJson(res, 400, { ok: false, error: effCheck.error, message: `${target.name}: ${effCheck.message}` });
            }
          }
        }

        if (targetLeads.some(lead => !leadPlacementAllowed(lead))) return refuseLeadPlacement(res);
        const leadIds = targetLeads.map((l) => l.id);
        if (targetLeads.some((lead) => !leadIsAvailable(lead))) {
          return sendJson(res, 409, { error: 'lead_unavailable' });
        }
        const preview = text.length > 72 ? `${text.slice(0, 69)}…` : text;
        const boardEntry = {
          id: `b_${crypto.randomBytes(3).toString('hex')}`,
          at: nowIso(),
          author: 'operator',
          provider: 'teci',
          tag: 'BROADCAST',
          text: `Broadcast to ${leadIds.length} leads (${targetLeads.map((l) => l.name).join(', ')}): ${preview}`,
        };
        const outcomes = submitLeadMessages(targetLeads, text, {
          mode: body.mode, effort: body.effort,
        }, { request, boardEntry });
        if (!outcomes) return queueSaveError(res);
        const queuedItems = outcomes.filter((outcome) => outcome.queued);
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, queuedItems.length ? 202 : 200, {
          ok: true,
          leadIds,
          ...(queuedItems.length ? { queued: true, queuedItems } : {}),
          ...(queuedItems.length === 1 ? { position: queuedItems[0].position } : {}),
          state: snap,
        });
      }

      if (req.method === 'GET' && pathname === '/api/board') {
        const all = Array.isArray(state.board) ? state.board : [];
        const qRaw = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(300, Math.max(1, limitRaw)) : 50;
        const filtered = qRaw
          ? all.filter((entry) => {
              if (!entry || typeof entry !== 'object') return false;
              const hay = [entry.text, entry.author, entry.kind, entry.tag, entry.provider]
                .filter((v) => typeof v === 'string')
                .join(' ')
                .toLowerCase();
              return hay.includes(qRaw);
            })
          : all;
        const entries = filtered.slice(0, limit);
        return sendJson(res, 200, {
          ok: true,
          count: entries.length,
          total: filtered.length,
          entries,
        });
      }

      if (req.method === 'POST' && pathname === '/api/board') {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim().slice(0, 32) : null;
        const entry = {
          id: `b_${crypto.randomBytes(3).toString('hex')}`,
          at: nowIso(),
          author: body.author || 'operator',
          provider: body.provider || 'teci',
          tag: String(body.tag || kind || 'NOTE').toUpperCase().slice(0, 12),
          ...(kind ? { kind } : {}),
          text,
        };
        const request = checkMessageRequest(body, pathname, text, entry);
        if (request.response) return sendJson(res, request.status, request.response);
        if (!text) return sendJson(res, 400, { ok: false, error: 'empty_note', message: 'Board note text cannot be empty.' });
        const board = [entry, ...state.board].slice(0, BOARD_CAPACITY);
        const next = { ...state, board };
        if (request.id) {
          next.messageReceipts = { ...state.messageReceipts, [request.id]: { signature: request.signature, accepted: { entry } } };
        }
        if (!store.saveSync(next)) {
          return sendJson(res, 503, { ok: false, error: 'board_note_not_saved',
            message: 'Could not save the board note. Check the state folder and try again.' });
        }
        state.board = board;
        if (request.id) state.messageReceipts = next.messageReceipts;
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 201, { ok: true, entry, state: snap });
      }

      if (req.method === 'POST' && pathname === '/api/tx') {
        const body = await readJsonBody(req);
        const layer = state.activationLayer;
        if (['saver', 'auto', 'frontier'].includes(body.preset)) {
          if (body.preset !== layer.preset) {
            layer.autoEscalateBias = 0;
            layer.lastEscalatedAt = null;
          }
          layer.preset = body.preset;
        }
        if (['standard', 'high-stakes'].includes(body.riskContext)) layer.riskContext = body.riskContext;
        if (typeof body.manualOverrideEnabled === 'boolean') layer.manualOverrideEnabled = body.manualOverrideEnabled;
        if (body.clearOverrides === true) {
          for (const u of layer.units || []) u.manual_t = null;
          layer.autoEscalateBias = 0;
          layer.lastEscalatedAt = null;
        }
        recomputeTxLayer();
        saveState();
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 200, { ok: true, activationLayer: layer, state: snap });
      }

      if (req.method === 'GET' && pathname === '/api/doctor') {
        return sendJson(res, 200, { ok: true, doctor: doctorEngine.getSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/doctor/diagnose') {
        const result = await doctorEngine.diagnose();
        return sendJson(res, result.ok ? 200 : 409, { ...result, state: fullSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/doctor/wake') {
        const body = await readJsonBody(req);
        const result = await doctorEngine.wake({
          reason: body.reason || 'Operator requested immediate Doctor check',
          targetLeadId: body.targetLeadId || null,
          escalate: Boolean(body.escalate),
          role: typeof body.role === 'string' ? body.role : 'lead-doctor',
        });
        return sendJson(res, result.ok ? 200 : 409, { ...result, state: fullSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/doctor/policy') {
        const body = await readJsonBody(req);
        const snap = doctorEngine.updatePolicy(body || {});
        return sendJson(res, 200, { ok: true, doctor: snap, state: fullSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/doctor/clear-cooldowns') {
        const body = await readJsonBody(req);
        const snap = doctorEngine.clearCooldowns(typeof body.provider === 'string' ? body.provider : null);
        return sendJson(res, 200, { ok: true, doctor: snap, state: fullSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/doctor/verify-workers') {
        const body = await readJsonBody(req).catch(() => ({}));
        const report = await workerRestartVerifier.verifyAfterRestart({
          trigger: typeof body?.trigger === 'string' && body.trigger.trim() ? body.trigger.trim().slice(0, 64) : 'doctor-api',
          includeFleet: body?.includeFleet !== false && Boolean(fleetHubBridge.enabled),
        });
        return sendJson(res, 200, { ok: report.status === 'verified', report, doctor: doctorEngine.getSnapshot(), state: fullSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/doctor/restart-fleet') {
        const body = await readJsonBody(req).catch(() => ({}));
        const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 120) : 'doctor-api-restart-fleet';
        const fleetRecovery = await fleetHubBridge.restartHubAndVerify({ reason, resumeInterrupted: body?.resumeInterrupted !== false });
        const workerRecovery = await workerRestartVerifier.verifyAfterRestart({
          trigger: 'doctor-fleet-restart',
          includeFleet: false,
        });
        const ok = Boolean(fleetRecovery?.ok) && workerRecovery.status === 'verified';
        return sendJson(res, ok ? 200 : 503, { ok, fleetRecovery, workerRecovery, doctor: doctorEngine.getSnapshot(), state: fullSnapshot() });
      }

      const actMatch = pathname.match(/^\/api\/activations\/([a-zA-Z0-9_-]+)$/);
      if (actMatch && req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const unit = (state.activationLayer?.units || []).find((u) => u.id === actMatch[1]);
        if (!unit) return sendJson(res, 404, { ok: false, error: 'unit_not_found', message: `Activation unit "${actMatch[1]}" was not found.` });
        if (typeof body.t_wake === 'number') {
          state.activationLayer.manualOverrideEnabled = true;
          unit.manual_t = Number(Math.max(0.05, Math.min(0.96, body.t_wake)).toFixed(2));
        } else if (body.t_wake === null) {
          unit.manual_t = null;
        }
        if (typeof body.a_u === 'number') {
          unit.a_u = Number(Math.max(0.0, Math.min(1.0, body.a_u)).toFixed(2));
        }
        recomputeTxLayer();
        saveState();
        const snap = fullSnapshot();
        broadcast('state', snap);
        return sendJson(res, 200, { ok: true, unit, state: snap });
      }

      if (req.method === 'GET' && pathname === '/vault') {
        res.writeHead(302, { location: '/#vault', 'cache-control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        if (rel.includes('..')) return sendJson(res, 403, { ok: false, error: 'forbidden', message: 'Access to that path is not allowed.' });
        const filePath = path.join(WEB_DIR, rel);
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const headers = {
            'content-type': MIME[ext] || 'application/octet-stream',
            'cache-control': ext === '.woff2' ? 'public, max-age=86400' : 'private, no-cache',
          };
          if (stat.size > maxCachedAssetBytes) {
            headers['cache-control'] = 'no-store';
            res.writeHead(200, headers);
            if (req.method === 'HEAD') return res.end();
            fs.createReadStream(filePath).pipe(res);
            return;
          }
          const asset = await readStaticAsset(filePath, stat, ext);
          const compressed = asset.compressed && acceptsGzip(req.headers['accept-encoding']);
          const payload = compressed ? asset.compressed : asset.raw;
          headers.etag = `"${asset.hash}${compressed ? '-gzip' : ''}"`;
          if (asset.compressed) headers.vary = 'Accept-Encoding';
          if (compressed) headers['content-encoding'] = 'gzip';
          const validators = String(req.headers['if-none-match'] || '').split(',');
          if (validators.some(value => {
            const tag = value.trim().replace(/^W\//, '');
            return tag === '*' || tag === headers.etag;
          })) {
            res.writeHead(304, headers);
            return res.end();
          }
          headers['content-length'] = payload.length;
          res.writeHead(200, headers);
          return res.end(req.method === 'HEAD' ? undefined : payload);
        }
      }

      sendJson(res, 404, { ok: false, error: 'not_found', message: `Endpoint ${req.method} ${pathname} was not found.`, path: pathname });
    } catch (err) {
      const rawMsg = typeof err?.message === 'string' ? err.message : '';
      if (rawMsg === 'Invalid JSON') {
        return sendJson(res, 400, { ok: false, error: 'invalid_json', message: 'Request body must be valid JSON.' });
      }
      if (rawMsg === 'Payload too large') {
        return sendJson(res, 413, { ok: false, error: 'payload_too_large', message: 'Request payload exceeds the 2 MiB limit.' });
      }
      const firstLine = scrubSecrets(rawMsg.split(/\r?\n/)[0] || '').trim().slice(0, 200);
      sendJson(res, 500, { ok: false, error: 'internal_error', message: firstLine || 'Unexpected internal server error.' });
    }
  });
  server.keepAliveTimeout = 15_000;
  server.headersTimeout = 20_000;

  const teciWorkflowHooks = createTesiTeciHooks({
    apiClient,
    fleetBudget,
    recordRealOffloadOutcome,
    getState: () => state,
    getTeciPolicy: () => currentTeciNodesPolicy(state),
    getActiveTeciNodes: activeTeciNodeCount,
  });
  // Optional auto-registration with tesi-orchestrator.mjs when present (zero hard coupling).
  import('./lib/tesi-orchestrator.mjs')
    .then((mod) => {
      if (typeof mod?.registerTesiTeciHooks === 'function') {
        mod.registerTesiTeciHooks(teciWorkflowHooks);
      }
    })
    .catch(() => {});

  let bindPromise, closingPromise;
  const instance = {
    server,
    host,
    port,
    stateFile,
    teloginsStore,
    computersStore,
    apiClient,
    store,
    operatorAuth: operatorGate,
    microVmRuntime,
    fleetHubBridge,
    workerRestartVerifier,
    recordRealOffloadOutcome,
    ensureRealMetrics,
    teciWorkflowHooks,
    getActiveChildPids,
    close() {
      closing = true;
      gitProbeController.abort();
      closingPromise ??= finishClose();
      return closingPromise.finally(() => owner.release());
    },
    listen() {
      if (closing) return Promise.reject(Object.assign(new Error('This TEHarness hub is closed'), { code: 'HUB_CLOSED' }));
      if (bindPromise) return Promise.reject(Object.assign(new Error('This TEHarness hub has already started'), { code: 'ERR_SERVER_ALREADY_LISTEN' }));
      bindPromise = new Promise((resolve, reject) => {
        if (!allowNetworkBind && !isLoopbackBindHost(host)) {
          reject(networkBindRefused(host));
          return;
        }
        server.once('error', reject);
        server.listen(port, host, async () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          const boundAddress = typeof addr === 'object' && addr ? addr.address : '';
          if (!isLoopbackBindHost(boundAddress)) {
            if (!allowNetworkBind) {
              reject(networkBindRefused(boundAddress || host));
              return;
            }
            console.warn(`[teharness] WARNING: listening on ${boundAddress}, which other computers can reach. `
              + (operatorGate.mode === 'required'
                ? 'Requests need the operator token, but it travels unencrypted over plain HTTP.'
                : 'Sign-in is still in its transition period: anyone who can reach this address can run commands on this computer.'));
          }
          operatorGate.setPort(actualPort);
          const delegationHost = ['::', '::1'].includes(boundAddress) ? '[::1]'
            : (['0.0.0.0', '127.0.0.1'].includes(boundAddress) ? '127.0.0.1' : null);
          workerHubUrl = delegationHost ? normalizeWorkerHubUrl(`http://${delegationHost}:${actualPort}`) : null;
          try {
            await startupDiscovery;
            startupRecovery = recoverOnListen();
            await startupRecovery;
            connectHub.sync().catch(() => {});
            passkeySharingManager.start();
            // Leads attach to a running Fleet hub; start it now rather than on the first /api/fleet call.
            if (fleetHubBridge.enabled) {
              fleetHubBridge.sweepDeadRequestFacts();
              startFleetHubInBackground('startup');
            }
            autoStartEnrolledMicroVms();
            resolve({ host, port: actualPort, url: formatHubUrl(host, actualPort) });
          } catch (err) {
            reject(err);
          }
        });
      });
      return bindPromise.catch(async err => {
        await instance.close();
        throw err;
      });
    },
  };
  function reconcileForShutdown() {
    if (shutdownReconciled || !ownsRuntime) return;
    shutdownReconciled = true;
    beforeShutdownSnapshot = JSON.stringify(state);
    for (const run of activeRuns.values()) run.captureUsage?.();
    reconcileWorkspaceRestart(state.execMode);
    if (JSON.stringify(state) !== beforeShutdownSnapshot) {
      if (!store.saveSync(state)) saveState();
    }
  }

  function awaitBounded(promise, timeoutMs) {
    if (!promise || typeof promise.then !== 'function') return Promise.resolve();
    let timer = null;
    return Promise.race([
      Promise.resolve(promise).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function finishClose() {
    const shutdownStepTimeoutMs = Math.max(50, Number(options.shutdownStepTimeoutMs) || 2500);
    const shutdownHttpGraceMs = Math.max(50, Number(options.shutdownHttpGraceMs) || 1500);
    if (bindPromise) await awaitBounded(bindPromise, shutdownStepTimeoutMs);
    clearTimeout(progressTimer);
    clearAllLoopTimers();
    clearAllSchedulerTimers();
    clearInterval(schedulerSweepTimer);
    clearInterval(probeInterval);
    clearInterval(subscriptionTimer);
    clearInterval(browserObserver);
    clearInterval(passkeyObserver);
    clearInterval(resourceTimer);
    clearInterval(remoteProbeTimer);
    healthLifetime.abort();
    workerRestartVerifier.stop();
    operatorGate.close();
    doctorEngine.stop();
    await awaitBounded(Promise.all([
      passkeySharingManager.stop().catch(() => {}),
      connectHub.stop().catch(() => {}),
    ]), shutdownStepTimeoutMs);
    reconcileForShutdown();
    await awaitBounded(subscriptionSweep, shutdownStepTimeoutMs);
    const beforeShutdown = beforeShutdownSnapshot ?? (ownsRuntime ? JSON.stringify(state) : null);
    if (ownsRuntime) {
      for (const entry of activeConnectWorkers.values()) {
        entry.cancelled = true;
        if (entry.pollTimer) clearTimeout(entry.pollTimer);
        entry.releaseCli?.();
        const w = entry.worker;
        if (entry.contractId && w?.status === 'running') {
          w.connectDetachedAt = nowIso();
          w.logs?.push(`[connect] Hub shutting down; ${entry.contractId} keeps running on ${w.computerName || w.computerId} and is followed again after restart.`);
        }
      }
      activeConnectWorkers.clear();
      await awaitBounded(Promise.all([
        ...state.leads.map((lead) => interruptLead(lead, RESTART_NOTE, { silent: true, restart: true }).catch(() => {})),
        workerRunner.stopAll('Server shutting down').catch(() => {}),
        fleetHubBridge.stop().catch(() => {}),
        microVmRuntime.stopAllWorkspaceVms().catch(() => {}),
      ]), shutdownStepTimeoutMs);
      const childGraceMs = Math.min(1000, shutdownStepTimeoutMs);
      const remainingChildPids = new Set(getActiveChildPids());
      for (const pid of remainingChildPids) killTree(pid, { graceMs: childGraceMs });
      const waitRemainingPids = remainingChildPids.size > 0
        ? new Promise((resolve) => {
            const deadline = Date.now() + childGraceMs + 250;
            const pidAlive = (pid) => {
              try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
            };
            let escalated = false;
            const tick = () => {
              for (const pid of [...remainingChildPids]) {
                if (!pidAlive(pid)) remainingChildPids.delete(pid);
              }
              if (remainingChildPids.size === 0 || Date.now() >= deadline) return resolve();
              if (!escalated && Date.now() >= deadline - 250) {
                escalated = true;
                for (const pid of remainingChildPids) {
                  if (process.platform !== 'win32') {
                    try { process.kill(-pid, 'SIGKILL'); } catch {}
                    try { process.kill(pid, 'SIGKILL'); } catch {}
                  }
                }
              }
              const t = setTimeout(tick, 25);
              t.unref?.();
            };
            tick();
          })
        : Promise.resolve();
      await awaitBounded(Promise.all([
        cliProcesses.stopAll({ graceMs: Math.min(800, shutdownStepTimeoutMs), killFn: killTree }).catch(() => {}),
        waitRemainingPids,
        cachedDirectConnectWorkTransport?.waitForDetachedMuxesStopped?.({ timeoutMs: Math.min(1500, shutdownStepTimeoutMs) }).catch(() => {}),
        Promise.all([...pendingLeadCloses].map((p) => Promise.resolve(p).catch(() => {}))),
        Promise.all([...activeDrivers].map((driver) => driver.close().catch(() => {}))),
      ]), shutdownStepTimeoutMs);
      activeDrivers.clear();
    }
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
    const serverClosed = new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    try { server.closeIdleConnections?.(); } catch {}
    const forceHttpTimer = setTimeout(() => {
      try { server.closeAllConnections?.(); } catch {}
    }, shutdownHttpGraceMs);
    forceHttpTimer.unref?.();
    await awaitBounded(serverClosed, shutdownHttpGraceMs + 500).finally(() => clearTimeout(forceHttpTimer));
    await awaitBounded(Promise.all([
      Promise.resolve(backgroundGitRefresh).catch(() => {}),
      Promise.resolve(startupDriverProbe).catch(() => {}),
      Promise.all([...pendingGitCloses].map((p) => Promise.resolve(p).catch(() => {}))),
    ]), shutdownStepTimeoutMs);
    // An idle close preserves the previous-good backup. A never-bound local
    // instance still seeds the store, while a failed bind cannot write it.
    if (!bindPromise || (ownsRuntime && (state.restartEvents?.length || JSON.stringify(state) !== beforeShutdown))) {
      try {
        if (ownsRuntime) await publishRestartEvents();
        await saveBeforeDispatch();
      } catch (error) {
        // A platform without a pinned directory descriptor refuses writes after
        // a move. Runtime teardown is still complete and releases its claim.
        try {
          accessPath(stateFile);
        } catch (pathError) {
          if (pathError.code !== 'STATE_DIRECTORY_MOVED') throw pathError;
          await store.flush();
          return;
        }
        throw error;
      }
    } else if (ownsRuntime) {
      await store.flush();
    }
    await store.flush();
  }
  return instance;
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const args = process.argv.slice(2);
  const argVal = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const host = argVal('--host', process.env.TEHARNESS_HOST || '127.0.0.1');
  const port = Number(argVal('--port', process.env.TEHARNESS_PORT || 45280));
  const localLlmUrl = argVal('--llm-url', process.env.TECI_LOCAL_URL || DEFAULT_LOCAL_LLM_URL);
  const apiUrl = argVal('--api-url', process.env.TECI_API_URL || DEFAULT_TECI_API_URL);
  const execMode = args.includes('--live') ? 'live-cli' : undefined;
  const teciApiEnabled = args.includes('--teci-api') || process.env.TECI_API_ENABLED === '1';

  const instance = createHarnessServer({ host, port, localLlmUrl, apiUrl, execMode, teciApiEnabled, operatorAuth: 'policy' });
  instance.listen().then(({ url }) => {
    console.log(`[teharness-server] listening on ${url} (state=${instance.stateFile})`);
  }).catch((err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[teharness-server] Port ${port} on ${host} is already in use.`);
      console.error(`  • Connect TUI to running server:  teharness tui --url ${formatHubUrl(host, port)}`);
      console.error(`  • Or start on another port:       teharness serve --port ${port + 1}`);
      console.error(`  • Or auto-pick any free port:     teharness serve --port 0`);
    } else {
      console.error(`[teharness-server] failed to bind ${host}:${port}: ${err.message}`);
    }
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      console.error('[teharness-server] Graceful shutdown timed out; forcing exit.');
      process.exit(1);
    }, 12_000);
    instance.close().then(() => {
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    }, (err) => {
      clearTimeout(forceExitTimer);
      console.error(`[teharness-server] Could not save shutdown state: ${scrubSecrets(err?.message || String(err))}`);
      process.exit(1);
    });
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    console.error(`[teharness-server] Unhandled promise rejection: ${scrubSecrets(detail)}`);
  });
  process.on('uncaughtException', (err) => {
    const detail = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error(`[teharness-server] Fatal uncaught exception: ${scrubSecrets(detail)}`);
    if (shuttingDown) {
      process.exit(1);
      return;
    }
    shuttingDown = true;
    const fatalTimer = setTimeout(() => process.exit(1), 5_000);
    Promise.resolve(instance.close()).catch(() => {}).finally(() => {
      clearTimeout(fatalTimer);
      process.exit(1);
    });
  });
}
