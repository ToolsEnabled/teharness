import { launchCapacity, formatLaunchCpuLimit, formatLaunchLoad, formatLaunchPercent, launchLimitEffect, launchClisEffect, launchFallbackEffect, preferredLaunchComputerId, defaultLeadComputerId, managedComputerChoices } from './launch-capacity.js';
import { mountVaultRequests, vaultRequestSlot } from './vault-chat.js';
import {openWorkspacePicker} from './workspace-dialog.js';
import { createSnapshotOrder, openStateStream, selectionIsSuperseded } from './state-stream.js';
import { requestChangeConfirmation } from './change-confirmation.js';
import { emptyReplyNote, isDoneNote } from './turn-note.js';
import { completionTimestamp, fmtDuration, toolNamesLine, toolSummary, turnFooterParts, turnTimeline } from './turn-timeline.js';
import { installAwayPanel } from './away.js';
import { needsApprovalEndpoint } from './needs.js';
import { installNeedsView } from './needs-view.js';
import { messageSubscriptionWait, subscriptionWake, workerSubscriptionWait } from './subscription-wait.js';
import { spawnAccountChoices, workspaceSwitchComputer, workspaceConnectorScopesLocked, workspaceForLead, workspaceFolders, workspacePeople, tesiWorkspaceUrl, workspaceMembers, computerInventory, allConnectedComputers, formatComputerResourcesSummary, workerComputers, workerDispatchComputers, workspaceFolderForComputer, workspaceGroups, workspaceOtherComputers } from './workspaces.js';
/* TEHarness GUI — Collective Theme Multi-Lead Client */
import { bindVault } from './vault.js';
import { bindFleetPanel } from './fleet-panel.js';
import { mountCollectiveField, MIND_HUES } from './collective-field.js';

let state = null;
let tesiWorkspaces = [];
let fileWorkspaceIds = [];
let filesLinked = false;
let closeFiles;
let filesCatalogIdentity;

let catalogRequest = 0;
let tesiSignInUrl = '';
let tesiHomeUrl = '';
async function refreshTesiWorkspaces() {
  const request = ++catalogRequest;
  const files = fetch('/api/workspace-files', {credentials:'same-origin', cache:'no-store'})
    .then(response => response.ok ? response.json() : null).catch(() => null);
  let workspaces = [], signInUrl = '', homeUrl = '';
  try {
    const response = await fetch('/api/tesi-workspaces', {credentials: 'same-origin', cache: 'no-store'});
    const catalog = await response.json();
    if (response.ok) {
      workspaces = (catalog.workspaces || []).filter(ws => ws.managedBy === 'tesi');
      homeUrl = tesiWorkspaceUrl({managedBy: 'tesi', workspaceUrl: catalog.homeUrl}) ||
        (tesiWorkspaceUrl(workspaces[0]) && new URL('/workspaces', tesiWorkspaceUrl(workspaces[0])).href);
    }
    if (response.status === 401) signInUrl = tesiWorkspaceUrl({managedBy: 'tesi', workspaceUrl: catalog.signInUrl});
  } catch { /* The local workspace list also works offline. */ }
  const catalog = await files;
  if (request !== catalogRequest) return;
  const ids = catalog?.ok && Array.isArray(catalog.workspaces) ? catalog.workspaces.map(ws => ws.id) : [];
  if (!workspaces.length && catalog?.ok && catalog.linked !== false) {
    workspaces = (catalog.workspaces || []).map(({workspaceUrl, ...ws}) => ({...ws, managedBy: 'tesi'}));
    if (workspaces.length) signInUrl = '';
  }
  const identity = JSON.stringify([catalog?.csrfToken, catalog?.workspaces]);
  if (closeFiles && identity !== filesCatalogIdentity) hideDialog('native-workspaces');
  filesCatalogIdentity = identity;
  fileWorkspaceIds = ids;
  filesLinked = Boolean(catalog?.ok && catalog.linked !== false);

  const visibleId = $('#workspace-form')?.dataset.tesiId;
  if (visibleId && !workspaces.some(ws => ws.id === visibleId &&
      JSON.stringify(ws) === JSON.stringify(tesiWorkspaces.find(previous => previous.id === visibleId)))) hideDialog('workspace-backdrop');
  tesiWorkspaces = workspaces;
  tesiSignInUrl = signInUrl;
  tesiHomeUrl = homeUrl || signInUrl;
  if (state) renderLeftRail();
}
const acceptSnapshot = createSnapshotOrder();
let latestHubSnapshot = null;
let pendingSelection = null;
let pendingSideSelection = null;
let selectionWrites = Promise.resolve();
let awaitingSelectionReceipt = null;
const selectionClient = newRequestId();
let selectionIndex = 0;
let restoreSelections = [];
let recoverMainSelection = null;
let recoverSideSelection = null;
let knownUiBuildId = null;
let activeView = 'chat';
let sideSubTab = 'chats';
const compactViewport = window.matchMedia('(max-width: 860px)');
let desktopSideOpen = true;
let sideOpen = !compactViewport.matches;
let selectedDiffIdx = 0;
let diffViewMode = 'unified';
let diffFileFilter = '';
let doctorJournalFilter = 'all';
let broadcastMode = false;
let resumedBroadcastDraftKey = null;
let selectedWorkerKey = null;
let advOverridesOpen = false;
let selectedSpawnProvider = 'antigravity';
let selectedSpawnCustomId = null;
let customProviderTab = 'api';
let paletteIdx = 0;
let resumeChats = [];
let resumeIdx = 0;
let resumeLoading = false;
let resumeError = null;
let toastTimer = null;
let vaultPanel;
let fleetPanel;
let teloginsData = null;
let slashOpen = false;
let slashIdx = 0;
let slashMatches = [];
let nativeCommandsByProvider = {};
let connectedDevicesCache = [];
let connectedResourcesById = {};
let connectedDevicesError = null;
let connectedDevicesFetchedAt = 0;
let connectedDevicesInflight = null;
function replaceConnectedDevices(list) {
  if (!Array.isArray(list)) return;
  const prev = new Map((connectedDevicesCache || []).filter((d) => d?.id).map((d) => [d.id, d]));
  connectedDevicesCache = list.filter((d) => d?.id).map((d) => {
    const old = prev.get(d.id);
    return old ? { ...old, ...d } : { ...d };
  });
}
function mergeConnectedDevices(list) {
  if (!Array.isArray(list)) return;
  const byId = new Map((connectedDevicesCache || []).filter((d) => d?.id).map((d) => [d.id, d]));
  for (const d of list) {
    if (!d?.id) continue;
    byId.set(d.id, { ...(byId.get(d.id) || {}), ...d });
  }
  connectedDevicesCache = [...byId.values()];
}
function computerDisplayNameFor(computerId, fallbackName = null) {
  if (!computerId || computerId === 'local') return 'This computer';
  const configured = state?.computers?.find((c) => c.id === computerId);
  if (configured?.name && configured.name !== computerId) return configured.name;
  const fc = (state?.fleet?.computers || []).find((c) => c?.connectedPairId === computerId || c?.computerId === computerId);
  if (fc?.label) return fc.label;
  const cd = (connectedDevicesCache || []).find((d) => d?.id === computerId);
  if (cd?.name) return cd.name;
  if (fallbackName && fallbackName !== computerId) return fallbackName;
  return configured?.name || computerId;
}
const NATIVE_CLI_PROVIDER_BADGES = { antigravity: 'AGY', gemini: 'GEM', claude: 'CLD', codex: 'CDX', grok: 'GRK' };
const NATIVE_CLI_PROVIDER_LABELS = { antigravity: 'Antigravity', gemini: 'Gemini CLI', claude: 'Claude Code', codex: 'Codex', grok: 'Grok' };
let codeBlockSeq = 0;
let codeBlockScope = 'chat';
let collectiveField = null;
let collectiveFieldMounted = false;
const lastMsgCountsByLead = new Map();
const olderMessagesByLead = new Map();
const olderMessagesInflight = new Set();
const codeBlockMap = new Map();
const mdRenderCache = new Map();
const chatBucketCache = new Map();
const sideWindowCache = new Map();
const expandedStepMsgs = new Set();
const expandedThinkMsgs = new Set();
const expandedToolMsgs = new Set();
const expandedToolItems = new Set();
let collectiveBlurFreezeTimer = null;
const clearingUnreadIds = new Set();
const dirtyViews = new Set(['chat', 'workers', 'diffs', 'offload', 'doctor']);
let lastAppliedStateFp = '';
let userSentTurn = false;
let sideExplicitlyCleared = false;
let settingsExecModeDraft = 'preview';
let settingsEdits = null;
let shownDialog = null;
let dialogOpener = null;
let resolveDialogRailOpener = null;
let teloginsFilter = 'all';
// Subscription usage window shown in /accounts: weekly by default, 5-hour on request.
let teloginsUsageWindow = (() => { try { return localStorage.getItem('teharness-usage-window') === '5h' ? '5h' : '7d'; } catch { return '7d'; } })();
let teloginsSearch = '';
let draggedAccountId = null;
let queuedTheme = null;
let savingTheme = false;
let collectivePauseTimer = null;
let collectiveUserPaused = false;
let pendingSseState = null;
let sseRafScheduled = false;
let lastModelOptsKey = '';
let knownModelOptionVals = new Set();
let lastPinOptsHtml = '';
let lastHighlightedMainId = '';
let lastHighlightedSideKey = '';
const leadItemElById = new Map();
let leadListPress = null;
let cachedTabBtns = null;
let cachedViewPanes = null;
let cachedMiniSegBtns = null;
const EFFORT_LEVELS = [
  ['auto', 'Auto'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'XHigh'],
  ['max', 'Max'],
  ['ultra', 'Ultra'],
  ['unlimited', 'Unlimited'],
];
// Fleet modes (all Fleet modes tune f(x)): Off, Native, Standard (auto), Efficient-Fast (fast), Max-Ship (ultrafast).
const PARALLELISM_LEVELS = [
  ['off', 'Off'],
  ['native', 'Native'],
  ['normal', 'Standard'],
  ['extra', 'Efficient-Fast'],
  ['max', 'Max-Ship'],
  ['twin', 'Twin'],
];
const PARALLELISM_IDS = PARALLELISM_LEVELS.map(([id]) => id);
const PARALLELISM_ALIASES = {
  off: 'off',
  native: 'native',
  normal: 'normal',
  standard: 'normal',
  std: 'normal',
  auto: 'normal',
  economy: 'normal',
  eco: 'normal',
  extra: 'extra',
  'efficient-fast': 'extra',
  efficient: 'extra',
  'eff-fast': 'extra',
  fast: 'extra',
  max: 'max',
  'max-ship': 'max',
  maxship: 'max',
  ship: 'max',
  frenzy: 'max',
  unlimited: 'max',
  unlim: 'max',
  ultrafast: 'max',
  twin: 'twin',
  twins: 'twin',
};
const DEFAULT_PARALLELISM_CAPS = { off: 0, native: 1, normal: null, extra: null, max: null, twin: null };
const SPEED_TIER_LABELS = {
  standard: 'Standard',
  fast: 'Fast',
  ultrafast: 'Ultrafast',
};
const SPEED_LEVELS = [
  ['normal', 'Normal'],
  ['fast', 'Fast'],
  ['ultrafast', 'Ultrafast'],
];
const renderCache = {
  leads: '',
  metrics: '',
  topbar: '',
  subs: '',
  ask: '',
  chat: '',
  chatQueue: '',
  chatQueueEdit: '',
  chatGoalLoop: '',
  workers: '',
  diffs: '',
  offload: '',
  doctor: '',
  side: '',
  board: '',
  collective: '',
};

let deferredChatRender = false;
let deferredSideRender = false;

function clearCodeBlocksForScope(scope) {
  if (codeBlockMap.size < 600) return;
  const activeIds = new Set();
  document.querySelectorAll('[data-copy-code]').forEach((el) => {
    if (el.dataset.copyCode) activeIds.add(el.dataset.copyCode);
  });
  const prefix = `${scope}-`;
  for (const key of codeBlockMap.keys()) {
    if (key.startsWith(prefix) && !activeIds.has(key)) codeBlockMap.delete(key);
  }
}

function hasActiveSelectionInside(container) {
  if (!container) return false;
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed) return false;
  return Boolean(
    (sel.anchorNode && container.contains(sel.anchorNode))
    || (sel.focusNode && container.contains(sel.focusNode))
  ) && Boolean(sel.toString().trim());
}

function flushDeferredSelectionRenders() {
  if (deferredChatRender && !hasActiveSelectionInside($('#chat-stream'))) {
    deferredChatRender = false;
    renderChatView(false);
  }
  if (deferredSideRender && !hasActiveSelectionInside($('#side-chats-stack'))) {
    deferredSideRender = false;
    renderSideDock(false);
  }
}

function findMessageById(msgId) {
  if (!msgId) return null;
  for (const lead of (state?.leads || [])) {
    const hit = (lead.messages || []).find((x) => x && x.id === msgId);
    if (hit) return hit;
  }
  for (const entry of olderMessagesByLead.values()) {
    const hit = (entry?.messages || []).find((x) => x && x.id === msgId);
    if (hit) return hit;
  }
  return null;
}

function flashCopyButton(btn, label = 'Copied ✓') {
  if (!btn) return;
  if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent || 'Copy';
  btn.textContent = label;
  btn.classList.add('is-copied');
  clearTimeout(btn._copyResetTimer);
  btn._copyResetTimer = setTimeout(() => {
    btn.textContent = btn.dataset.origLabel || 'Copy';
    btn.classList.remove('is-copied');
  }, 1400);
}

function isLiveOrHonestBackend(st = state) {
  return Boolean(st && (
    st.execMode === 'preview' || st.execMode === 'live-cli'
    || st.phoneHomeByDefault === false || st.apiClient?.phoneHomeByDefault === false
  ));
}

function hostedWorkerEnabled(st = state) {
  if (st?.teciApiKeyMissing === true || st?.apiStatus === 'key-required' || st?.apiStatus === 'invalid-key') return false;
  const optedIn = st?.teciApiEnabled ?? st?.telogins?.teciApi?.enabled ?? st?.apiClient?.teciApiEnabled;
  return st?.execMode === 'live-cli' && Boolean(optedIn)
    && !['frontier-only', 'local-only', 'teci-local'].includes(st.offloadPolicy?.mode);
}

function fmtTok(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(v));
}

function getSavedTokensRaw(metrics = {}) {
  const m = metrics || {};
  const fromK = Number(m.frontierTokensSavedK || 0) * 1000;
  const fromM = Number(m.frontierTokensSavedM || 0) * 1_000_000;
  const fromTeci = Number(m.teciTokensIn || 0) + Number(m.teciTokensOut || 0);
  const best = Math.max(
    Number.isFinite(fromK) ? fromK : 0,
    Number.isFinite(fromM) ? fromM : 0,
    Number.isFinite(fromTeci) ? fromTeci : 0,
  );
  return best > 0 ? Math.round(best) : 0;
}

function formatSavedTokens(metrics = {}) {
  const tok = getSavedTokensRaw(metrics);
  if (tok <= 0) return '0 tok';
  if (tok < 1_000) return `${tok} tok`;
  if (tok < 1_000_000) return `${(tok / 1_000).toFixed(tok >= 100_000 ? 0 : 1)}K tok`;
  return `${(tok / 1_000_000).toFixed(2)}M tok`;
}

function formatSavedUsd(usd) {
  const v = Number(usd || 0);
  if (!Number.isFinite(v) || v <= 0) return '$0.00';
  if (v < 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(2)}`;
}

function formatQuotaMultiplier(metrics = {}) {
  const q = Number(metrics?.quotaMultiplierX ?? 1);
  return `${(Number.isFinite(q) && q >= 1 ? q : 1).toFixed(2)}×`;
}

const STORAGE_KEYS = {
  theme: 'teharness-theme',
  sideWidth: 'teharness-side-w',
  sideOpen: 'teharness_side_open',
  sideCollapsed: 'teharness-side-collapsed',
  collapsedWorkspaces: 'teharness-ws-collapsed',
  diffMode: 'teharness-diff-mode',
  usageWindow: 'teharness-usage-window',
};

let leadSearchQuery = '';

const DEFAULT_PROVIDER_MODELS = {
  claude: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: ['fast'] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', short: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: [] },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', short: 'Haiku 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', speeds: [] },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', short: 'Fable 5.2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: ['fast'] },
  ],
  codex: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', short: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', short: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast'] },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', short: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast'] },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', short: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast'] },
  ],
  antigravity: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', short: 'Gem 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', short: 'Gem 4 Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', speeds: [] },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', short: 'Gem 4 Hydro', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'gemini-pro-orchestrator-neon', label: 'Gemini Orchestrator Neon', short: 'Gem Orch Neon', efforts: [], defaultEffort: null, speeds: [] },
    { id: 'gemini-pro-orchestrator', label: 'Gemini Orchestrator Carbon', short: 'Gem Orch Carbon', efforts: [], defaultEffort: null, speeds: [] },
    { id: 'gemini-pro-orchestrator-argon', label: 'Gemini Orchestrator Argon', short: 'Gem Orch Argon', efforts: [], defaultEffort: null, speeds: [] },
  ],
  grok: [
    { id: 'grok-4.7', label: 'Grok 4.7', short: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast', short: 'Grok Fast', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'grok-4.6', label: 'Grok 4.6', short: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
  ],
  teci: [
    { id: 'teci-preview', label: 'TECI 1', short: 'TECI 1', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', speeds: [] },
  ],
};

const MODEL_ALIASES = {
  'gemini-4-neon': 'gemini-4-neon',
  'gemini-4-neon-xhigh': 'gemini-4-neon',
  'gemini-4-pro': 'gemini-4-carbon',
  'gemini-3.8-pro': 'gemini-4-carbon',
  'gemini-3-1-pro': 'gemini-4-carbon',
  'gemini-3.1-pro': 'gemini-4-carbon',
  'gemini-3.8-flash': 'gemini-4-hydrogen',
  'gemini-3-flash': 'gemini-4-hydrogen',
  'gemini-3.0-flash': 'gemini-4-hydrogen',
  'gemini-4-flash': 'gemini-4-hydrogen',
  'gemini-pro-orchestrator-carbon': 'gemini-pro-orchestrator',
  'grok-4.7-code': 'grok-4.7',
  'grok-4.7-fast': 'grok-4.7-build-fast',
  'gpt-5.3-codex': 'gpt-6.2-sol',
  'gpt-5.3-codex-spark': 'gpt-6.2-astra',
  'gpt-5.2-codex': 'gpt-6.1-sol',
  'claude-opus-4-6': 'claude-opus-5-5',
  'claude-sonnet-4-6': 'claude-sonnet-5-5',
  'claude-haiku-4-5': 'claude-haiku-5-5',
  'teci-2b-moe-v2.6': 'teci-preview',
};

function parseAgyEffortSuffixWeb(modelId) {
  const m = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/i.exec(String(modelId || '').trim());
  return m ? { base: m[1], effort: m[2].toLowerCase() } : null;
}

function stripAgyEffortSuffixWeb(modelId) {
  return parseAgyEffortSuffixWeb(modelId)?.base || null;
}

const CUSTOM_API_PRESETS = {
  openai: { label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.2' },
  anthropic: { label: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' },
  openrouter: { label: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-r1' },
  groq: { label: 'Groq', protocol: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  deepseek: { label: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
  fireworks: { label: 'Fireworks', protocol: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', model: 'accounts/fireworks/models/deepseek-v3' },
  ollama: { label: 'Ollama Local', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:32b' },
  custom: { label: 'Custom API', protocol: 'openai', baseUrl: '', model: '' },
};

const BUILTIN_PROVIDER_ORDER = ['claude', 'codex', 'antigravity', 'grok', 'teci'];

function getOrderedProviderIds() {
  const out = [];
  const stateKeys = Object.keys(state?.providers || {});
  const isAvailable = (pid) => !stateKeys.length || stateKeys.includes(pid) || Boolean(DEFAULT_PROVIDER_MODELS[pid]);
  if (Array.isArray(state?.providerPriority)) {
    for (const pid of state.providerPriority) {
      if (pid && pid !== 'ollama' && pid !== 'custom' && isAvailable(pid) && !out.includes(pid)) out.push(pid);
    }
  }
  for (const pid of BUILTIN_PROVIDER_ORDER) {
    if (isAvailable(pid) && !out.includes(pid)) out.push(pid);
  }
  for (const pid of stateKeys) {
    if (!out.includes(pid) && pid !== 'custom' && pid !== 'ollama') out.push(pid);
  }
  return out;
}

function resolveParallelismId(level) {
  const clean = typeof level === 'string' ? level.trim().toLowerCase() : '';
  return PARALLELISM_ALIASES[clean] || 'normal';
}

function getParallelismCap(level) {
  const caps = state?.parallelismLevels || DEFAULT_PARALLELISM_CAPS;
  const k = resolveParallelismId(level);
  if (Object.prototype.hasOwnProperty.call(caps, k)) return caps[k];
  return DEFAULT_PARALLELISM_CAPS[k];
}

function getLeadFleetMode(lead) {
  return resolveParallelismId(lead?.fleetMode || lead?.parallelism || state?.fleetMode || 'normal');
}

function getLeadFleetCustomLimit(lead) {
  if (lead && Object.prototype.hasOwnProperty.call(lead, 'fleetCustomLimit')) {
    return lead.fleetCustomLimit || null;
  }
  return lead ? null : (state?.fleetCustomLimit || null);
}

// Display label for Fleet mode: Off / Native / Standard / Efficient-Fast / Max-Ship / Twin (or <N>f when custom cap active).
function getParallelismLabel(level, customLimit = null) {
  const k = resolveParallelismId(level);
  if (k !== 'off' && k !== 'native' && customLimit) return `${customLimit}f`;
  const name = (PARALLELISM_LEVELS.find(([id]) => id === k)?.[1]) || 'Standard';
  if (k === 'off' || k === 'native') return name;
  const cap = getParallelismCap(k);
  if (cap === null || cap === undefined) return name;
  return `${name} · ${cap}`;
}

function getFleetTooltip(level, customLimit = null) {
  const k = resolveParallelismId(level);
  const name = (PARALLELISM_LEVELS.find(([id]) => id === k)?.[1]) || 'Standard';
  const cap = getParallelismCap(k);
  const usage = '(/fleet off|native|standard|efficient-fast|max-ship|twin|12f|default <mode>)';
  if (k !== 'off' && k !== 'native' && customLimit) return `Lead Fleet: ${name} · ${customLimit} agents max for this lead ${usage}`;
  if (k === 'off') return `Lead Fleet: Off — no subagents or workers for this lead ${usage}`;
  if (k === 'native') return `Lead Fleet: Native — provider's own subagents only for this lead ${usage}`;
  const capDesc = cap === null || cap === undefined ? 'f(x)-managed from live headroom' : `up to ${cap} max`;
  if (k === 'normal') return `Lead Fleet: Standard — everyday auto workflow + hooks (${capDesc}) ${usage}`;
  if (k === 'extra') return `Lead Fleet: Efficient-Fast — strong non-wasteful parallel fan-out across devices (${capDesc}) ${usage}`;
  if (k === 'twin') return `Lead Fleet: Twin — a twin lead works alongside this lead and checks its answers (${capDesc}) ${usage}`;
  return `Lead Fleet: Max-Ship — frenzy mode using full hardware headroom across all devices (${capDesc}; high usage) ${usage}`;
}

function getCustomProviders() {
  const fromState = Array.isArray(state?.customProviders) ? state.customProviders : null;
  const fromTl = Array.isArray(teloginsData?.customProviders) ? teloginsData.customProviders : null;
  return fromState || fromTl || [];
}

function findCustomProvider(customProviderId) {
  if (!customProviderId) return null;
  return getCustomProviders().find((cp) => cp.id === customProviderId) || null;
}

function getProviderDisplayMeta(providerId, customProviderId = null) {
  if (providerId === 'custom' || customProviderId) {
    const cp = findCustomProvider(customProviderId);
    const lbl = cp?.label || 'Custom';
    const short = cp?.kind === 'custom-cli' ? 'CLI' : 'API';
    return { id: 'custom', name: lbl, short, isCustom: true, customProvider: cp };
  }
  const fromState = state?.providers?.[providerId];
  if (fromState) return fromState;
  const fallbackNames = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini CLI', grok: 'Grok', teci: 'TECI 1' };
  if (providerId === 'te') return { id: 'te', name: state?.te?.label || 'TE', short: 'TE' };
  const fallbackShorts = { claude: 'CLD', codex: 'CDX', antigravity: 'AGY', gemini: 'GEM', grok: 'GRK', teci: 'TECI 1' };
  return { id: providerId || 'antigravity', name: fallbackNames[providerId] || providerId || 'Lead', short: fallbackShorts[providerId] || 'AGY' };
}

const TECI_EFFORTS = Object.freeze(['low', 'medium', 'high']);
const TECI_EFFORT_CLAMP_WEB = Object.freeze({
  low: 'low', minimal: 'low', min: 'low', quick: 'low', fast: 'low',
  medium: 'medium', med: 'medium', balanced: 'medium', normal: 'medium', standard: 'medium', default: 'medium', auto: 'medium',
  high: 'high', xhigh: 'high', 'extra-high': 'high', extra_high: 'high', extrahigh: 'high', max: 'high', maximum: 'high', ultra: 'high', unlimited: 'high', thorough: 'high',
});

function normalizeTeciEffortWeb(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(TECI_EFFORT_CLAMP_WEB, key) ? TECI_EFFORT_CLAMP_WEB[key] : 'medium';
}

function isDirectTeciLeadWeb(lead) {
  return Boolean(lead && lead.provider === 'teci' && lead.te?.kind !== 'orch');
}

function getTeChoices(isRemote = false) {
  const raw = Array.isArray(state?.te?.choices) && state.te.choices.length
    ? state.te.choices
    : [{ id: 'teci', label: 'TECI 1', provider: 'teci', model: 'teci-preview', efforts: [...TECI_EFFORTS], defaultEffort: 'medium', localOnly: false, apiOn: Boolean(state?.teciApiEnabled) }];
  return raw.filter((c) => !isRemote || !c.localOnly);
}

function getProviderModels(providerId, customProviderId = null) {
  if (providerId === 'te') {
    const compId = $('#spawn-computer')?.value || 'local';
    const isRemote = Boolean(compId && compId !== 'local');
    return getTeChoices(isRemote).map((c) => c.id === 'orch'
      ? {
          id: 'orch',
          label: c.available === false ? `${c.label} (${c.unavailableReason || 'Add a ToolsEnabled API key (/accounts) or sign in to a CLI'})` : `${c.label} · manages the lead for you`,
          short: c.label,
          efforts: Array.isArray(c.efforts) ? c.efforts : ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          defaultEffort: c.defaultEffort || 'auto',
          speeds: [],
        }
      : {
          id: c.model || 'teci-preview',
          label: `${c.label} · hosted API · ${c.apiOn ? 'on' : 'off'}`,
          short: c.label,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          speeds: [],
        });
  }
  if (providerId === 'custom' || customProviderId) {
    const cp = findCustomProvider(customProviderId);
    if (!cp) return [{ id: 'default', label: 'Custom Model', short: 'Custom', efforts: ['low', 'medium', 'high'] }];
    const list = Array.isArray(cp.models) && cp.models.length ? cp.models : [cp.model || cp.command || 'default'];
    return list.map((mid) => ({ id: String(mid), label: `${cp.label} · ${mid}`, short: String(mid), efforts: ['low', 'medium', 'high', 'xhigh'] }));
  }
  const defaults = DEFAULT_PROVIDER_MODELS[providerId] || DEFAULT_PROVIDER_MODELS.antigravity;
  const fromState = state?.providers?.[providerId]?.models;
  if (Array.isArray(fromState) && fromState.length) {
    const defEfforts = defaults[0]?.efforts || ['low', 'medium', 'high', 'xhigh'];
    return fromState.map((m) => {
      const canon = MODEL_ALIASES[m.id] || m.id;
      const matchedDef = defaults.find((d) => d.id === canon || d.id === m.id);
      const speeds = Array.isArray(m.speeds) ? m.speeds : (Array.isArray(matchedDef?.speeds) ? matchedDef.speeds : []);
      const efforts = Array.isArray(m.efforts) ? m.efforts : (Array.isArray(matchedDef?.efforts) ? matchedDef.efforts : defEfforts);
      const defaultEffort = m.defaultEffort !== undefined ? m.defaultEffort : (matchedDef?.defaultEffort ?? (efforts[0] || null));
      const isTeciClosed = providerId === 'teci' && (m.id === 'teci-preview' || m.short === 'TECI' || m.label === 'TECI');
      const finalEfforts = providerId === 'teci' ? [...TECI_EFFORTS] : efforts;
      const finalDefaultEffort = providerId === 'teci' ? normalizeTeciEffortWeb(defaultEffort) : defaultEffort;
      return {
        ...m,
        label: isTeciClosed ? 'TECI 1' : m.label,
        short: isTeciClosed ? 'TECI 1' : m.short,
        efforts: finalEfforts,
        defaultEffort: finalDefaultEffort,
        speeds,
      };
    });
  }
  return defaults;
}

function resolveLeadModel(lead) {
  if (lead?.te?.kind === 'orch') {
    const orch = state?.te?.choices?.find((c) => c.id === 'orch');
    const engineShort = lead?.modelShort || lead?.modelLabel || lead?.model || lead?.provider || 'Auto';
    return {
      id: 'orch',
      label: `TE Orch · ${lead?.modelLabel || engineShort}`,
      short: `TE Orch · ${engineShort}`,
      efforts: Array.isArray(orch?.efforts) && orch.efforts.length ? orch.efforts : ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'auto',
      speeds: [],
    };
  }
  if (lead?.provider === 'custom' || lead?.customProviderId) {
    const cp = findCustomProvider(lead?.customProviderId);
    const mid = lead?.model || cp?.model || cp?.command || 'custom';
    return {
      id: mid,
      label: lead?.modelLabel || (cp ? `${cp.label} · ${mid}` : mid),
      short: lead?.modelShort || cp?.label || mid,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      speeds: [],
    };
  }
  const models = getProviderModels(lead?.provider);
  const rawOrig = String(lead?.model || '').trim();
  const raw = MODEL_ALIASES[rawOrig] || rawOrig;
  const stripped = lead?.provider === 'antigravity' ? stripAgyEffortSuffixWeb(raw) : null;
  const strippedCanon = stripped ? (MODEL_ALIASES[stripped] || stripped) : null;
  const matched = models.find((m) => m.id === raw || m.id === rawOrig || m.label === rawOrig || m.short === rawOrig)
    || (strippedCanon ? models.find((m) => m.id === strippedCanon || m.id === stripped) : null);
  if (matched) {
    return {
      id: matched.id,
      label: matched.label,
      short: matched.short,
      efforts: Array.isArray(matched.efforts) ? matched.efforts : [],
      defaultEffort: matched.defaultEffort ?? null,
      speeds: Array.isArray(matched.speeds) ? matched.speeds : [],
    };
  }
  const fallback = models[0] || { id: raw || 'default', label: raw || 'Default', short: lead?.modelShort || raw || 'Model', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] };
  if (rawOrig && rawOrig !== fallback.id) {
    return {
      id: rawOrig,
      label: lead?.modelLabel || rawOrig,
      short: lead?.modelShort || rawOrig,
      efforts: Array.isArray(fallback.efforts) ? fallback.efforts : [],
      defaultEffort: fallback.defaultEffort ?? null,
      speeds: [],
    };
  }
  return {
    id: fallback.id,
    label: fallback.label,
    short: fallback.short,
    efforts: Array.isArray(fallback.efforts) ? fallback.efforts : [],
    defaultEffort: fallback.defaultEffort ?? null,
    speeds: Array.isArray(fallback.speeds) ? fallback.speeds : [],
  };
}

function getLeadEfforts(lead) {
  if (!lead) return [];
  if (isDirectTeciLeadWeb(lead)) return [...TECI_EFFORTS];
  const mInfo = resolveLeadModel(lead);
  if (Array.isArray(mInfo.efforts)) return mInfo.efforts;
  if (Array.isArray(lead.modelEfforts)) return lead.modelEfforts;
  return [];
}

function getLeadModelSelectValue(lead) {
  if (!lead) return '';
  if (lead.te?.kind === 'orch') return 'te::orch';
  if (lead.provider === 'teci') return 'te::teci-preview';
  if (lead.provider === 'custom' && lead.customProviderId) return `custom::${lead.customProviderId}`;
  const mInfo = resolveLeadModel(lead);
  return `${lead.provider || 'antigravity'}::${mInfo.id}`;
}

function buildGroupedModelOptionsHtml(activeLeadObj = null) {
  const isRemote = Boolean(activeLeadObj?.computerId && activeLeadObj.computerId !== 'local');
  const provIds = getOrderedProviderIds().filter((pid) => pid !== 'teci');
  let html = provIds.map((pid) => {
    const pMeta = getProviderDisplayMeta(pid);
    const models = getProviderModels(pid);
    if (!models.length) return '';
    return `<optgroup label="${esc(pMeta.name)}">${models.map((m) => `<option value="${esc(`${pid}::${m.id}`)}">${esc(m.short || m.label)}</option>`).join('')}</optgroup>`;
  }).join('');
  const teChoices = getTeChoices(isRemote);
  if (teChoices.length) {
    html += `<optgroup label="${esc(state?.te?.label || 'TE')}">${teChoices.map((c) => {
      const mid = c.id === 'orch' ? 'orch' : (c.model || 'teci-preview');
      const lbl = c.id === 'orch' ? c.label : `${c.label} (${c.apiOn ? 'on' : 'off'})`;
      return `<option value="${esc(`te::${mid}`)}">${esc(lbl)}</option>`;
    }).join('')}</optgroup>`;
  }

  const customList = getCustomProviders().filter((cp) => cp.enabled !== false);
  if (customList.length) {
    html += `<optgroup label="Custom API Keys &amp; CLIs">${customList.map((cp) => {
      const tag = cp.kind === 'custom-cli' ? (cp.command || 'CLI') : (cp.model || 'API');
      return `<option value="${esc(`custom::${cp.id}`)}">${esc(`${cp.label} · ${tag}`)}</option>`;
    }).join('')}</optgroup>`;
  }

  // Ensure current lead's value always exists in options even if legacy or unregistered
  if (activeLeadObj) {
    const curVal = getLeadModelSelectValue(activeLeadObj);
    if (curVal && !html.includes(`value="${esc(curVal)}"`)) {
      const mInfo = resolveLeadModel(activeLeadObj);
      html += `<optgroup label="Active"><option value="${esc(curVal)}">${esc(mInfo.short || mInfo.label)}</option></optgroup>`;
    }
  }
  return html;
}

function parseModelSelectValue(rawVal) {
  const s = String(rawVal || '');
  const sep = s.indexOf('::');
  if (sep < 0) return { provider: null, model: s, customProviderId: null };
  const prov = s.slice(0, sep);
  const rest = s.slice(sep + 2);
  if (prov === 'custom') {
    const cp = findCustomProvider(rest);
    return { provider: 'custom', customProviderId: rest, model: cp?.model || cp?.command || rest };
  }
  return { provider: prov, model: rest, customProviderId: null };
}

function switchLeadModelOrProvider(leadId, rawVal, extraEffort = null) {
  const lead = (state?.leads || []).find((l) => l.id === leadId);
  if (!lead || !rawVal) return;
  const parsed = parseModelSelectValue(rawVal);
  const nextProvider = parsed.provider || lead.provider;
  const nextCustomId = parsed.customProviderId || null;
  const nextModel = parsed.model;
  const crossVendor = nextProvider !== lead.provider || (nextCustomId || null) !== (lead.customProviderId || null);

  const pMeta = getProviderDisplayMeta(nextProvider, nextCustomId);
  const mModels = getProviderModels(nextProvider, nextCustomId);
  const mObj = mModels.find((m) => m.id === nextModel);
  const modelShort = mObj?.short || (nextProvider === 'custom' ? (pMeta.name || nextModel) : nextModel);
  const modelLabel = mObj?.label || modelShort;

  const patchBody = {
    provider: nextProvider,
    model: nextModel,
    workspaceId: lead.workspaceId,
    ...(extraEffort ? { effort: extraEffort } : {}),
  };
  if (nextCustomId) patchBody.customProviderId = nextCustomId;
  else patchBody.customProviderId = null;

  const display = (nextProvider === 'te' && nextModel === 'orch')
    ? { te: lead.te?.kind === 'orch' ? lead.te : { v: 1, kind: 'orch', effort: 'auto' }, customProviderId: null }
    : {
        te: null,
        provider: nextProvider === 'te' ? 'teci' : nextProvider,
        customProviderId: nextCustomId,
        model: nextModel,
        modelShort,
        modelLabel,
        modelEfforts: (nextProvider === 'te' || nextProvider === 'teci') ? [...TECI_EFFORTS] : (mObj?.efforts || []),
        ...(extraEffort ? { effort: extraEffort } : {}),
      };

  const req = typeof patchLeadSettings === 'function'
    ? patchLeadSettings(leadId, 'model', patchBody, display)
    : (() => {
        if (display.te === null) delete lead.te;
        else if (display.te) lead.te = display.te;
        if (display.provider) lead.provider = display.provider;
        lead.customProviderId = display.customProviderId;
        if (display.model) lead.model = display.model;
        if (display.modelShort) lead.modelShort = display.modelShort;
        if (display.modelLabel) lead.modelLabel = display.modelLabel;
        if (display.modelEfforts) lead.modelEfforts = display.modelEfforts;
        if (display.effort) lead.effort = display.effort;
        if (lead.provider === 'teci') lead.effort = normalizeTeciEffortWeb(lead.effort);
        if (typeof renderCache !== 'undefined') { renderCache.topbar = ''; renderCache.leads = ''; }
        if (typeof renderLeftRail === 'function') renderLeftRail();
        if (typeof renderTopBar === 'function') renderTopBar();
        if (typeof renderSideDock === 'function') renderSideDock();
        return api(`/api/leads/${leadId}`, 'PATCH', patchBody);
      })();
  req
    .then(() => {
      if (crossVendor) {
        showToast(`Switched → ${pMeta.name} · ${modelShort} (context handed off)`);
      } else {
        showToast(`Model → ${modelLabel}`);
      }
    })
    .catch((err) => showToast(err.message));
}

const collapsedSideLeads = new Set(loadCollapsedSides());
const collapsedWorkspaces = new Set(loadCollapsedWorkspaces());
try {
  const savedDiffMode = localStorage.getItem(STORAGE_KEYS.diffMode);
  if (savedDiffMode === 'split' || savedDiffMode === 'unified') diffViewMode = savedDiffMode;
  const savedSideOpen = localStorage.getItem(STORAGE_KEYS.sideOpen);
  if (savedSideOpen === '0' || savedSideOpen === 'false') {
    desktopSideOpen = false;
    if (!compactViewport.matches) sideOpen = false;
  } else if (savedSideOpen === '1' || savedSideOpen === 'true') {
    desktopSideOpen = true;
    if (!compactViewport.matches) sideOpen = true;
  }
} catch {}
const $ = (sel) => document.querySelector(sel);

// Unsent text belongs to its recipient, even when a lead moves between panes.
// Session storage keeps drafts through reload without sharing them across tabs.
const drafts = new Map();
const pendingDrafts = new Map();
const pendingLeadActions = new Map();
const pendingLeadSends = new Map();
const stoppingLeads = new Set();
const draftRequests = new Map();
const composerSettings = new Map();
const pendingLeadSettings = new Map();
try {
  restoreSelections = JSON.parse(sessionStorage.getItem('teharness-pending-selection') || '[]');
} catch {}
try {
  const savedComposer = JSON.parse(sessionStorage.getItem('teharness-composer-settings') || '{}');
  for (const [id, settings] of Object.entries(savedComposer)) {
    if (settings && typeof settings === 'object') composerSettings.set(id, settings);
  }
} catch {}
try {
  const saved = JSON.parse(sessionStorage.getItem('teharness-drafts') || '{}');
  for (const [key, value] of Object.entries(saved)) {
    if (typeof value === 'string' && value) drafts.set(key, value);
  }
  const requests = JSON.parse(sessionStorage.getItem('teharness-draft-requests') || '{}');
  for (const [key, savedRequest] of Object.entries(requests)) {
    const value = drafts.get(key);
    if (value && typeof savedRequest?.path === 'string' && savedRequest.body?.requestId
        && (savedRequest.value === undefined || savedRequest.value === value)) {
      draftRequests.set(key, { value, path: savedRequest.path, body: { ...savedRequest.body, text: savedRequest.body.text ?? value.trim() } });
    }
  }
} catch {}
function saveDrafts() {
  try {
    if (drafts.size) sessionStorage.setItem('teharness-drafts', JSON.stringify(Object.fromEntries(drafts)));
    else sessionStorage.removeItem('teharness-drafts');
    if (draftRequests.size) {
      const metadata = {};
      for (const [key, request] of draftRequests) {
        const { text, ...body } = request.body;
        if (text !== request.value.trim()) body.text = text;
        metadata[key] = { value: request.value, path: request.path, body };
      }
      sessionStorage.setItem('teharness-draft-requests', JSON.stringify(metadata));
    }
    else sessionStorage.removeItem('teharness-draft-requests');
  } catch {}
}
window.addEventListener('pagehide', saveDrafts);

function composerMode(lead) {
  return composerSettings.get(lead?.id)?.mode ?? lead?.mode ?? 'ACT';
}

function leadWithPendingSettings(lead) {
  if (!lead) return lead;
  const pending = pendingLeadSettings.get(lead.id);
  if (!pending) return lead;
  const merged = { ...lead, ...pending.model?.display, ...pending.parallelism?.display };
  if (merged.te === null) delete merged.te;
  return merged;
}

function messageSettings(lead) {
  const effectiveLead = leadWithPendingSettings(lead);
  const model = resolveLeadModel(effectiveLead);
  const settings = composerSettings.get(effectiveLead.id);
  const efforts = getLeadEfforts(effectiveLead);
  const fallbackEffort = effectiveLead.te?.kind === 'orch'
    ? (effectiveLead.te.effort || 'auto')
    : (isDirectTeciLeadWeb(effectiveLead) ? normalizeTeciEffortWeb(effectiveLead.effort) : effectiveLead.effort);
  const rawEffort = settings?.effort ?? fallbackEffort;
  const effort = isDirectTeciLeadWeb(effectiveLead) ? normalizeTeciEffortWeb(rawEffort) : rawEffort;
  const tier = settings?.speedTier ?? effectiveLead.speedTier;
  return {
    mode: composerMode(effectiveLead),
    effort: efforts.includes(effort) ? effort : (efforts.includes(model.defaultEffort) ? model.defaultEffort : efforts[0]),
    speedTier: model.speeds?.includes(tier) ? tier : 'standard',
  };
}

function setComposerSettings(lead, changes) {
  if (!lead?.id) return;
  composerSettings.set(lead.id, { ...composerSettings.get(lead.id), ...changes });
  try {
    sessionStorage.setItem('teharness-composer-settings', JSON.stringify(Object.fromEntries(composerSettings)));
  } catch {}
  if (activeLead()?.id === lead.id) {
    renderCache.topbar = '';
    renderTopBar();
  }
  const sideMode = sideWindowCache.get(lead.id)?.el.querySelector('[data-side-mode]');
  if (sideMode) {
    const ask = composerMode(lead) === 'READ';
    sideMode.classList.toggle('is-read', ask);
    sideMode.setAttribute('aria-pressed', String(ask));
    sideMode.textContent = ask ? 'Ask' : 'Work';
  }
}

function renderDraftSend(input) {
  const form = input?.form;
  const button = form?.querySelector('.send-btn, .side-win-send');
  if (!button || input.id === 'board-input') return;
  const key = input.dataset.draftKey;
  const pending = pendingDrafts.has(key);
  const main = form.id === 'main-composer';
  const request = draftRequests.get(key);
  const comparing = main && isBroadcastComposer();
  const retry = request && (request.path === '/api/broadcast' ? comparing : !comparing && request.path.endsWith('/message'));
  const retryMode = request?.body?.mode === 'READ' ? 'Ask' : 'Work';
  button.textContent = pending ? 'Sending…' : retry ? `Retry ${retryMode}${main ? ' ↵' : ''}`
    : main ? (comparing ? 'Broadcast ↵' : 'Send ↵') : 'Send';
  button.setAttribute('aria-busy', String(pending));
}

function refreshDraftSend(key) {
  for (const input of document.querySelectorAll('[data-draft-key]')) {
    if (input.dataset.draftKey === key) renderDraftSend(input);
  }
}

function bindDraft(input, key) {
  input.dataset.draftKey = key;
  const value = drafts.get(key) || '';
  if (input.value !== value) input.value = value;
  renderDraftSend(input);
}

function recordDraft(input) {
  const key = input.dataset.draftKey;
  draftRequests.delete(key);
  if (input.value) drafts.set(key, input.value);
  else drafts.delete(key);
  const pending = pendingDrafts.get(key);
  if (pending) pending.edited = true;
  renderDraftSend(input);
}

function newRequestId() {
  // getRandomValues also works on local HTTP origins outside localhost.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

// Preserve this window's ordering for overlapping recipients. A Stop can
// follow a slow submission, and a new prompt can follow a slow Stop.
function runLeadAction(leadIds, send) {
  if (!leadIds.length) return send();
  const preceding = leadIds.map(id => pendingLeadActions.get(id)).filter(Boolean);
  const action = preceding.length ? Promise.allSettled(preceding).then(send) : send();
  for (const id of leadIds) pendingLeadActions.set(id, action);
  const clear = () => {
    for (const id of leadIds) if (pendingLeadActions.get(id) === action) pendingLeadActions.delete(id);
  };
  action.then(clear, clear);
  return action;
}

// Vendor handoffs and Fleet cap edit the shared lead. Keep their controls
// responsive while ordering a subsequent send after any change it relies on.
function patchLeadSettings(id, setting, body, display = body) {
  const pending = pendingLeadSettings.get(id) || {};
  const request = runLeadAction([id], () => api(`/api/leads/${id}`, 'PATCH', body));
  pending[setting] = { request, display };
  pendingLeadSettings.set(id, pending);
  const refresh = () => { renderCache.topbar = ''; renderCache.leads = ''; renderLeftRail(); renderTopBar(); renderSideDock(); };
  refresh();
  const settle = () => {
    if (pending[setting]?.request !== request) return;
    delete pending[setting];
    if (!pending.model && !pending.parallelism) pendingLeadSettings.delete(id);
    refresh();
  };
  request.then(settle, settle);
  return request;
}

async function sendDraft(input, path, fields, leadIds = []) {
  const key = input.dataset.draftKey;
  const value = input.value;
  if (!value.trim()) return;
  if (pendingDrafts.has(key)) {
    showToast('Waiting for the previous send to finish');
    return;
  }
  const pending = { edited: false };
  pendingDrafts.set(key, pending);
  let request = draftRequests.get(key);
  let settingsWrites = [];
  if (request?.value !== value || request.path !== path) {
    settingsWrites = typeof pendingLeadSettings !== 'undefined'
      ? leadIds.flatMap(id => Object.values(pendingLeadSettings.get(id) || {}).map(change => change.request))
      : [];
    const body = { text: value.trim(), ...fields };
    body.requestId = newRequestId();
    request = { value, path, body };
    draftRequests.delete(key);
  }
  if (typeof refreshDraftSend === 'function') refreshDraftSend(key);
  drafts.set(key, value);
  saveDrafts();
  const recipients = request.body.leadIds ?? (request.body.allowAutoRoute ? state.leads.map(lead => lead.id) : leadIds);
  const addressed = leadIds.length === 1 && state.leads.find(lead => lead.id === leadIds[0]);
  const pendingStopTarget = state.targetedLeadStop && addressed && addressed.status !== 'working'
    && !addressed.parkedTurns?.length && path.endsWith('/message');
  if (pendingStopTarget) {
    pendingLeadSends.set(addressed.id, { requestId: request.body.requestId, recipients });
    refreshLeadStop(addressed.id);
  }
  let submitted = false;
  try {
    const receipt = await runLeadAction(recipients, async () => {
      if (settingsWrites.length) await Promise.all(settingsWrites);
      if (!pending.edited) draftRequests.set(key, request);
      submitted = true;
      return api(request.path, 'POST', request.body);
    });
    if (receipt.delivery === 'steered') {
      showToast(receipt.forced ? 'Interrupted current turn · sending steer now' : 'Current turn received your message');
    } else if (receipt.delivery === 'unconfirmed') {
      showToast('Message saved · provider delivery unconfirmed');
    } else if (receipt.delivery === 'refused') {
      showToast('Message saved · provider declined delivery');
    } else if (receipt.replayed && receipt.leadId) {
      const recipient = state.leads.find(lead => lead.id === receipt.leadId)?.name || 'the lead';
      showToast(`Message already accepted by ${recipient}`);
    } else if (receipt.queued && !receipt.queuedItems) {
      const routed = receipt.leadId && receipt.leadId !== addressed?.id;
      const recipient = routed && state.leads.find(lead => lead.id === receipt.leadId)?.name;
      const position = Number.isSafeInteger(receipt.position) ? ` · position ${receipt.position}` : '';
      showToast(`Queued${recipient ? ' for ' + recipient : ''}${position} · ${receipt.statusLine || 'runs after the current turn'}`);
    }
    if (draftRequests.get(key) === request) draftRequests.delete(key);
    if (!pending.edited && drafts.get(key) === value) {
      drafts.delete(key);
      for (const el of document.querySelectorAll('[data-draft-key]')) {
        if (el.dataset.draftKey === key) bindDraft(el, key);
      }
    }
    return receipt;
  } catch (err) {
    if ((!submitted || (err.status >= 400 && err.status < 500 && err.status !== 409)) && draftRequests.get(key) === request) draftRequests.delete(key);
    showToast(!submitted ? `Message held because the lead change failed. ${err.message}` : (err.status === 409 ? `HTTP 409 · ${err.message}` : err.message));
    return false;
  } finally {
    pendingDrafts.delete(key);
    if (typeof refreshDraftSend === 'function') refreshDraftSend(key);
    if (pendingStopTarget) {
      pendingLeadSends.delete(addressed.id);
      refreshLeadStop(addressed.id);
    }
    saveDrafts();
  }
}

function loadCollapsedSides() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sideCollapsed);
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveCollapsedSides() {
  try {
    localStorage.setItem(STORAGE_KEYS.sideCollapsed, JSON.stringify([...collapsedSideLeads]));
  } catch {}
}

function loadCollapsedWorkspaces() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.collapsedWorkspaces);
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveCollapsedWorkspaces() {
  try {
    localStorage.setItem(STORAGE_KEYS.collapsedWorkspaces, JSON.stringify([...collapsedWorkspaces]));
  } catch {}
}

async function copyTextToClipboard(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {}
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const sel = window.getSelection?.();
  const savedRange = (sel && sel.rangeCount > 0) ? sel.getRangeAt(0).cloneRange() : null;
  let ta = null;
  try {
    ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.width = '2em';
    ta.style.height = '2em';
    ta.style.padding = '0';
    ta.style.border = '0';
    ta.style.outline = 'none';
    ta.style.opacity = '0';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    return Boolean(ok);
  } catch {
    return false;
  } finally {
    if (ta) ta.remove();
    if (savedRange && sel) {
      try { sel.removeAllRanges(); sel.addRange(savedRange); } catch {}
    }
    if (prevFocus && prevFocus.isConnected && prevFocus !== document.body) {
      try { prevFocus.focus({ preventScroll: true }); } catch {}
    }
  }
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
function fmtTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : timeFormatter.format(date);
}

function langFromFile(filePath) {
  const low = String(filePath || '').toLowerCase();
  if (low.endsWith('.json')) return 'json';
  if (low.endsWith('.sh') || low.endsWith('.bash') || low.endsWith('.zsh')) return 'bash';
  if (low.endsWith('.py')) return 'py';
  if (low.endsWith('.css')) return 'css';
  if (low.endsWith('.ts') || low.endsWith('.tsx')) return 'ts';
  return 'js';
}

function highlightCodeLine(line, lang = 'js') {
  const raw = String(line ?? '');
  if (!raw) return '';
  const l = String(lang || 'js').toLowerCase();

  if (l === 'json') {
    const re = /("(?:\\.|[^"\\])*")\s*(?=:)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      if (m[1]) out += `<span class="tok-prop">${esc(m[1])}</span>`;
      else if (m[2]) out += `<span class="tok-str">${esc(m[2])}</span>`;
      else if (m[3]) out += `<span class="tok-kw">${esc(m[3])}</span>`;
      else if (m[4]) out += `<span class="tok-num">${esc(m[4])}</span>`;
      last = re.lastIndex;
    }
    return out + esc(raw.slice(last));
  }

  if (l === 'bash' || l === 'sh' || l === 'shell' || l === 'zsh') {
    const re = /(#.*$)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(--?[a-zA-Z0-9][a-zA-Z0-9_-]*)|\b(export|if|then|else|fi|for|in|do|done|set|cd|npm|npx|node|git|teharness|curl|echo|bash|true|false)\b|\b(\d+(?:\.\d+)?)\b/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      if (m[1]) out += `<span class="tok-com">${esc(m[1])}</span>`;
      else if (m[2]) out += `<span class="tok-str">${esc(m[2])}</span>`;
      else if (m[3]) out += `<span class="tok-prop">${esc(m[3])}</span>`;
      else if (m[4]) out += `<span class="tok-kw">${esc(m[4])}</span>`;
      else if (m[5]) out += `<span class="tok-num">${esc(m[5])}</span>`;
      last = re.lastIndex;
    }
    return out + esc(raw.slice(last));
  }

  // JS / MJS / TS / Python / generic code tokenizer (single-pass, XSS-safe)
  const re = /(\/\/.*$|\/\*[\s\S]*?\*\/)|(`[^`]*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|\b(import|export|from|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|typeof|instanceof|in|of|default|true|false|null|undefined|def|None|True|False)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)(?=\s*\()|(\.)([A-Za-z_$][\w$]*)|(===|!==|=>|<=|>=|&&|\|\|)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) out += esc(raw.slice(last, m.index));
    if (m[1]) out += `<span class="tok-com">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tok-str">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="tok-kw">${esc(m[3])}</span>`;
    else if (m[4]) out += `<span class="tok-num">${esc(m[4])}</span>`;
    else if (m[5]) out += `<span class="tok-fn">${esc(m[5])}</span>`;
    else if (m[6] && m[7]) out += `${esc(m[6])}<span class="tok-prop">${esc(m[7])}</span>`;
    else if (m[8]) out += `<span class="tok-op">${esc(m[8])}</span>`;
    last = re.lastIndex;
  }
  return out + esc(raw.slice(last));
}

function renderCodeBlock(rawCode, lang) {
  const id = `${codeBlockScope}-cb-${++codeBlockSeq}`;
  codeBlockMap.set(id, rawCode);
  const label = (lang || 'code').trim().slice(0, 14) || 'code';
  const highlighted = rawCode.split('\n').map((ln) => highlightCodeLine(ln, label)).join('\n');
  return `
    <div class="code-block">
      <div class="code-block-head">
        <span class="code-lang-pill">${esc(label)}</span>
        <button type="button" class="code-copy-btn" data-copy-code="${esc(id)}" title="Copy code" aria-label="Copy ${esc(label)} code">Copy</button>
      </div>
      <pre class="code-block-pre"><code>${highlighted}</code></pre>
    </div>
  `;
}

function resolveCodeBlockCopyText(btn) {
  if (!btn) return null;
  const mapped = codeBlockMap.get(btn.dataset.copyCode);
  if (mapped != null) return mapped;
  const pre = btn.closest('.code-block')?.querySelector('pre code, pre')
    || btn.closest('.trace-io-block')?.querySelector('pre');
  return pre ? pre.textContent : null;
}

function wireCodeCopyButtons(container) {
  if (!container) return;
  container.querySelectorAll('[data-copy-code]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = resolveCodeBlockCopyText(btn);
      if (text == null) return;
      const ok = await copyTextToClipboard(text);
      if (ok) {
        flashCopyButton(btn);
        showToast('Copied code snippet to clipboard');
      } else {
        showToast('Copy failed — select and copy manually');
      }
    });
  });
}

// Chat markdown (2026-12-02): links, tables, headings, numbered lists and rules, as agents write them. Everything is
// escaped first; only web links (http, https, mailto) become anchors. A link to a local path shows its label, with the
// path as a tooltip, and copies the path when clicked (a browser cannot open a path on the hub's computer).
function mdSafeHref(rawUrl) {
  const u = String(rawUrl || '').trim();
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : null;
}

function collectMdLinks(src, links) {
  const opening = /\[([^\]\n]+)\]\(/g;
  let result = '', copied = 0, match;
  while ((match = opening.exec(src))) {
    const start = opening.lastIndex;
    let end = start, target = '';
    if (src[start] === '<') {
      end = src.indexOf('>', start + 1);
      if (end < 0 || src[end + 1] !== ')') continue;
      target = src.slice(start + 1, end);
      end++;
    } else {
      let depth = 0;
      while (end < src.length && !/\s/.test(src[end])) {
        const ch = src[end];
        if (ch === ')' && depth === 0) break;
        if (ch === '\\' && (src[end + 1] === '(' || src[end + 1] === ')')) {
          target += src[end + 1];
          end += 2;
          continue;
        }
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        target += ch;
        end++;
      }
      if (depth || src[end] !== ')') continue;
    }
    if (!target || /[\u0000\u0001\r\n]/.test(target)) continue;
    result += src.slice(copied, match.index) + `\u0001${links.length}\u0001`;
    links.push([match[1], target]);
    copied = opening.lastIndex = end + 1;
  }
  return result + src.slice(copied);
}

function renderMdInline(s) {
  const codes = [];
  const links = [];
  let src = String(s ?? '').replace(/[\u0000\u0001]/g, '');
  // Inline code is literal: no links, bold or italics inside it.
  src = src.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_m, _ticks, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  src = collectMdLinks(src, links);
  const emph = (h) => h
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    // _word_ only at word edges, so snake_case names and FILE_NAMES stay as written.
    .replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, '$1<em>$2</em>');
  let out = emph(esc(src)).replace(/\u0001(\d+)\u0001/g, (_m, n) => {
    const [label, target] = links[Number(n)];
    const labelHtml = emph(esc(label));
    const href = mdSafeHref(target);
    if (href) return `<a class="md-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
    return `<span class="md-link md-path" role="button" tabindex="0" title="${esc(target)} (click to copy)" data-copy-path="${esc(target)}">${labelHtml}</span>`;
  });
  out = out.replace(/\u0000(\d+)\u0000/g, (_m, n) => `<code>${esc(codes[Number(n)])}</code>`);
  return out;
}

function mdTableCells(line) {
  let t = String(line).trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && t[i + 1] === '|') { cur += '|'; i += 1; continue; }
    if (t[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}

const MD_TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;

if (typeof document !== 'undefined' && !window.__teMdPathCopy) {
  window.__teMdPathCopy = true;
  const copyPath = async (el) => {
    const p = el.dataset.copyPath || '';
    const ok = await copyTextToClipboard(p);
    showToast(ok ? `Copied path: ${p}` : 'Copy failed — select and copy manually');
  };
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-copy-path]') : null;
    if (!el) return;
    e.preventDefault();
    copyPath(el);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target && e.target.closest ? e.target.closest('[data-copy-path]') : null;
    if (!el) return;
    e.preventDefault();
    copyPath(el);
  });
}

function renderMd(text) {
  const key = String(text ?? '');
  const cached = mdRenderCache.get(key);
  if (cached !== undefined) return cached;
  const lines = key.split('\n');
  let html = '';
  let list = null; // 'ul' | 'ol' | null
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  const inline = renderMdInline;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    const fence = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      closeList();
      const codeLang = fence[2].trim() || 'js';
      const closeFence = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !closeFence.test(lines[i])) { codeLines.push(lines[i]); i += 1; }
      // An unclosed fence (a reply still streaming) shows what has arrived so far.
      if (codeLines.length || i < lines.length) html += renderCodeBlock(codeLines.join('\n'), codeLang);
      continue;
    }
    if (!t) { closeList(); continue; }
    // GitHub-style table: a header row, a --- separator row, then rows with pipes.
    if (t.includes('|') && i + 1 < lines.length && MD_TABLE_SEP_RE.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
      const head = mdTableCells(t);
      const aligns = mdTableCells(lines[i + 1].trim()).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
      if (head.length >= 1 && aligns.length === head.length) {
        closeList();
        const al = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '');
        let tbl = `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head.map((c, k) => `<th${al(k)}>${inline(c)}</th>`).join('')}</tr></thead><tbody>`;
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const cells = mdTableCells(lines[i]);
          tbl += `<tr>${head.map((_h, k) => `<td${al(k)}>${inline(cells[k] ?? '')}</td>`).join('')}</tr>`;
          i += 1;
        }
        i -= 1;
        html += `${tbl}</tbody></table></div>`;
        continue;
      }
    }
    const heading = t.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      closeList();
      const level = Math.min(6, heading[1].length + 2);
      html += `<h${level} class="md-h">${inline(heading[2])}</h${level}>`;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { closeList(); html += '<hr class="md-hr">'; continue; }
    const bullet = t.match(/^[-•*]\s+(.*)$/);
    const ordered = bullet ? null : t.match(/^(\d{1,4})[.)]\s+(.*)$/);
    if (bullet || ordered) {
      const kind = bullet ? 'ul' : 'ol';
      if (list !== kind) {
        closeList();
        html += kind === 'ol' && ordered[1] !== '1' ? `<ol start="${Number(ordered[1])}">` : `<${kind}>`;
        list = kind;
      }
      html += `<li>${inline(bullet ? bullet[1] : ordered[2])}</li>`;
      continue;
    }
    closeList();
    if (t.startsWith('> ')) html += `<blockquote>${inline(t.slice(2))}</blockquote>`;
    else html += `<p>${inline(t)}</p>`;
  }
  closeList();
  if (mdRenderCache.size >= 160) {
    const oldest = mdRenderCache.keys().next().value;
    mdRenderCache.delete(oldest);
  }
  mdRenderCache.set(key, html);
  return html;
}

function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

const DEFAULT_API_TIMEOUT_MS = 25000;
const statusBanners = new Map();
let pendingUiBuildId = null;
let deferredReloadTimer = null;
let lastUiInputAt = 0;

if (typeof document !== 'undefined') {
  const noteInput = () => { lastUiInputAt = Date.now(); };
  document.addEventListener('keydown', noteInput, true);
  document.addEventListener('input', noteInput, true);
}

function renderStatusBanner() {
  if (typeof document === 'undefined' || !document.body) return;
  // Sign-in first: while this browser has no operator session nothing else on the page can work.
  const order = ['operator-auth', 'connection', 'render-error', 'update-ready'];
  const activeKey = order.find((k) => statusBanners.has(k)) || null;
  let el = document.getElementById('teharness-status-banner');
  if (!activeKey) {
    if (el) el.remove();
    return;
  }
  const entry = statusBanners.get(activeKey);
  if (!el) {
    el = document.createElement('div');
    el.id = 'teharness-status-banner';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:9999;display:flex;align-items:center;gap:10px;padding:7px 14px;border-radius:999px;font:500 12.5px/1.3 system-ui,sans-serif;background:var(--surface-elevated,rgba(24,24,28,0.96));color:var(--text-primary,#f4f4f6);border:1px solid var(--border-strong,rgba(245,158,11,0.55));box-shadow:0 8px 24px rgba(0,0,0,0.35);max-width:92vw;';
    document.body.appendChild(el);
  }
  el.textContent = '';
  const msg = document.createElement('span');
  msg.textContent = entry.text || '';
  el.appendChild(msg);
  if (entry.actionLabel && typeof entry.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = entry.actionLabel;
    btn.style.cssText = 'padding:3px 10px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit;cursor:pointer;';
    btn.onclick = () => entry.onAction();
    el.appendChild(btn);
  }
  if (entry.dismissible) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Dismiss notice');
    closeBtn.style.cssText = 'padding:0 4px;border:none;background:transparent;color:inherit;font:inherit;cursor:pointer;opacity:0.75;';
    closeBtn.onclick = () => clearStatusBanner(activeKey);
    el.appendChild(closeBtn);
  }
}

function setStatusBanner(kind, entry) {
  statusBanners.set(kind, entry);
  renderStatusBanner();
}

function clearStatusBanner(kind) {
  if (!statusBanners.delete(kind)) return;
  renderStatusBanner();
}

function isUiBusyForReload() {
  if (shownDialog) return true;
  if (typeof document === 'undefined') return false;
  if (document.querySelector('form[data-submitting="true"]')) return true;
  const ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) {
    return true;
  }
  const inputs = document.querySelectorAll('#main-input, .side-input');
  for (const inp of inputs) {
    if (typeof inp.value === 'string' && inp.value.trim().length > 0) return true;
  }
  if (lastUiInputAt > 0 && Date.now() - lastUiInputAt < 3000) return true;
  return false;
}

function triggerBuildReload() {
  if (deferredReloadTimer) { clearInterval(deferredReloadTimer); deferredReloadTimer = null; }
  try { saveDrafts(); } catch {}
  location.reload();
}

function scheduleDeferredUiReload(nextBuildId) {
  pendingUiBuildId = nextBuildId;
  if (!isUiBusyForReload()) {
    triggerBuildReload();
    return true;
  }
  setStatusBanner('update-ready', {
    text: 'New TEHarness UI build ready — will reload once idle',
    actionLabel: 'Reload now',
    onAction: triggerBuildReload,
    dismissible: true,
  });
  if (!deferredReloadTimer) {
    deferredReloadTimer = setInterval(() => {
      if (!pendingUiBuildId) {
        clearInterval(deferredReloadTimer);
        deferredReloadTimer = null;
        return;
      }
      if (!isUiBusyForReload()) triggerBuildReload();
    }, 1500);
  }
  return false;
}

// Operator sign-in (server/lib/operator-auth.mjs): shown whenever the hub refuses this browser, on the first
// load or later (session expired, or the sign-in transition ended while this page was open).
let operatorCheckInFlight = false;
async function checkOperatorSession() {
  if (operatorCheckInFlight || typeof fetch !== 'function') return;
  operatorCheckInFlight = true;
  try {
    const res = await fetch('/api/operator/auth', { cache: 'no-store' });
    if (res.status === 401) {
      const data = await res.json().catch(() => ({}));
      if (/^operator_/.test(String(data.error || ''))) showOperatorSignIn();
    }
  } catch { /* hub unreachable: the connection banner already says so */ } finally {
    operatorCheckInFlight = false;
  }
}

function showOperatorSignIn() {
  setStatusBanner('operator-auth', {
    text: 'This browser is not signed in to this hub. On this computer run `teharness auth login-url` '
      + '(or open the hub with `teharness app`) and open the address it prints.',
    actionLabel: 'Reload',
    onAction: () => location.reload(),
  });
}

let changeConfirmationPending = false;

function confirmHighImpactChange({ title, warnings, action }) {
  const dialog = typeof $ === 'function' ? $('#change-confirmation') : null;
  if (!dialog || typeof dialog.showModal !== 'function') return Promise.resolve(true);
  if (changeConfirmationPending) return Promise.resolve(false);
  $('#change-confirmation-title').textContent = title;
  $('#change-confirmation-apply').textContent = action;
  $('#change-confirmation-warnings').replaceChildren(...warnings.map((warning) => {
    const item = document.createElement('li');
    item.textContent = warning;
    return item;
  }));
  const opener = document.activeElement;
  changeConfirmationPending = true;
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      changeConfirmationPending = false;
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
      resolve(dialog.returnValue === 'apply');
    }, { once: true });
    dialog.showModal();
  });
}

async function api(path, method = 'GET', body = undefined, headers = {}, options = {}) {
  const confirmation = typeof requestChangeConfirmation === 'function' && typeof confirmHighImpactChange === 'function' && !options?.skipConfirm
    ? requestChangeConfirmation(path, method, body, () => state, confirmHighImpactChange)
    : null;
  if (confirmation) await confirmation;
  const defaultTimeout = typeof DEFAULT_API_TIMEOUT_MS === 'number' ? DEFAULT_API_TIMEOUT_MS : 25000;
  const timeoutMs = Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : defaultTimeout;
  const ctrl = typeof AbortController === 'function' && typeof setTimeout === 'function' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : null;
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } catch (err) {
    if (timedOut || err?.name === 'AbortError') {
      const error = new Error(`Request timed out (${Math.round(timeoutMs / 1000)}s)`);
      error.code = 'timeout';
      error.timedOut = true;
      throw error;
    }
    throw err;
  } finally {
    if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && /^operator_/.test(String(data.error || ''))) showOperatorSignIn();
    const error = new Error(data.message || data.error || `HTTP ${res.status}`);
    error.code = data.error;
    error.status = res.status;
    throw error;
  }
  if (body?.requestId && data.ok !== true) throw new Error('The send receipt could not be read. Retry the same message.');
  if (data.state) {
    applyIncomingState(data.state);
  }
  return data;
}

function buildCollectiveSources() {
  const leads = state?.leads || [];
  const isWorking = (provId) => leads.some((l) => l.provider === provId && l.status === 'working');
  const out = [
    { id: 'antigravity', x: 0.14, y: 0.84, hue: MIND_HUES.antigravity, level: isWorking('antigravity') ? 1 : 0.42 },
    { id: 'codex', x: 0.38, y: 0.90, hue: MIND_HUES.codex, level: isWorking('codex') ? 1 : 0.42 },
    { id: 'grok', x: 0.62, y: 0.90, hue: MIND_HUES.grok, level: isWorking('grok') ? 1 : 0.42 },
    { id: 'claude', x: 0.86, y: 0.84, hue: MIND_HUES.claude, level: isWorking('claude') ? 1 : 0.42 },
  ];
  if (state?.telemetry?.localLlmReachable) {
    out.push({ id: 'local', x: 0.50, y: 0.94, hue: MIND_HUES.local, level: isWorking('teci') ? 1 : 0.45 });
  }
  return out;
}

function ensureCollectiveField() {
  if (collectiveFieldMounted) return;
  const canvas = $('#collective-field-canvas');
  if (!canvas) return;
  collectiveFieldMounted = true;
  try {
    collectiveField = mountCollectiveField(canvas, {
      sources: buildCollectiveSources(),
      focus: { x: 0.5, y: 0.28 },
      spacing: 12,
      wavelength: 0.48,
      dot: 1.2,
      swell: 1.0,
      baseAlpha: 0.14,
      glow: 0.72,
      answer: 0.78,
      fps: 9,
      autoplay: 'always',
      idleLevel: 0.42,
      mode: 'auto',
    });
  } catch {
    collectiveField = null;
  }
}

function syncCollectiveFieldVisibility() {
  if (!collectiveField || typeof collectiveField.freeze !== 'function') return;
  if (document.hidden) {
    clearTimeout(collectiveBlurFreezeTimer);
    collectiveBlurFreezeTimer = null;
    collectiveField.freeze(0);
  } else {
    clearTimeout(collectiveBlurFreezeTimer);
    collectiveBlurFreezeTimer = null;
    collectiveField.freeze(null);
  }
}

function pauseCollectiveFieldForInteraction() {
  // collective-field.js runs at low-CPU 9fps / spacing 12 when active;
  // only freeze when hidden or unfocused >= 30s (never dead while looking at it).
}

function syncCollectiveField() {
  ensureCollectiveField();
  if (!collectiveField || !state) return;
  const leads = state.leads || [];
  const anyWorking = leads.some((l) => l.status === 'working');
  const cKey = `${anyWorking ? 1 : 0}|${state.telemetry?.localLlmReachable ? 1 : 0}|${leads.map((l) => `${l.id}:${l.status}:${(l.messages || []).length}`).join(',')}`;
  if (cKey === renderCache.collective) return;
  renderCache.collective = cKey;
  for (const provId of ['antigravity', 'codex', 'grok', 'claude']) {
    const working = leads.some((l) => l.provider === provId && l.status === 'working');
    collectiveField.setLevel(provId, working ? 1 : 0.42);
  }
  if (state.telemetry?.localLlmReachable) {
    collectiveField.setLevel('local', leads.some((l) => l.provider === 'teci' && l.status === 'working') ? 1 : 0.45);
  }
  // Pulse on newly completed assistant replies or verified contracts
  for (const lead of leads) {
    // The hub sends only the newest messages, so a new reply is recognised by its id, not a count.
    const recent = lead.messages || [];
    let completed = null;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (recent[i].role === 'assistant' && recent[i].text) {
        completed = recent[i].id || String((lead.messagesOmitted || 0) + i);
        break;
      }
    }
    const prev = lastMsgCountsByLead.get(lead.id);
    if (prev !== undefined && completed && completed !== prev) {
      collectiveField.pulse(lead.provider === 'teci' ? 'local' : lead.provider, 0.85);
    }
    lastMsgCountsByLead.set(lead.id, completed);
  }
}

function renderQuorumGlyph(passedCount, totalNodes = 16) {
  const total = 16;
  const lit = Math.max(0, Math.min(total, Math.round((Number(passedCount || 0) / Math.max(1, Number(totalNodes || 16))) * total)));
  let dots = '';
  for (let i = 0; i < total; i++) {
    dots += `<span class="q-dot${i < lit ? ' lit' : ''}"></span>`;
  }
  return `<span class="quorum-glyph" aria-hidden="true">${dots}</span>`;
}

function parseContractQuorum(contract) {
  const checks = Array.isArray(contract?.checks) ? contract.checks : [];
  const p = String(contract?.placement || '');
  const m = p.match(/(\d+)\s*[- ]?(?:node|n)/i);
  const totalNodes = m ? Number(m[1]) : (checks.length || 16);
  const allPass = checks.length ? checks.every((c) => c.pass !== false) : true;
  const passedNodes = allPass ? totalNodes : Math.round((checks.filter((c) => c.pass !== false).length / Math.max(1, checks.length)) * totalNodes);
  return { passedNodes, totalNodes, checks };
}

// Unrelated stream patches retain the same diffs array. Compare the actual content
// once when it changes; separately fetched, identical snapshots reuse the revision.
let lastDiffArray;
let lastDiffContent = '';
let diffRevision = 0;

function diffPaneFingerprint(lead) {
  if (!lead) return '';
  if (lastDiffArray !== lead.diffs) {
    const content = JSON.stringify(lead.diffs || []);
    if (content !== lastDiffContent) {
      lastDiffContent = content;
      diffRevision++;
    }
    lastDiffArray = lead.diffs;
  }
  return JSON.stringify([lead.id, lead.branch, lead.workspace, lead.isGitRepo,
    lead.gitExcludedCredentialsCount, Boolean(lead.prStatus), lead.prStatus?.summary, diffRevision]);
}

function leadQueueSignature(lead) {
  const queue = lead?.queue;
  return queue?.count ? JSON.stringify([queue.count, queue.previews]) : '';
}

function workerPlacementFingerprint(worker) {
  return JSON.stringify([worker.id, worker.name, worker.provider, worker.model, worker.modelLabel,
    worker.accountLabel, worker.failover?.toProvider || null,
    worker.status, worker.placement, worker.preview, worker.nodes,
    worker.computerId, worker.computerName, worker.folder]);
}

function transcriptKey(messages) {
  return JSON.stringify(messages || []);
}

function computeStateFingerprint(st) {
  if (!st) return '';
  const m = st.offloadPolicy?.metrics || {};
  const tx = st.activationLayer || {};
  const t = st.telemetry || {};
  const doc = st.doctor || {};
  const tl = st.telogins || {};
  const queueState = JSON.stringify((st.leads || []).map(l => [l.queue, l.parkedTurns?.[0]?.replyId]));
  const leadsStr = (st.leads || []).map((l) => {
    const msgs = l.messages || [];
    return `${l.id}:${l.workspaceId}:${l.workspace}:${l.name}:${l.provider}:${l.customProviderId || ''}:${l.computerId || ''}:${l.model}:${l.branch}:${l.status}:${l.mode}:${l.effort}:${l.parallelism || 'auto'}:${l.fleetCustomLimit || ''}:${l.fleetModePinned ? 1 : 0}:${l.speedTier || 'standard'}:${l.unread}:${l.offloadPct}:${l.tokensSavedK}:${l.tokensUsed || 0}:${l.cliTokens || 0}:${l.totalTurns || 0}:${JSON.stringify([l.goal || null, l.loop || null])}:${transcriptKey(msgs)}:${(l.workers || []).map(workerPlacementFingerprint).join(',')}:${(l.diffs || []).length}:${(l.asks || []).filter((a) => !a.resolved).length}`;
  }).join(';');
  const unitsStr = (tx.units || []).map((u) => `${u.id}:${u.state}:${u.t_wake}`).join(',');
  const cpStr = (st.customProviders || tl.customProviders || []).map((cp) => `${cp.id}:${cp.enabled ? 1 : 0}:${cp.label}:${cp.model || cp.command || ''}`).join(',');
  const wsStr = JSON.stringify([st.workspaces, st.computers]);
  const prioStr = Array.isArray(st.providerPriority) ? st.providerPriority.join(',') : '';
  const parCapsStr = [st.fleetMode, st.fleetCustomLimit, ...Object.values(st.parallelismLevels || {})].join(',');
  return [
    st.activeLeadId || '',
    queueState,
    JSON.stringify([st.launchStatus, st.launchOverrides, st.maxCpuPercent, st.maxLoadPerCore]),
    (st.sideLeadIds || []).join(','),
    st.sideChatsExplicit ? 1 : 0,
    diffPaneFingerprint(activeLead(st)),
    st.execMode || '',
    st.uiTheme || '',
    prioStr,
    parCapsStr,
    st.autoManageLeads ? 1 : 0,
    st.apiStatus || '',
    st.offloadPolicy?.mode || '',
    m.totalTurns ?? m.totalContracts ?? 0,
    m.offloadedContracts ?? 0,
    m.offloadPct ?? 0,
    m.dollarsSavedToday ?? '',
    m.frontierTokensSavedK ?? 0,
    m.frontierTokensSavedM ?? 0,
    m.quotaMultiplierX ?? 1,
    m.liveTeciHits ?? 0,
    m.fallbackCalls ?? 0,
    m.teciTokensIn ?? m.apiTokensIn ?? 0,
    m.teciTokensOut ?? m.apiTokensOut ?? 0,
    m.cliTokensIn ?? 0,
    m.cliTokensOut ?? 0,
    st.savings?.totalTokens ?? 0,
    tx.preset || '',
    tx.riskContext || '',
    tx.manualOverrideEnabled ? 1 : 0,
    unitsStr,
    t.localLlmReachable ? 1 : 0,
    t.localLlmTempC ?? '',
    t.teciApiReachable ?? '',
    t.teciApiLastLatencyMs ?? '',
    t.byoLocalReachable ? 1 : 0,
    (st.board || []).length,
    doc.enabled === false ? 0 : 1,
    doc.autoHeal ? 1 : 0,
    (doc.activeAlerts || []).length,
    (doc.journal || []).length,
    tl.teciApi?.enabled ? 1 : 0,
    tl.teciApi?.keyConfigured ? 1 : 0,
    tl.byoLocal?.enabled ? 1 : 0,
    tl.connect?.enabled ? 1 : 0,
    (tl.accounts || []).map((a) => JSON.stringify([a.id, a.label, a.enabled, a.isLimited, a.computerId, a.note, a.catalog, a.quotaRemainingPct, a.limitedUntil])).join(','),
    cpStr,
    wsStr,
    computerChoicesKey(st.computers),
    JSON.stringify(st.passkeySharing || null),
    st.actPermission || '',
    st.turnTimeoutSec ?? '',
    doc.policy?.maxTurnTimeoutContinuations ?? '',
    st.automaticComputeManagement !== false,
    st.microVmMode ? 1 : 0,
    JSON.stringify(st.fleetLimits || null),
    leadsStr,
  ].join('|');
}

function syncLeadSelectionInPlace(mainId, sideSet) {
  const sideKey = [...sideSet].join(',');
  if (leadItemElById.size > 0) {
    if (lastHighlightedMainId && lastHighlightedMainId !== mainId) {
      const oldEl = leadItemElById.get(lastHighlightedMainId);
      if (oldEl) {
        oldEl.classList.remove('active');
        const oldPin = oldEl.querySelector('.pin-side-btn');
        if (oldPin) {
          oldPin.classList.remove('hidden');
          const isP = sideSet.has(lastHighlightedMainId);
          oldPin.classList.toggle('pinned', isP);
          oldPin.title = isP ? 'Pinned in Side Chat' : 'Pin to Side Chat';
        }
      }
    }
    const newEl = leadItemElById.get(mainId);
    if (newEl) {
      newEl.classList.add('active');
      const newPin = newEl.querySelector('.pin-side-btn');
      if (newPin) newPin.classList.add('hidden');
      if (lastHighlightedMainId !== mainId && !newEl.closest('.ws-group.is-collapsed') && typeof newEl.scrollIntoView === 'function') {
        newEl.scrollIntoView({ block: 'nearest' });
      }
    }
    if (sideKey !== lastHighlightedSideKey) {
      for (const [id, item] of leadItemElById.entries()) {
        const pinBtn = item.querySelector('.pin-side-btn');
        if (!pinBtn) continue;
        const isMain = id === mainId;
        const isPinned = sideSet.has(id);
        pinBtn.classList.toggle('hidden', isMain);
        pinBtn.classList.toggle('pinned', isPinned);
        pinBtn.title = isPinned ? 'Pinned in Side Chat' : 'Pin to Side Chat';
      }
      lastHighlightedSideKey = sideKey;
    }
    lastHighlightedMainId = mainId || '';
    return;
  }
  const listEl = $('#leads-list');
  if (!listEl) return;
  listEl.querySelectorAll('.lead-item').forEach((item) => {
    const id = item.dataset.leadId;
    const isMain = id === mainId;
    item.classList.toggle('active', isMain);
    const pinBtn = item.querySelector('.pin-side-btn');
    if (pinBtn) {
      const isPinned = sideSet.has(id);
      pinBtn.classList.toggle('hidden', isMain);
      pinBtn.classList.toggle('pinned', isPinned);
      pinBtn.title = isPinned ? 'Pinned in Side Chat' : 'Pin to Side Chat';
    }
  });
  lastHighlightedMainId = mainId || '';
  lastHighlightedSideKey = sideKey;
}

function switchActiveLeadOptimistic(nextLeadId) {
  if (!state || !nextLeadId) return;
  const selection = { leadId: nextLeadId, workspaceId: state.leads?.find(l => l.id === nextLeadId)?.workspaceId };
  diffFileFilter = '';
  pauseCollectiveFieldForInteraction(450);
  if (state.activeLeadId !== nextLeadId) {
    needsView.showDetail(null);
    const wasPinnedSide = sideLeads().some((l) => l.id === nextLeadId);
    state.activeLeadId = nextLeadId;
    selectedDiffIdx = 0;
    selectedWorkerKey = null;
    lastAppliedStateFp = '';
    const sideSet = new Set(sideLeads().map((l) => l.id));
    syncLeadSelectionInPlace(nextLeadId, sideSet);
    renderTopBar();
    renderAskBanner();
    dirtyViews.add('chat');
    dirtyViews.add('workers');
    dirtyViews.add('diffs');
    dirtyViews.add('offload');
    dirtyViews.add('doctor');
    renderViewByName(activeView, false);
    if (wasPinnedSide) {
      renderSideDock();
    } else {
      requestAnimationFrame(() => renderSideDock());
    }
  }
  saveSelection(selection);
}

async function writeSelection(selection, headers) {
  if (!selection.sideLeadIds) {
    try {
      return await api(`/api/leads/${encodeURIComponent(selection.leadId)}/select`, 'POST', { workspaceId: selection.workspaceId }, headers);
    } catch (err) {
      // Older hubs used the settings endpoint for navigation.
      if (![404, 405].includes(err.status) || err.code === 'lead_not_found') throw err;
    }
  }
  return api('/api/settings', 'POST', { activeLeadId: selection.leadId, sideLeadIds: selection.sideLeadIds, workspaceId: selection.workspaceId }, headers);
}

function persistPendingSelections() {
  const selections = [...new Set([recoverMainSelection, recoverSideSelection])].filter(Boolean).sort((a, b) => a.index - b.index);
  try {
    if (selections.length) sessionStorage.setItem('teharness-pending-selection', JSON.stringify(selections));
    else sessionStorage.removeItem('teharness-pending-selection');
  } catch {}
}

function saveSelection(selection, announcement, followHub = false) {
  selection.index = ++selectionIndex;
  selection.followHub = followHub;
  const version = latestHubSnapshot?.snapshotVersion;
  const resumed = Boolean(selection.order);
  if (!selection.order && version) {
    selection.order = { instance: version.instance, base: version.sequence, client: selectionClient, order: selection.index };
  }
  if (selection.leadId) pendingSelection = recoverMainSelection = selection;
  if (selection.sideLeadIds) pendingSideSelection = recoverSideSelection = selection;
  persistPendingSelections();
  // Draw immediately. Send the next action once the hub confirms this one
  // through either HTTP or the shared state stream.
  selectionWrites = selectionWrites.then(async () => {
    const id = newRequestId();
    const streamReceipt = new Promise(resolve => { awaitingSelectionReceipt = { id, resolve }; });
    const headers = { 'x-teharness-selection-id': id };
    const order = selection.order;
    if (order) {
      headers['x-teharness-selection-order'] = [order.instance, order.base, order.client, order.order].join(':');
      if (resumed) headers['x-teharness-selection-recovery'] = '1';
    }
    const response = writeSelection(selection, headers).then(result => ({ superseded: result?.superseded }), error => ({ error }));
    const outcome = await Promise.race([response, streamReceipt]);
    const error = outcome?.error;
    awaitingSelectionReceipt = null;
    // WebKit may reject fetch before pagehide during a reload. A network
    // error leaves delivery uncertain, whereas an HTTP status is definitive.
    if (!error || error.status) {
      if (recoverMainSelection === selection) recoverMainSelection = null;
      if (recoverSideSelection === selection) recoverSideSelection = null;
      persistPendingSelections();
    }
    const ownsMain = pendingSelection === selection;
    const ownsSide = pendingSideSelection === selection;
    if (!ownsMain && !ownsSide) return;
    if (ownsMain) pendingSelection = null;
    if (ownsSide) pendingSideSelection = null;
    if (latestHubSnapshot) displaySnapshot(latestHubSnapshot);
    if (error) showToast(error.message);
    else if (outcome?.superseded && !resumed) showToast('Kept the newer selection');
    else if (announcement && (!selection.leadId || ownsMain) && (!selection.sideLeadIds || ownsSide)) showToast(announcement);
  });
}

// A hidden window (minimized desktop app, background tab) keeps the newest state and draws it
// when it is shown again.
let renderWhenVisible = false;
document.addEventListener('visibilitychange', () => {
  syncCollectiveFieldVisibility();
  if (document.hidden || !renderWhenVisible || !state) return;
  renderWhenVisible = false;
  renderIncomingState(state);
});
window.addEventListener('blur', () => {
  clearTimeout(collectiveBlurFreezeTimer);
  collectiveBlurFreezeTimer = setTimeout(() => {
    if (!document.hasFocus() && collectiveField && typeof collectiveField.freeze === 'function') {
      collectiveField.freeze(0);
    }
  }, 30000);
});
window.addEventListener('focus', () => {
  clearTimeout(collectiveBlurFreezeTimer);
  collectiveBlurFreezeTimer = null;
  if (!document.hidden && collectiveField && typeof collectiveField.freeze === 'function') {
    collectiveField.freeze(null);
  }
});

function applyIncomingState(next) {
  if (awaitingSelectionReceipt && next.selectionReceipt === awaitingSelectionReceipt.id) {
    awaitingSelectionReceipt.resolve(null);
  }
  if (!acceptSnapshot(next.snapshotVersion)) return;
  if (next.uiBuildId) {
    if (knownUiBuildId && knownUiBuildId !== next.uiBuildId) {
      if (typeof scheduleDeferredUiReload === 'function') {
        if (scheduleDeferredUiReload(next.uiBuildId)) return;
      } else {
        location.reload();
        return;
      }
    } else if (!knownUiBuildId) {
      knownUiBuildId = next.uiBuildId;
    }
  }
  const prevTouchReq = Boolean(latestHubSnapshot?.passkeySharing?.touchRequired);
  latestHubSnapshot = next;
  if (next.passkeySharing?.touchRequired && !prevTouchReq) {
    showToast(`◆ ${next.passkeySharing.touchLine || 'Touch your security key to continue'}`);
  }
  if (Array.isArray(restoreSelections) && restoreSelections.length) {
    const saved = restoreSelections;
    restoreSelections = [];
    for (const selection of saved) {
      if (!next.selectionVersions || !selection?.order || selection.order.instance !== next.snapshotVersion?.instance) continue;
      if (selection.leadId && !next.leads.some(lead => lead.id === selection.leadId)) continue;
      if (selection.sideLeadIds && (!Array.isArray(selection.sideLeadIds) || selection.sideLeadIds.some(id => !next.leads.some(lead => lead.id === id)))) continue;
      if (!selection.leadId && !selection.sideLeadIds) continue;
      const followHub = selectionIsSuperseded(selection.order, next.selectionVersions, selection.leadId, selection.sideLeadIds);
      saveSelection(selection, null, followHub);
    }
    persistPendingSelections();
  }
  needsView.update(next);
  displaySnapshot(next);
  renderAway();
}

function displaySnapshot(next) {
  // The stream keeps its own authoritative base for the next diff. Optimistic
  // edits to selection and lead controls must only touch the GUI's copy.
  next = { ...next, leads: next.leads.map((lead) => ({ ...lead })) };
  if (pendingSelection && !pendingSelection.followHub && next.leads.some((lead) => lead.id === pendingSelection.leadId)) {
    next.activeLeadId = pendingSelection.leadId;
  }
  if (pendingSideSelection && !pendingSideSelection.followHub) {
    next.sideLeadIds = pendingSideSelection.sideLeadIds.filter(id => next.leads.some(lead => lead.id === id));
    next.sideChatsExplicit = true;
  }
  const fp = computeStateFingerprint(next);
  if (fp && fp === lastAppliedStateFp && state) {
    state = next;
    return;
  }
  lastAppliedStateFp = fp;
  state = next;
  if (document.hidden) {
    renderWhenVisible = true;
    return;
  }
  renderIncomingState(next);
}

function renderIncomingState(next) {
  if (!savingTheme && ['dark', 'light'].includes(next.uiTheme) && document.documentElement.dataset.teTheme !== next.uiTheme) {
    applyTheme(next.uiTheme);
  }
  if (next.telogins) {
    teloginsData = normalizeTeloginsPayload({
      ...next.telogins,
      apiStatus: next.apiStatus,
      apiClient: next.apiClient,
      connect: next.connect || next.telogins.connect,
      customProviders: next.customProviders || next.telogins.customProviders,
    });
  }
  renderAll();
  syncCollectiveField();
  if (!$('#telogins-backdrop')?.classList.contains('hidden')) {
    renderTeloginsModal();
  }
  if (!$('#settings-backdrop')?.classList.contains('hidden')) {
    renderSettingsComputersList();
    if (typeof syncOpenSettingsModalFields === 'function') syncOpenSettingsModalFields(next);
    void refreshPasskeySharingCard({ force: true });
  }
}

function activeLead(snapshot = state) {
  if (!snapshot?.leads?.length) return null;
  return snapshot.leads.find((l) => l.id === snapshot.activeLeadId) || snapshot.leads[0];
}

function sideLeads() {
  if (!state?.leads?.length) return [];
  const mainId = activeLead()?.id;
  const pinned = (state.sideLeadIds || [])
    .map((id) => state.leads.find((l) => l.id === id))
    .filter((l) => l && l.id !== mainId);
  if (pinned.length) {
    sideExplicitlyCleared = false;
    return pinned.slice(-1);
  }
  if (state.sideChatsExplicit === true || sideExplicitlyCleared) {
    return [];
  }
  if (Array.isArray(state.sideLeadIds) && state.sideLeadIds.length === 0) {
    return [];
  }
  return state.leads.filter((l) => l.id !== mainId).slice(0, 1);
}

function resolveApiStatusInfo() {
  if (state?.execMode === 'preview') {
    return { code: 'preview', label: 'Local Preview', short: 'Local Preview', cls: 'status-local' };
  }
  const raw = state?.apiStatus || teloginsData?.apiStatus || null;
  const mode = typeof raw === 'string'
    ? raw
    : (raw?.mode || raw?.status || (isLiveOrHonestBackend(state) ? 'local-only' : 'free-tier'));
  let norm = String(mode).toLowerCase();
  if (state?.execMode === 'live-cli') {
    if (!hostedWorkerEnabled() && (norm === 'free-tier' || norm === 'hosted-preview' || norm.startsWith('teci-api-'))) {
      norm = 'local-only';
    } else if (norm === 'free-tier' || norm === 'hosted-preview') {
      norm = state.telemetry?.teciApiReachable === true ? 'teci-api-live' : 'teci-api-opt-in';
    }
  }
  if (norm === 'key-required' || state?.teciApiKeyMissing === true) {
    return {
      code: 'key-required',
      label: 'TECI Key Required (0n)',
      short: 'Key Required',
      cls: 'status-warn',
    };
  }
  if (norm === 'invalid-key') {
    return {
      code: 'invalid-key',
      label: 'TECI Invalid Key (0n)',
      short: 'Invalid Key',
      cls: 'status-offline',
    };
  }
  if (norm === 'teci-api-live' || norm === 'hosted-preview') {
    const lat = state?.telemetry?.teciApiLastLatencyMs;
    return {
      code: norm,
      label: lat != null ? `TECI API Live (${Math.round(lat)}ms)` : 'TECI API Live ($0 Preview)',
      short: 'TECI API Live',
      cls: 'status-live',
    };
  }
  if (norm === 'teci-api-opt-in') {
    return { code: 'teci-api-opt-in', label: 'TECI API Opt-In ($0 Preview)', short: 'TECI API ON', cls: 'status-free' };
  }
  if (norm === 'teci-api-unreachable') {
    return { code: 'teci-api-unreachable', label: 'TECI API Unreachable', short: 'TECI API Err', cls: 'status-offline' };
  }
  if (norm.startsWith('byo-local')) {
    return { code: norm, label: 'BYO Local / Ollama', short: 'BYO Local', cls: 'status-free' };
  }
  if (norm === 'local-only' || norm.includes('local')) {
    return { code: 'local-only', label: 'Direct CLIs (Hosted TECI Off)', short: 'Direct CLIs', cls: 'status-local' };
  }
  if (norm.includes('offline') || norm.includes('fallback')) {
    return { code: 'offline-fallback', label: 'Offline Fallback', short: 'Offline Fallback', cls: 'status-offline' };
  }
  return { code: 'free-tier', label: 'Free-Tier API', short: 'Free-Tier API', cls: 'status-free' };
}

function defaultTeloginsAccounts() {
  return [
    { id: 'antigravity', provider: 'antigravity', short: 'AGY', name: 'Antigravity agy', cli: 'agy', detected: true, enabled: true, health: 'ready', detail: 'Local ACP CLI · BYO subscription', profileDir: null },
    { id: 'codex', provider: 'codex', short: 'CDX', name: 'Codex CLI', cli: 'codex', detected: true, enabled: true, health: 'ready', detail: 'Local Codex CLI · BYO subscription', profileDir: null },
    { id: 'claude', provider: 'claude', short: 'CLD', name: 'Claude Code', cli: 'claude', detected: false, enabled: true, health: 'standby', detail: 'Local Claude CLI · BYO subscription', profileDir: null },
    { id: 'grok', provider: 'grok', short: 'GRK', name: 'Grok CLI', cli: 'grok', detected: false, enabled: true, health: 'standby', detail: 'Local Grok CLI · BYO subscription', profileDir: null },
  ];
}

function providerMetaFromId(rawId) {
  const low = String(rawId || '').toLowerCase();
  if (low === 'gemini' || low.includes('gemini-cli')) return { provider: 'gemini', short: 'GEM', name: 'Gemini CLI', cli: 'gemini' };
  if (low.includes('agy') || low.includes('anti') || low.includes('gemini')) return { provider: 'antigravity', short: 'AGY', name: 'Antigravity agy', cli: 'agy' };
  if (low.includes('codex') || low.includes('cdx')) return { provider: 'codex', short: 'CDX', name: 'Codex CLI', cli: 'codex' };
  if (low.includes('claude') || low.includes('cld')) return { provider: 'claude', short: 'CLD', name: 'Claude Code', cli: 'claude' };
  if (low.includes('grok') || low.includes('grk')) return { provider: 'grok', short: 'GRK', name: 'Grok CLI', cli: 'grok' };
  if (low.includes('ollama') || low.includes('oll')) return { provider: 'ollama', short: 'OLL', name: 'BYO Local / Ollama', cli: null };
  return { provider: 'teci', short: low.slice(0, 4).toUpperCase() || 'CLI', name: String(rawId || 'CLI'), cli: low };
}

function normalizeTeloginsPayload(payload) {
  const src = payload?.telogins || payload || {};
  const detectedMap = src.detectedClis || src.clis || {};
  const listRaw = Array.isArray(src.accounts)
    ? src.accounts
    : (Array.isArray(src.providers) ? src.providers : null);

  let accounts = [];
  if (listRaw) {
    accounts = listRaw.map((item, idx) => {
      const meta = providerMetaFromId(item.provider || item.id || item.cliBin || item.cli || item.name);
      const authKind = item.authKind || (meta.provider === 'teci' ? 'byok-api' : 'local-cli');
      const cliName = item.cliBin || item.cli || item.binary || (authKind === 'local-cli' ? meta.cli : null);
      const cliProbe = detectedMap[meta.provider] || (cliName ? detectedMap[cliName] : null);
      const detected = Boolean(
        item.cliDetected ?? item.detected ?? item.installed ?? item.available
        ?? (typeof cliProbe === 'object' ? cliProbe?.installed ?? cliProbe?.detected ?? cliProbe?.available : cliProbe)
      );
      const location = item.cliLocation || (typeof cliProbe === 'object' ? cliProbe?.location : null) || null;
      const rawProv = typeof item.provider === 'string' ? item.provider.trim() : '';
      const normItemProv = rawProv.toLowerCase() === 'agy' ? 'antigravity' : rawProv;
      return {
        id: item.id || meta.provider,
        provider: normItemProv || meta.provider,
        short: item.short || meta.short,
        name: item.label || item.name || meta.name,
        authKind,
        cli: cliName,
        cliLocation: location,
        driverVersion: item.driverVersion || (typeof cliProbe === 'object' ? cliProbe?.version : null) || null,
        driverProtocol: item.driverProtocol || null,
        detected,
        enabled: item.enabled !== false,
        order: Number.isFinite(item.priority) ? item.priority : (Number.isFinite(item.order) ? item.order : idx + 1),
        health: item.health || item.status || (authKind === 'byok-api' ? 'healthy' : (detected ? 'healthy' : 'missing-cli')),
        quotaRemainingPct: item.quotaRemainingPct,
        catalog: item.catalog || null,
        computerId: item.computerId || 'local',
        isLimited: Boolean(item.isLimited),
        limitedResetText: typeof item.limitedResetText === 'string' && item.limitedResetText.trim() ? item.limitedResetText.trim() : null,
        limitedUntil: item.limitedUntil || null,
        limitedReason: item.limitedReason || null,
        profileDir: typeof item.profileDir === 'string' && item.profileDir.trim() ? item.profileDir.trim() : null,
        planType: item.planType || 'free', roleGrant: item.roleGrant || 'both', modelGrants: item.modelGrants || {},
        lastResort: Boolean(item.lastResort), creditsAllowed: Boolean(item.creditsAllowed), quotaWindows: item.quotaWindows || {},
        detail: item.note || (authKind === 'byok-api'
          ? 'Opt-in hosted TECI API ($0 Free Research Preview)'
          : (detected ? `${cliName}${location ? ` · ${location}` : ' detected in PATH'}` : `Install ${cliName} in PATH to activate`)),
      };
    });
    accounts.sort((a, b) => a.order - b.order);
  } else {
    accounts = defaultTeloginsAccounts().map((a, idx) => ({ ...a, authKind: 'local-cli', order: idx + 1 }));
  }

  const teciApi = src.teciApi && typeof src.teciApi === 'object' ? src.teciApi : {};
  const keyObj = src.teciApiKey && typeof src.teciApiKey === 'object' ? src.teciApiKey : {};
  const keyMasked = teciApi.keyMasked || keyObj.masked || src.teciApiKeyMasked || src.apiKeyMasked || null;
  const keyConfigured = Boolean(teciApi.keyConfigured ?? keyObj.configured ?? src.teciApiKeyConfigured ?? src.summary?.hasTeciApiKey ?? keyMasked);
  const teciApiEnabled = Boolean(
    teciApi.enabled ?? keyObj.enabled ?? payload?.apiClient?.teciApiEnabled ?? src.summary?.teciApiEnabled ?? false
  );
  const apiStatus = payload?.apiStatus || src.apiStatus || state?.apiStatus || 'local-only';
  const endpoint = teciApi.url || keyObj.apiUrl || payload?.apiClient?.teciApiUrl || src.apiUrl || '';
  const suggestedUrl = teciApi.suggestedUrl || payload?.apiClient?.suggestedTeciApiUrl || 'https://toolsenabled.ai/api/v1/teci';
  const byoLocal = (src.byoLocal && typeof src.byoLocal === 'object')
    ? src.byoLocal
    : (payload?.byoLocal && typeof payload.byoLocal === 'object'
      ? payload.byoLocal
      : { enabled: false, url: '', model: '', reachable: false });
  const connect = (src.connect && typeof src.connect === 'object')
    ? src.connect
    : (payload?.connect && typeof payload.connect === 'object'
      ? payload.connect
      : (state?.connect && typeof state.connect === 'object'
        ? state.connect
        : { enabled: false, mode: 'self-hosted', relayUrl: '', maxConnections: 6, monthlyPriceUsd: 8 }));

  const customProviders = Array.isArray(src.customProviders)
    ? src.customProviders
    : (Array.isArray(payload?.customProviders) ? payload.customProviders : (Array.isArray(state?.customProviders) ? state.customProviders : []));
  const detectedExtraClis = Array.isArray(src.detectedExtraClis)
    ? src.detectedExtraClis
    : (Array.isArray(payload?.detectedExtraClis) ? payload.detectedExtraClis : []);

  return {
    accounts,
    customProviders,
    detectedExtraClis,
    teciApiEnabled,
    keyConfigured,
    keyMasked,
    keySource: teciApi.keySource || keyObj.source || 'none',
    apiStatus,
    endpoint,
    suggestedUrl,
    byoLocal,
    connect,
    presentedModels: src.presentedModels || payload?.presentedModels || { lead: [], worker: [] },
    storageMode: src.storageMode || 'local permissions',
  };
}

// ---------------------------------------------------------------------------
// Render All Panes (Dirty-Tab Lazy Rendering + Fingerprint Memoization)
// ---------------------------------------------------------------------------
function renderViewByName(view, force = false) {
  if (view === 'chat') renderChatView(force);
  else if (view === 'workers') renderWorkersView(force);
  else if (view === 'diffs') renderDiffsView(force);
  else if (view === 'offload') renderOffloadView(force);
  else if (view === 'doctor') renderDoctorView(force);
  dirtyViews.delete(view);
}

function renderAll() {
  if (!state) return;
  renderLeftRail();
  renderTopBar();
  renderAskBanner();
  renderSideDock();
  dirtyViews.add('chat');
  dirtyViews.add('workers');
  dirtyViews.add('diffs');
  dirtyViews.add('offload');
  dirtyViews.add('doctor');
  renderViewByName(activeView, false);
}

function workspaceBaseName(ws) {
  const cleaned = String(ws || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return 'workspace';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function workspaceCollapseKey(computerId, folder) {
  return computerId + '\0' + folder;
}

function computerChoicesKey(computers) {
  return JSON.stringify((computers || []).map((c) => [c.id, c.name, c.reachable]));
}

function refreshLeadStop(leadId) {
  const lead = state?.leads.find(item => item.id === leadId);
  const pending = pendingLeadSends.has(leadId);
  const parked = state.targetedLeadStop && lead?.status !== 'working' && lead?.parkedTurns?.[0]?.replyId;
  const buttons = [...document.querySelectorAll('[data-stop-side]')].filter(b => b.dataset.stopSide === leadId);
  if (activeLead()?.id === leadId) buttons.push($('#btn-stop-lead'));
  for (const button of buttons) {
    button.classList.toggle('hidden', !lead || (!pending && !parked && lead.status !== 'working'));
    button.disabled = stoppingLeads.has(leadId);
    const label = pending ? 'Stop the prompt being submitted' : parked ? 'Stop waiting turn' : 'Stop running turn';
    button.title = pending || parked ? label : 'Interrupt running turn (/stop)';
    button.setAttribute('aria-label', label);
  }
}

async function interruptLead(leadId) {
  if (!leadId || stoppingLeads.has(leadId)) return;
  const pending = pendingLeadSends.get(leadId);
  const lead = state.leads.find(item => item.id === leadId);
  const replyId = lead?.status === 'working'
    ? lead.messages?.findLast(message => message.role === 'assistant' && message.streaming)?.id
    : lead?.parkedTurns?.[0]?.replyId;
  const guard = pending ? { submittedRequestId: pending.requestId }
    : state.targetedLeadStop && replyId ? { assistantMessageId: replyId } : {};
  if (pendingLeadActions.has(leadId)) showToast('Stop requested');
  stoppingLeads.add(leadId);
  refreshLeadStop(leadId);
  try {
    const res = await runLeadAction(pending?.recipients || [leadId], () => api(`/api/leads/${leadId}/interrupt`, 'POST', guard));
    if (res.stopResult === 'removed_from_queue') showToast('Removed the submitted prompt from the queue');
    else if (res.stopResult === 'not_accepted') showToast('The hub has no accepted prompt to stop');
    else if (res.stopResult === 'already_finished') showToast('This turn is no longer running');
    else showToast(res.interrupted === false ? 'Lead is already idle' : 'Interrupted running turn');
  } catch (err) {
    showToast(err.message);
  } finally {
    stoppingLeads.delete(leadId);
    refreshLeadStop(leadId);
  }
}

function deleteLead(leadId) {
  if (!leadId) return;
  const target = (state?.leads || []).find((l) => l.id === leadId);
  api(`/api/leads/${leadId}`, 'DELETE')
    .then(() => {
      collapsedSideLeads.delete(leadId);
      saveCollapsedSides();
      selectedDiffIdx = 0;
      selectedWorkerKey = null;
      showToast(`Closed "${target?.name || leadId}" — use /resume to restore`);
    })
    .catch((err) => showToast(err.code === 'last_lead_protected' ? 'Cannot close the last remaining lead' : err.message));
}

function forkLead(leadOrId, { name = null, pinToSide = false, upToMessageId = null } = {}) {
  const target = typeof leadOrId === 'string'
    ? (state?.leads || []).find((l) => l.id === leadOrId)
    : (leadOrId || activeLead());
  if (!target?.id) return Promise.resolve(null);
  const choices = launchComputers(target);
  const computerId = choices.find(c => c.id === (target.computerId || 'local'))?.id;
  if (!computerId) { showToast('No worker computers available'); return Promise.resolve(null); }
  const body = {workspaceId: target.workspaceId || undefined, computerId};
  if (name && String(name).trim()) body.name = String(name).trim();
  if (pinToSide) body.pinToSide = true;
  if (upToMessageId) body.upToMessageId = upToMessageId;
  return api(`/api/leads/${target.id}/fork`, 'POST', body)
    .then((res) => {
      if (res?.state) applyIncomingState(res.state);
      if (pinToSide) {
        sideExplicitlyCleared = false;
        setSideOpen(true);
        renderSideDock(true);
      } else {
        selectedDiffIdx = 0;
        selectedWorkerKey = null;
        if (activeView === 'chat') $('#main-input')?.focus();
      }
      const forkedName = res?.lead?.name || `${target.name} (fork)`;
      showToast(`Forked "${target.name}" → "${forkedName}"`);
      return res?.lead || null;
    })
    .catch((err) => {
      showToast(`Fork failed: ${err.message}`);
      return null;
    });
}

function focusSpawnedLead(res, { pinToSide = false, prevActiveId = null } = {}) {
  const lead = res?.lead;
  const pinnedToSide = Boolean(
    pinToSide && lead?.id && (
      Array.isArray(res?.state?.sideLeadIds)
        ? res.state.sideLeadIds.includes(lead.id)
        : (prevActiveId && prevActiveId !== lead.id)
    )
  );
  if (pinnedToSide) {
    pendingSideSelection = null;
  } else {
    pendingSelection = null;
  }
  if (res?.state) applyIncomingState(res.state);
  else if (lead?.id && state) {
    if (!Array.isArray(state.leads)) state.leads = [];
    if (!state.leads.some((l) => l.id === lead.id)) state.leads.push(lead);
    if (pinnedToSide) {
      state.sideLeadIds = [lead.id];
      state.sideChatsExplicit = true;
    } else {
      state.activeLeadId = lead.id;
    }
    renderIncomingState(state);
  }
  closeCompactRail(null);
  switchView('chat');
  if (pinnedToSide) {
    sideExplicitlyCleared = false;
    sideSubTab = 'chats';
    collapsedSideLeads.delete(lead.id);
    setSideOpen(true);
    renderSideDock(true);
    const sideCard = $(`[data-side-lead="${CSS.escape(lead.id)}"]`) || $('#side-chats-stack')?.firstElementChild;
    sideCard?.querySelector('.side-win-input')?.focus();
  } else {
    selectedDiffIdx = 0;
    selectedWorkerKey = null;
    const stream = $('#chat-stream');
    if (stream) stream.scrollTop = stream.scrollHeight;
    $('#main-input')?.focus();
  }
}

function rememberLeadListControl(control) {
  const list = $('#leads-list');
  if (!control || !list.contains(control)) return null;
  // A saved workspace keeps its ID when renamed. A discovered folder has only
  // its computer and path until its first save creates that ID.
  const attributes = control.dataset.editWs ? ['data-edit-ws']
    : control.getAttributeNames().filter(name => name.startsWith('data-') && name !== 'data-edit-ws');
  if (!attributes.length) return null;
  const selector = attributes.map(name => `[${name}="${CSS.escape(control.getAttribute(name))}"]`).join('');
  const leadId = control.closest('[data-lead-id]')?.dataset.leadId;
  return () => {
    const replacement = list.querySelector(selector);
    if (replacement?.getClientRects().length) return replacement;
    const lead = leadItemElById.get(leadId);
    return lead?.getClientRects().length ? lead : $('#lead-search');
  };
}

function leadListTargetExists(target, leads, workspaces) {
  const leadId = target.closest('.lead-item')?.dataset.leadId;
  if (leadId) return leads.some(lead => lead.id === leadId);
  const group = target.closest('.ws-group')?.querySelector('[data-edit-ws]')?.dataset;
  if (!group) return !target.closest('[data-spawn-first-lead]') || !leads.length;
  if (group.editWs) {
    return workspaces.some(w => w.id === group.editWs && (w.path || '') === group.editWsPath && (w.computerId || 'local') === group.editWsComp);
  }
  return leads.some(lead => lead.workspace === group.editWsPath && (lead.computerId || 'local') === group.editWsComp);
}

function renderLeftRail() {
  const leads = (state.leads || []).map(leadWithPendingSettings);
  const mainId = activeLead()?.id;
  const sideSet = new Set(sideLeads().map((l) => l.id));
  const canCloseLead = leads.length > 1;
  const searchNorm = leadSearchQuery.trim().toLowerCase();
  const honest = isLiveOrHonestBackend(state);
  // Structural key EXCLUDES mainId & sideSet so clicking a lead NEVER rebuilds #leads-list!
  const wsMetaKey = JSON.stringify([state.workspaces, tesiWorkspaces, tesiSignInUrl, filesLinked, fileWorkspaceIds]);
  const leadsStructKey = `${canCloseLead}|${honest ? 1 : 0}|${searchNorm}|${wsMetaKey}|${computerChoicesKey(state?.computers || [])}|${[...collapsedWorkspaces].join(',')}|${leads.map((l) => `${l.id}:${l.name}:${l.workspace}:${l.workspaceId || ''}:${l.computerId || ''}:${l.computerName || ''}:${l.isGitRepo ? 1 : 0}:${l.provider}:${l.customProviderId || ''}:${l.model}:${l.modelShort}:${l.branch}:${l.status}:${l.offloadPct}:${l.tokensUsed || l.cliTokens || 0}:${(l.workers || []).length}:${(l.asks || []).some((a) => !a.resolved) ? 1 : 0}`).join('|')}`;

  const rebuildLeads = leadsStructKey !== renderCache.leads;
  // A peer may have removed the exact row or folder being pressed. Let the
  // browser cancel that gesture instead of acting on a stale control.
  if (rebuildLeads && leadListPress && !leadListTargetExists(leadListPress.target, leads, state.workspaces || [])) leadListPress = null;
  if (leadListPress && rebuildLeads) leadListPress.needsRender = true;
  if (rebuildLeads && !leadListPress) {
    renderCache.leads = leadsStructKey;
    const listEl = $('#leads-list');
    const resolveFocus = rememberLeadListControl(document.activeElement);
    const pinSvg = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" stroke-width="1.5"/><line x1="10" y1="2.5" x2="10" y2="13.5" stroke="currentColor" stroke-width="1.5"/></svg>`;
    const folderSvg = `<svg class="ws-folder-icon" width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" stroke="currentColor" stroke-width="1.35"/></svg>`;

    const filteredLeads = searchNorm
      ? leads.filter((lead) => {
          const prov = getProviderDisplayMeta(lead.provider, lead.customProviderId);
          const mInfo = resolveLeadModel(lead);
          const hay = `${lead.name || ''} ${workspaceForLead(state.workspaces || [], lead)?.name || ''} ${lead.workspace || ''} ${lead.branch || ''} ${lead.provider || ''} ${prov.short || ''} ${prov.name || ''} ${mInfo.label || ''} ${mInfo.short || ''}`.toLowerCase();
          return hay.includes(searchNorm);
        })
      : leads;

    const groups = workspaceGroups(state.workspaces || [], filteredLeads, !searchNorm, workspaceBaseName);
    for (const g of groups) {
      g.computerName = g.computerId !== 'local' && computerDisplayNameFor(g.computerId);
    }
    if (!groups.length) {
      if (!leads.length) {
        listEl.innerHTML = `<div class="leads-empty"><span>No active leads yet</span><button type="button" class="btn-primary" data-spawn-first-lead>+ Spawn First Lead</button></div>`;
      } else {
        listEl.innerHTML = `<div class="leads-empty"><span>No leads match "${esc(leadSearchQuery.trim())}"</span><button type="button" class="btn-ghost" data-clear-lead-search>Clear filter</button></div>`;
      }
    } else {
      // Stored path-only preferences predate separate computers. Convert visible
      // groups together, keeping each existing group in its previous state.
      if (!searchNorm) {
        const oldPaths = new Set();
        for (const g of groups) {
          for (const oldKey of [g.workspace, workspaceCollapseKey(g.computerId, g.workspace)]) {
            if (!collapsedWorkspaces.has(oldKey)) continue;
            collapsedWorkspaces.add(g.key);
            oldPaths.add(oldKey);
          }
        }
        for (const path of oldPaths) collapsedWorkspaces.delete(path);
        if (oldPaths.size) saveCollapsedWorkspaces();
      }
      listEl.innerHTML = groups.map((g) => {
        const isCollapsed = !searchNorm && collapsedWorkspaces.has(g.key);
        return `
        <section class="ws-group ${isCollapsed ? 'is-collapsed' : ''}" data-ws-group="${esc(g.key)}">
          <div class="ws-group-head">
            <button type="button" class="ws-group-toggle" data-toggle-ws="${esc(g.key)}" data-ws-computer="${esc(g.computerId)}" aria-expanded="${!isCollapsed}" title="${esc(g.workspace)}${g.computerName ? ` (@${g.computerName})` : ''} — click to ${isCollapsed ? 'expand' : 'collapse'}">
              <span class="ws-chevron" aria-hidden="true">${isCollapsed ? '▸' : '▾'}</span>
              ${folderSvg}
              <span class="ws-group-name">${esc(g.label)}</span>
              ${g.computerName ? `<span class="ws-computer-chip" title="Host computer: ${esc(g.computerName)}">@${esc(g.computerName)}</span>` : ''}
              ${g.isGitRepo ? '<span class="ws-git-chip">Git</span>' : ''}
              <span class="ws-group-count">${g.leads.length}</span>
            </button>
            <span class="ws-head-actions">
              <button type="button" class="ws-edit-btn" data-edit-ws="${esc(g.id)}" data-edit-ws-path="${esc(g.workspace)}" data-edit-ws-comp="${esc(g.computerId)}" title="Edit workspace &amp; allowed worker computers" aria-label="Edit workspace ${esc(g.label)}">⚙</button>
              <button type="button" class="ws-add-btn" data-spawn-ws="${esc(g.workspace)}" data-spawn-ws-id="${esc(g.id)}" data-spawn-comp="${esc(g.computerId)}" title="Spawn lead in ${esc(g.workspace)}" aria-label="Spawn lead in ${esc(g.label)}">+</button>
            </span>
          </div>
          <div class="ws-group-leads">
            ${g.leads.map((lead) => {
              const prov = getProviderDisplayMeta(lead.provider, lead.customProviderId);
              const mInfo = resolveLeadModel(lead);
              const hasAsk = (lead.asks || []).some((a) => !a.resolved);
              const isFailed = lead.status === 'failed' || lead.status === 'error';
              const reachW = activeReachWorkerWeb(lead);
              const dotCls = hasAsk ? 'dot-ask' : (isFailed ? 'dot-failed' : ((lead.status === 'working' || reachW) ? 'dot-working' : 'dot-ready'));
              const isPinned = sideSet.has(lead.id);
              const isMain = lead.id === mainId;
              const wCount = (lead.workers || []).length;
              const realTok = Number(lead.tokensUsed || lead.cliTokens || 0);
              const miniStat = realTok > 0
                ? `${fmtTok(realTok)}`
                : (honest ? `${lead.totalTurns ?? 0}t` : `${lead.offloadPct ?? 0}%`);
              const compLabel = (lead.computerId && lead.computerId !== 'local')
                ? computerDisplayNameFor(lead.computerId, lead.computerName)
                : '';
              const rowFleetLabel = getParallelismLabel(getLeadFleetMode(lead), getLeadFleetCustomLimit(lead));
              const rowTip = `${lead.name} · ${mInfo.label} · Fleet ${rowFleetLabel} · ${lead.branch || 'main'} · ${wCount}w${compLabel ? ` · @${compLabel}` : ''}${realTok > 0 ? ` · ${fmtTok(realTok)} tok` : ''}`;
              return `
                <div class="lead-item prov-${esc(lead.provider)} ${isMain ? 'active' : ''}" data-lead-id="${esc(lead.id)}" role="button" tabindex="0" title="${esc(rowTip)}">
                  <div class="lead-item-top">
                    <span class="lead-dot prov-${esc(lead.provider)} ${dotCls}"></span>
                    <span class="lead-name">${esc(lead.name)}</span>
                    ${compLabel ? `<span class="lead-computer-pill" title="Host computer: ${esc(compLabel)}">@${esc(compLabel)}</span>` : ''}
                    <span class="lead-hover-actions">
                      ${lead.status === 'working' ? `<button type="button" class="lead-quick-stop" data-quick-stop="${esc(lead.id)}" title="Stop running lead" aria-label="Stop running lead">■</button>` : ''}
                      <button type="button" class="pin-side-btn ${isPinned ? 'pinned' : ''} ${isMain ? 'hidden' : ''}" data-pin-lead="${esc(lead.id)}" title="${isPinned ? 'Pinned in Side Chats' : 'Pin to Side Chats'}">${pinSvg}</button>
                      ${canCloseLead ? `<button type="button" class="close-lead-btn lead-delete-btn" data-delete-lead="${esc(lead.id)}" title="Close lead" aria-label="Close ${esc(lead.name)}">✕</button>` : ''}
                    </span>
                  </div>
                  <div class="lead-item-bot">
                    <span class="lead-bot-left">
                      <span class="prov-pill prov-${esc(lead.provider)}">${esc(prov.short)}</span>
                      <span class="lead-model-badge">${esc(mInfo.short)}</span>
                    </span>
                    <span class="lead-stat-mini" title="${wCount} workers · ${lead.offloadPct ?? 0}% offloaded">${esc(miniStat)}</span>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </section>
      `;
      }).join('');
    }
    const catalogItems = tesiWorkspaces.filter(ws => !searchNorm || ws.name.toLowerCase().includes(searchNorm));
    if (tesiSignInUrl && !searchNorm) listEl.insertAdjacentHTML('afterbegin',
      `<a class="ws-group-toggle" href="${esc(tesiSignInUrl)}" target="_blank" rel="noopener noreferrer">Sign in to TECI workspaces</a>`);
    if (filesLinked && !searchNorm) listEl.insertAdjacentHTML('afterbegin',
      '<button type="button" class="ws-group-toggle" data-workspace-files="">Workspace files</button>');
    if (catalogItems.length) {
      const rows = catalogItems.map(ws => {
        const url = tesiWorkspaceUrl(ws);
        const label = esc(ws.name);
        return `<section class="ws-group"><div class="ws-group-head">
          ${url ? `<a class="ws-group-toggle" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${folderSvg} ${label}</a>`
            : `<button class="ws-group-toggle" data-tesi-workspace="${esc(ws.id)}">${folderSvg} ${label}</button>`}
          ${fileWorkspaceIds.includes(ws.id) ? `<button type="button" data-workspace-files="${esc(ws.id)}" aria-label="Files for ${label}">Files</button>` : ''}
          <button type="button" class="ws-edit-btn" data-tesi-workspace="${esc(ws.id)}" aria-label="View folders and access for ${label}">ⓘ</button>
        </div></section>`;
      }).join('');
      listEl.insertAdjacentHTML('afterbegin', rows);
    }
    leadItemElById.clear();
    listEl.querySelectorAll('.lead-item').forEach((item) => {
      if (item.dataset.leadId) leadItemElById.set(item.dataset.leadId, item);
    });
    resolveFocus?.()?.focus({ preventScroll: true });
    lastHighlightedMainId = mainId || '';
    lastHighlightedSideKey = [...sideSet].join(',');
  } else {
    syncLeadSelectionInPlace(mainId, sideSet);
  }

  // Unified Collective Card: Mind-Hue Subscription Dots (real usable quota & availability)
  const detectedMap = state.telogins?.detectedClis || {};
  const byoOn = Boolean(state.telogins?.byoLocal?.enabled);
  const subs = Object.values(state.providers || {}).filter((p) => p.id !== 'ollama');
  const subsKey = `${honest ? 1 : 0}|${byoOn ? 1 : 0}|${subs.map((p) => `${p.id}:${p.quotaRemainingPct}:${p.connected ? 1 : 0}:${detectedMap[p.id]?.installed ? 1 : 0}`).join('|')}`;
  if (subsKey !== renderCache.subs) {
    renderCache.subs = subsKey;
    const stripEl = $('#subs-strip');
    stripEl.innerHTML = subs.map((p) => {
      const det = detectedMap[p.id];
      const isOllama = p.id === 'ollama';
      const hasQuota = typeof p.quotaRemainingPct === 'number' && Number.isFinite(p.quotaRemainingPct);
      const qPct = hasQuota ? Math.max(0, Math.min(100, Math.round(p.quotaRemainingPct))) : null;
      const isReady = honest
        ? (isOllama ? byoOn : Boolean(p.connected !== false && (det ? det.installed : true) && (qPct === null || qPct > 0)))
        : true;
      const qSuffix = qPct !== null
        ? `${qPct}% usable${det?.version ? ` · v${det.version}` : ''}`
        : (det?.installed ? `detected${det.version ? ` v${det.version}` : ''}` : 'click to manage Local TELogins');
      const tip = honest
        ? (isOllama
          ? (byoOn ? `BYO Local/Ollama configured (${state.telogins?.byoLocal?.url || ''})` : 'BYO Local/Ollama: OFF (optional) — click to configure')
          : `${p.name}: ${qSuffix} — click to manage Local TELogins`)
        : `${p.name}: ${qPct ?? 100}% remaining — click to manage Local TELogins`;
      return `
        <div class="sub-mini prov-${esc(p.id)} ${isReady ? '' : 'is-off'}" role="button" tabindex="0" title="${esc(tip)}">
          <span class="sub-mini-dot" aria-hidden="true"></span>
          <span class="sub-mini-lbl">${esc(p.short)}</span>
        </div>
      `;
    }).join('');
    stripEl.querySelectorAll('.sub-mini').forEach((el) => {
      el.addEventListener('click', openTeloginsModal);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openTeloginsModal();
        }
      });
    });
  }

  // Unified Collective Card: 100% Real Measured Savings Telemetry (zero fake seeds)
  const m = state.offloadPolicy?.metrics || {};
  const t = state.telemetry || {};
  const apiInfo = resolveApiStatusInfo();
  const teciOn = hostedWorkerEnabled();
  const savedUsd = Number(state.savings?.savedUsd ?? m.dollarsSavedToday ?? 0);
  const totalTurns = Number(m.totalContracts ?? m.totalTurns ?? 0);
  const useToday = state.execMode === 'live-cli' && typeof m.todayQuotaSavedPct === 'number';
  const offloadPct = Math.max(
    0,
    Number(useToday ? m.todayQuotaSavedPct : (m.offloadPct ?? 0)),
  );
  const savedTokRaw = useToday && typeof m.todayTeciTokens === 'number'
    ? Math.max(0, Math.round(Number(m.todayTeciTokens) || 0))
    : getSavedTokensRaw(m);
  const savedTokStr = useToday && typeof m.todayTeciTokens === 'number'
    ? (savedTokRaw <= 0 ? '0 tok' : `${fmtTok(savedTokRaw)} tok`)
    : formatSavedTokens(m);
  const reachMultStr = formatQuotaMultiplier(
    useToday && typeof m.todayQuotaMultiplierX === 'number'
      ? { quotaMultiplierX: m.todayQuotaMultiplierX }
      : m,
  );
  const liveHits = Number(m.liveTeciHits ?? 0);
  const fallbackCalls = Number(m.fallbackCalls ?? 0);
  const totalApiTok = Math.max(
    Number(m.teciTokensIn ?? 0) + Number(m.teciTokensOut ?? 0),
    Number(state.savings?.apiTokensIn ?? m.apiTokensIn ?? 0) + Number(state.savings?.apiTokensOut ?? m.apiTokensOut ?? 0),
  );
  const metricsCliTok = Number(state.savings?.cliTokensIn ?? m.cliTokensIn ?? 0) + Number(state.savings?.cliTokensOut ?? m.cliTokensOut ?? 0);
  const leadsCliTok = (state.leads || []).reduce((acc, l) => acc + Number(l.tokensUsed || l.cliTokens || 0), 0);
  const totalCliTok = Math.max(metricsCliTok, leadsCliTok);
  const tokSum = Math.max(Number(state.savings?.totalTokens || 0), totalCliTok + totalApiTok);
  const latMs = t.teciApiLastLatencyMs ?? m.lastApiLatencyMs ?? null;

  const metricsKey = `${honest ? 1 : 0}|${savedUsd}|${totalTurns}|${offloadPct}|${savedTokRaw}|${tokSum}|${reachMultStr}|${liveHits}|${fallbackCalls}|${apiInfo.short}|${teciOn ? 1 : 0}|${byoOn ? 1 : 0}|${t.localLlmReachable ? 1 : 0}|${t.localLlmSeats ?? ''}|${t.localLlmTempC ?? ''}|${t.teciApiReachable ?? ''}|${latMs ?? ''}|${t.byoLocalReachable ? 1 : 0}`;
  if (metricsKey !== renderCache.metrics) {
    renderCache.metrics = metricsKey;
    $('#quota-dollars').textContent = formatSavedUsd(savedUsd);
    $('#quota-sub').textContent = savedTokRaw > 0
      ? `${offloadPct}% · ${savedTokStr}`
      : (tokSum > 0 ? `${offloadPct}% · ${fmtTok(tokSum)} tok` : `${offloadPct}% · 0 tok`);
    $('#quota-mult').textContent = `${reachMultStr} reach`;
    $('#quota-bar').style.width = `${Math.min(100, offloadPct)}%`;
    const apiFoot = $('#rail-api-status');
    if (apiFoot) apiFoot.textContent = apiInfo.short;
    const quotaCard = $('#quota-card');
    if (quotaCard) {
      const todayOff = typeof m.todayOffloadedContracts === 'number' ? m.todayOffloadedContracts : (m.offloadedContracts ?? 0);
      const todayTot = typeof m.todayTotalContracts === 'number' ? m.todayTotalContracts : (m.totalContracts ?? 0);
      const spentUsd = Math.max(Number(m.todayFrontierUsdSpent) || 0, Number(m.todayCliStreamUsd) || 0);
      const assistCnt = Number(m.todayAssistCalls ?? m.assistCalls ?? 0);
      quotaCard.title = teciOn
        ? `${apiInfo.label} · Today: ${formatSavedUsd(savedUsd)} saved vs ${formatSavedUsd(spentUsd)} frontier (${offloadPct}% quota) · ${todayOff}/${todayTot} calls offloaded${assistCnt > 0 ? ` (${assistCnt} assist)` : ''} · ${liveHits} hit${liveHits === 1 ? '' : 's'} / ${fallbackCalls} fallback`
        : (state.execMode === 'preview' ? 'Local Preview · Inspect routing and local hysteresis' : 'Inspect routing and local hysteresis');
    }
    $('#gpu-live-dot').textContent = state.execMode === 'preview' ? 'Simulation only' : t.localLlmReachable
      ? `${t.localLlmSeats} seats · ${t.localLlmTempC}°C`
      : (teciOn
        ? (latMs != null ? `${Math.round(latMs)}ms · Measured live` : 'Measured live')
        : (byoOn ? (t.byoLocalReachable ? 'BYO Live' : 'Measured live') : 'Measured live'));
  }
}

function setSideOpen(next) {
  sideOpen = Boolean(next);
  if (!compactViewport.matches) {
    desktopSideOpen = sideOpen;
    try { localStorage.setItem(STORAGE_KEYS.sideOpen, desktopSideOpen ? '1' : '0'); } catch {}
  }
  renderTopBar();
  if (compactViewport.matches) {
    if (sideOpen) closeCompactRail(null);
    const target = sideOpen ? (sideSubTab === 'board' ? '#side-tab-board' : '#side-tab-chats') : '#btn-toggle-side';
    $(target)?.focus();
  }
}

function selectSideLeads(ids, announcement, openPane = false) {
  sideExplicitlyCleared = ids.length === 0;
  state.sideLeadIds = ids;
  lastAppliedStateFp = '';
  if (openPane) setSideOpen(true);
  else renderTopBar();
  renderLeftRail();
  renderSideDock();
  saveSelection({ sideLeadIds: ids }, announcement);
}

function toggleSidePane() {
  setSideOpen(!sideOpen);
}

function renderTopBar() {
  const lead = leadWithPendingSettings(activeLead());
  $('#rename-lead').hidden = !lead;
  const doc = state.doctor || {};
  const openN = Array.isArray(doc.activeAlerts) ? doc.activeAlerts.length : 0;
  const docBadgeTxt = doc.enabled === false ? 'OFF' : openN > 0 ? String(openN) : 'OK';
  const sCount = sideLeads().length;
  if (!lead) {
    const emptyKey = `__empty__|${state.execMode}|${docBadgeTxt}|${sCount}|${sideOpen ? 1 : 0}`;
    if (emptyKey === renderCache.topbar) return;
    renderCache.topbar = emptyKey;
    const pill = $('#stage-provider-badge');
    if (pill) { pill.textContent = 'TE'; pill.className = 'prov-pill'; }
    const titleEl = $('#stage-lead-title');
    if (titleEl) { titleEl.textContent = 'No active lead'; titleEl.title = 'Spawn a lead to begin'; }
    const execPill = $('#exec-mode-pill');
    if (execPill) {
      const isLive = state.execMode === 'live-cli';
      execPill.classList.remove('hidden');
      execPill.classList.toggle('is-live', isLive);
      execPill.textContent = isLive ? '● Live CLI' : '○ Preview';
    }
    const branchEl = $('#stage-branch');
    if (branchEl) { branchEl.textContent = '—'; branchEl.title = 'No active branch'; }
    const savedEl = $('#stage-saved');
    if (savedEl) { savedEl.textContent = '0 turns'; savedEl.title = 'Spawn a lead to track turns'; }
    const wCnt = $('#tab-workers-cnt'); if (wCnt) wCnt.textContent = '0';
    const dCnt = $('#tab-diffs-cnt'); if (dCnt) dCnt.textContent = '0';
    const docBadge = $('#tab-doctor-badge'); if (docBadge) docBadge.textContent = docBadgeTxt;
    const forkBtn = $('#btn-fork-lead'); if (forkBtn) forkBtn.disabled = true;
    const sendBtn = $('#main-send-btn'); if (sendBtn) sendBtn.disabled = true;
    const stopBtn = $('#btn-stop-lead'); if (stopBtn) stopBtn.classList.add('hidden');
    const inp = $('#main-input'); if (inp) inp.placeholder = 'Spawn your first lead to start chatting…';
    const sideBadge = $('#side-count-badge'); if (sideBadge) sideBadge.textContent = String(sCount);
    const sideDot = $('#side-active-dot'); if (sideDot) sideDot.classList.toggle('hidden', sCount === 0);
    $('#btn-toggle-side')?.classList.toggle('active', sideOpen);
    $('#btn-toggle-side')?.setAttribute('aria-expanded', String(sideOpen));
    $('#studio')?.classList.toggle('side-collapsed', !sideOpen);
    const sideDockEl = $('#side-dock'); if (sideDockEl) sideDockEl.inert = !sideOpen;
    $('#studio')?.classList.toggle('mobile-dock-open', compactViewport.matches && sideOpen);
    return;
  }
  refreshLeadStop(lead.id);
  const forkBtn = $('#btn-fork-lead'); if (forkBtn) forkBtn.disabled = false;
  const sendBtn = $('#main-send-btn'); if (sendBtn) sendBtn.disabled = false;
  const input = $('#main-input');
  if (input.dataset.draftKey !== 'lead:' + lead.id) {
    bindDraft(input, 'lead:' + lead.id);
    resumedBroadcastDraftKey = draftRequests.get(input.dataset.draftKey)?.path === '/api/broadcast'
      ? input.dataset.draftKey : null;
    closeSlashPopover();
    updateBroadcastUi();
  }
  const prov = getProviderDisplayMeta(lead.provider, lead.customProviderId);
  const mInfo = resolveLeadModel(lead);
  const honest = isLiveOrHonestBackend(state);
  const tx = state.activationLayer || {};
  const txPreset = tx.preset || 'auto';
  const awakeN = tx.awakeCount ?? (tx.units || []).filter((u) => u.state === 'AWAKE').length;
  const totalN = (tx.units || []).length || 6;
  const realTok = Number(lead.tokensUsed || lead.cliTokens || 0);
  const cpKey = getCustomProviders().map((c) => `${c.id}:${c.enabled ? 1 : 0}:${c.label}`).join(',');
  const prioKey = Array.isArray(state.providerPriority) ? state.providerPriority.join(',') : '';
  const parCapsKey = [state.fleetMode, state.fleetCustomLimit, state.teciNodes, state.teciNodesSaved, state.teciApiActive, state.teciApiEnabled, pendingTeciNodesWeb?.size, ...Object.values(state.parallelismLevels || {})].join(',');
  const leadParallel = getLeadFleetMode(lead);
  const leadFleetCustom = getLeadFleetCustomLimit(lead);
  const settings = messageSettings(lead);
  const supportedSpeeds = Array.isArray(mInfo.speeds) ? mInfo.speeds : [];
  const effTier = settings.speedTier;

  const tbKey = `${lead.id}|${lead.name}|${lead.provider}|${lead.customProviderId || ''}|${mInfo.id}|${supportedSpeeds.join(',')}|${lead.branch}|${settings.mode}|${settings.effort}|${leadParallel}|${leadFleetCustom || ''}|${effTier}|${parCapsKey}|${lead.status}|${lead.offloadPct}|${lead.tokensSavedK}|${lead.totalTurns || 0}|${realTok}|${(lead.workers || []).length}|${(lead.diffs || []).length}|${state.execMode}|${state.autoManageLeads ? 1 : 0}|${docBadgeTxt}|${sCount}|${sideOpen ? 1 : 0}|${txPreset}|${awakeN}/${totalN}|${honest ? 1 : 0}|${cpKey}|${prioKey}`;
  if (tbKey === renderCache.topbar) return;
  renderCache.topbar = tbKey;

  const pill = $('#stage-provider-badge');
  pill.textContent = prov.short;
  pill.className = `prov-pill prov-${lead.provider}`;

  const titleEl = $('#stage-lead-title');
  titleEl.textContent = lead.name;
  titleEl.title = lead.name;

  const execPill = $('#exec-mode-pill');
  if (execPill) {
    const isLive = state.execMode === 'live-cli';
    execPill.classList.remove('hidden');
    execPill.classList.toggle('is-live', isLive);
    execPill.textContent = isLive ? '● Live CLI' : '○ Preview';
    execPill.title = isLive
      ? 'Live CLI execution active — click to switch to Preview (Alt+E)'
      : 'Preview dry-run mode — click to switch to Live CLI (Alt+E)';
  }
  const composerEl = $('#main-composer');
  if (composerEl) {
    composerEl.className = `composer-box prov-${lead.provider || 'antigravity'}`;
    composerEl.classList.toggle('is-broadcast', isBroadcastComposer());
  }

  const branchEl = $('#stage-branch');
  branchEl.textContent = lead.branch;
  branchEl.title = `${lead.branch} — click to copy branch name`;

  const modelSel = $('#ctrl-model');
  if (modelSel) {
    const selVal = getLeadModelSelectValue(lead);
    const provKeys = Object.keys(state.providers || {}).join(',');
    const optsKey = `${provKeys}|${cpKey}|${prioKey}`;
    if (optsKey !== lastModelOptsKey || (selVal && !knownModelOptionVals.has(selVal))) {
      lastModelOptsKey = optsKey;
      modelSel.innerHTML = buildGroupedModelOptionsHtml(lead);
      knownModelOptionVals = new Set([...modelSel.options].map((o) => o.value));
    }
    if (selVal && modelSel.value !== selVal) modelSel.value = selVal;
    modelSel.title = `Active: ${prov.name} · ${mInfo.label} — switch vendor or model mid-chat (Alt+M)`;
  }

  const savedEl = $('#stage-saved');
  const stageReachW = lead.status !== 'working' ? activeReachWorkerWeb(lead) : null;
  if (stageReachW) {
    const rHost = stageReachW.computerName || computerDisplayNameFor(stageReachW.computerId) || 'workstation';
    const rDetail = stageReachW.status === 'waiting-for-resources'
      ? `Reaching ${rHost} (waiting for capacity)…`
      : `Reaching ${rHost}…`;
    savedEl.textContent = rDetail;
    savedEl.title = stageReachW.statusLine || `Cross-computer reach step running on ${rHost}`;
  } else if (realTok > 0) {
    const lt = lead.totalTurns ?? 0;
    const lo = lead.offloadPct ?? 0;
    savedEl.textContent = lo > 0
      ? `${lt} turn${lt === 1 ? '' : 's'} · ${fmtTok(realTok)} tok · ${lo}%`
      : `${lt} turn${lt === 1 ? '' : 's'} · ${fmtTok(realTok)} tok`;
    savedEl.title = `${lt} turns · ${realTok.toLocaleString()} tokens used on this lead · ${lo}% offloaded`;
  } else if (honest) {
    const lt = lead.totalTurns ?? 0;
    const lo = lead.offloadPct ?? 0;
    savedEl.textContent = `${lt} turn${lt === 1 ? '' : 's'} · ${lo}% offloaded`;
    savedEl.title = `${lt} real turns on this lead · ${lo}% confirmed offloaded`;
  } else {
    const lo = Number(lead.offloadPct ?? 0);
    const savedStr = formatSavedTokens({ frontierTokensSavedK: lead.tokensSavedK ?? 0 });
    savedEl.textContent = `${lo}% · ${lead.tokensSavedK ? `-${savedStr}` : '0 tok'}`;
    savedEl.title = `${lo}% offloaded (${savedStr} frontier tokens saved)`;
  }

  $('#tab-workers-cnt').textContent = String((lead.workers || []).length);
  $('#tab-diffs-cnt').textContent = String((lead.diffs || []).length);
  const docBadge = $('#tab-doctor-badge');
  if (docBadge) docBadge.textContent = docBadgeTxt;

  const sideBadge = $('#side-count-badge');
  if (sideBadge) sideBadge.textContent = String(sCount);
  const sideDot = $('#side-active-dot');
  if (sideDot) sideDot.classList.toggle('hidden', sCount === 0);
  $('#btn-toggle-side').classList.toggle('active', sideOpen);
  $('#btn-toggle-side').setAttribute('aria-expanded', String(sideOpen));
  $('#studio').classList.toggle('side-collapsed', !sideOpen);
  $('#side-dock').inert = !sideOpen;
  $('#studio').classList.toggle('mobile-dock-open', compactViewport.matches && sideOpen);

  if (!cachedMiniSegBtns) cachedMiniSegBtns = [...document.querySelectorAll('.mini-seg-btn')];
  for (const b of cachedMiniSegBtns) {
    b.classList.toggle('active', b.dataset.mode === settings.mode);
  }
  const modelEfforts = getLeadEfforts(lead);
  const effCtrl = $('#effort-ctrl');
  const effSel = $('#ctrl-effort');
  const effDisp = $('#effort-display');
  if (effCtrl) {
    const hasEfforts = modelEfforts.length > 0;
    effCtrl.classList.toggle('hidden', !hasEfforts);
    if (hasEfforts) {
      const effKey = modelEfforts.join(',');
      if (effSel && effSel.dataset.effKey !== effKey) {
        const labelMap = Object.fromEntries(EFFORT_LEVELS);
        effSel.innerHTML = modelEfforts.map((k) => `<option value="${esc(k)}">${esc(labelMap[k] || k)}</option>`).join('');
        effSel.dataset.effKey = effKey;
      }
      const effVal = settings.effort;
      if (effSel) effSel.value = effVal;
      if (effDisp) effDisp.textContent = (EFFORT_LEVELS.find(([k]) => k === effVal)?.[1]) || effVal;
      effCtrl.title = `Reasoning effort (${modelEfforts.join(' · ')}) — matches ${mInfo.label} offerings`;
    }
  }

  const parSel = $('#ctrl-parallel');
  if (parSel) parSel.value = leadParallel;
  const parDisp = $('#parallel-display');
  if (parDisp) parDisp.textContent = getParallelismLabel(leadParallel, leadFleetCustom);
  const parCtrl = $('#parallel-ctrl');
  if (parCtrl) {
    parCtrl.title = getFleetTooltip(leadParallel, leadFleetCustom);
  }

  const tierCtrl = $('#speed-tier-ctrl');
  const tierSel = $('#ctrl-speed-tier');
  const tierDisp = $('#speed-tier-display');
  const tierNoteEl = $('#speed-tier-note');
  if (tierCtrl) {
    const hasSpeeds = supportedSpeeds.length > 0;
    tierCtrl.classList.toggle('hidden', !hasSpeeds);
    tierCtrl.classList.toggle('is-fast-active', hasSpeeds && effTier !== 'standard');
    if (tierSel) {
      for (const option of tierSel.options) {
        option.disabled = option.value !== 'standard' && !supportedSpeeds.includes(option.value);
      }
      tierSel.value = effTier;
    }
    if (tierDisp) tierDisp.textContent = SPEED_TIER_LABELS[effTier] || effTier;
    const activeNote = hasSpeeds && effTier !== 'standard'
      ? (state.speedNotes?.[lead.provider]?.[effTier] || '')
      : '';
    const firstFastNote = hasSpeeds
      ? (state.speedNotes?.[lead.provider]?.[supportedSpeeds[0]] || '')
      : '';
    tierCtrl.title = activeNote || firstFastNote || `Provider speed tier (${['standard', ...supportedSpeeds].join(' / ')})`;
    if (tierNoteEl) {
      if (activeNote) {
        tierNoteEl.textContent = `▲ ${activeNote}`;
        tierNoteEl.classList.remove('hidden');
      } else {
        tierNoteEl.textContent = '';
        tierNoteEl.classList.add('hidden');
      }
    }
  }
  const teciCtrl = $('#teci-nodes-ctrl');
  const teciDisp = $('#teci-nodes-display');
  const teciPrev = $('#btn-teci-nodes-prev');
  const teciNext = $('#btn-teci-nodes-next');
  if (teciCtrl && teciDisp) {
    const teciOnNow = isTeciApiActiveWeb();
    const effN = displayedTeciNodesWeb();
    const savedN = savedTeciNodesWeb();
    teciDisp.textContent = `${effN}n`;
    teciCtrl.classList.toggle('is-muted', !teciOnNow);
    if (teciPrev) teciPrev.disabled = !teciOnNow || effN <= 1;
    if (teciNext) teciNext.disabled = !teciOnNow || effN >= 256;
    teciCtrl.title = teciOnNow
      ? `Global TECI max concurrent nodes: ${effN}n (TECI agents only · never caps frontier agents)`
      : `Global TECI max: 0n (TECI API is OFF · saved preference ${savedN}n — enable TECI API in Offload or Settings)`;
  }
  const chip = $('#ctrl-offload-chip');
  chip.textContent = `t(x): ${txPreset} · ${awakeN}/${totalN}`;
  chip.title = `TECI t(x) preset: ${txPreset} (${awakeN}/${totalN} units awake) — click to configure`;
}

function getBroadcastTargetIds() {
  const ids = [];
  const main = activeLead();
  if (main?.id) ids.push(main.id);
  for (const sl of sideLeads().slice(0, 2)) {
    if (sl?.id && !ids.includes(sl.id)) ids.push(sl.id);
  }
  return ids;
}

function isBroadcastComposer() {
  return broadcastMode || resumedBroadcastDraftKey !== null;
}

function updateBroadcastUi() {
  const comparing = isBroadcastComposer();
  const inp = $('#main-input');
  const request = draftRequests.get(inp?.dataset.draftKey);
  const savedTargets = request?.path === '/api/broadcast' && request.value === inp.value
    ? request.body.leadIds : undefined;
  const targets = savedTargets ?? getBroadcastTargetIds();
  const btn = $('#btn-broadcast-mode');
  const box = $('#main-composer');
  const sendBtn = $('#main-send-btn');
  if (btn) {
    btn.classList.toggle('active', comparing);
    btn.setAttribute('aria-pressed', String(comparing));
    btn.textContent = comparing ? `${targets.length} Leads` : 'Broadcast';
    btn.title = comparing
      ? `Broadcast Compare ON (${targets.length} leads side-by-side) — click or Alt+B to turn off`
      : 'Toggle Compare / Broadcast Mode across Main + Side Leads (Alt+B)';
  }
  if (box) box.classList.toggle('is-broadcast', comparing);
  if (sendBtn) {
    sendBtn.classList.toggle('is-broadcast', comparing);
    renderDraftSend(inp);
  }
  if (inp) {
    inp.placeholder = comparing
      ? `Broadcast to ${targets.length} leads simultaneously (compare side-by-side) — or type / for commands…`
      : 'Message this lead directly or type / for slash commands — checkable micro-tasks offload automatically…';
  }
}

function toggleBroadcastMode(forceVal = undefined) {
  broadcastMode = typeof forceVal === 'boolean' ? forceVal : !isBroadcastComposer();
  resumedBroadcastDraftKey = null;
  updateBroadcastUi();
  const n = getBroadcastTargetIds().length;
  showToast(broadcastMode ? `Broadcast Compare ON (${n} leads side-by-side)` : 'Broadcast Compare OFF (Main lead only)');
}

async function runBroadcast(input) {
  const lead = leadWithPendingSettings(activeLead());
  const targetIds = getBroadcastTargetIds();
  if (!targetIds.length) return;
  const result = await sendDraft(input, '/api/broadcast', {
    leadIds: targetIds, ...(lead ? messageSettings(lead) : {}), speed: lead?.speed,
  }, targetIds);
  if (result) {
    if (resumedBroadcastDraftKey === input.dataset.draftKey && !input.value) {
      resumedBroadcastDraftKey = null;
      updateBroadcastUi();
    }
    const queued = result.queuedItems?.length;
    const label = result.leadIds
      ? `Broadcasted to ${result.leadIds.length} leads — compare side-by-side`
      : 'Broadcast accepted';
    showToast(queued ? `${label} · ${queued} ${result.replayed ? 'originally queued' : 'queued'}` : label);
  }
}

let focusedNeedsAsk = null;
function renderAskBanner() {
  const lead = activeLead();
  const banner = $('#ask-banner');
  const asks = (lead?.asks || []).filter(a => !a.resolved && !a.resolvedAt);
  const ask = asks.find(a => focusedNeedsAsk?.leadId === lead.id && focusedNeedsAsk.id === a.id) || asks[0];
  const askKey = ask ? JSON.stringify([lead.id, ask.id, ask.worker, ask.summary, ask.options]) : '';
  if (askKey === renderCache.ask) return;
  renderCache.ask = askKey;
  if (!ask) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  banner.dataset.askId = ask.id;
  const opts = ask.options || ['Approve'];
  banner.innerHTML = `
    <div class="ask-banner-text">
      <strong>▲ Worker Ask (${esc(ask.worker)}):</strong> ${esc(ask.summary)}
    </div>
    <div class="ask-actions">
      ${opts.map((opt, idx) => `<button type="button" class="${idx === 0 ? 'btn-ask-primary' : 'btn-ask-ghost'}" data-ask-ans="${esc(opt)}">${idx === 0 ? '✓ ' : ''}${esc(opt)}</button>`).join('')}
    </div>
  `;
  banner.querySelectorAll('[data-ask-ans]').forEach((btn) => {
    btn.addEventListener('click', () => {
      api(`/api/leads/${lead.id}/asks/${ask.id}/resolve`, 'POST', { answer: btn.dataset.askAns })
        .then(() => showToast('Worker Ask resolved & resumed ✓'))
        .catch((err) => showToast(err.message));
    });
  });
}

function renderStepsRibbon(msg) {
  const steps = Array.isArray(msg?.steps) ? msg.steps : [];
  if (!steps.length) return '';
  const hasLive = steps.some((s) => s.status === 'running' || s.status === 'pending');
  // The hub's own steps stay one line while the turn runs; the agent's work below is what to watch.
  const isExpanded = expandedStepMsgs.has(msg.id);
  const doneCount = steps.filter((s) => s.status === 'done').length;

  // A step the turn never finished says so: stopped (a restart, a limit, a person) or failed, never "done".
  const stepState = (s) => (['running', 'pending', 'failed', 'stopped'].includes(s.status) ? s.status : 'done');
  const STEP_GLYPH = { running: '◐', pending: '○', failed: '✕', stopped: '▲', done: '✓' };
  const STEP_COLOR = { running: 'var(--amber)', pending: 'var(--faint)', failed: 'var(--rose)', stopped: 'var(--amber)', done: 'var(--collective)' };
  const chipsHtml = steps.map((s) => {
    const st = stepState(s);
    return `<span class="step-chip step-${st}">${STEP_GLYPH[st]} ${esc(s.label)}</span>`;
  }).join('<span class="step-sep">·</span>');

  const detailRows = isExpanded ? `
    <div class="steps-detail-list">
      ${steps.map((s) => {
        const st = stepState(s);
        const glyph = STEP_GLYPH[st];
        const color = STEP_COLOR[st];
        return `
          <div class="step-detail-row">
            <span><span style="color:${color}">${glyph}</span> ${esc(s.label)}</span>
            <span class="step-detail-meta">${esc(s.detail || st)}</span>
          </div>
        `;
      }).join('')}
    </div>
  ` : '';

  return `
    <div class="steps-ribbon ${hasLive ? 'is-live' : ''}">
      <button type="button" class="steps-summary-bar" data-toggle-steps="${esc(msg.id)}" aria-expanded="${isExpanded}">
        <span class="steps-chips">${chipsHtml}</span>
        <span class="steps-toggle-hint">${hasLive ? `${doneCount}/${steps.length} live` : (isExpanded ? '▾ hide' : '▸ trace')}</span>
      </button>
      ${detailRows}
    </div>
  `;
}

// The newest **heading** in a reasoning summary ("**Verifying the number list**"): what the lead is thinking about now.
function latestThinkingHeading(text) {
  const heads = String(text ?? '').match(/\*\*([^*\n]{2,120})\*\*/g) || [];
  return heads.length ? heads[heads.length - 1].slice(2, -2).trim() : '';
}

function renderThinkingDropdown(msg) {
  const raw = typeof msg?.thinking === 'string' ? msg.thinking.trim() : '';
  if (!raw) return '';
  const msgId = String(msg.id || 'msg');
  const isExpanded = expandedThinkMsgs.has(msgId);
  const secVal = Number(msg.thinkingSec);
  const secTag = Number.isFinite(secVal) && secVal > 0 ? ` · ${Math.round(secVal)}s` : '';
  return `
    <div class="trace-block trace-think-block ${isExpanded ? 'is-open' : ''}">
      <button type="button" class="trace-toggle-btn trace-think-btn" data-toggle-think="${esc(msgId)}" aria-expanded="${isExpanded}">
        <span class="trace-toggle-lead">
          <span class="trace-chev" aria-hidden="true">${isExpanded ? '▾' : '▸'}</span>
          ${msg.streaming && latestThinkingHeading(raw)
            ? `<span class="trace-run-label">Thinking · ${esc(latestThinkingHeading(raw))}</span><span class="trace-run-count">${esc(secTag)}</span>`
            : `<span>Thinking${esc(secTag)}</span>`}
        </span>
      </button>
      ${isExpanded ? `<div class="trace-think-panel md-think">${renderMd(raw)}</div>` : ''}
    </div>
  `;
}

// A tool's input often repeats its name (a shell command is both, sometimes cut short in one of them): show it once.
// Only a repeat of at least 16 characters counts, so a short name such as "read" never hides an input like "readme.md".
function traceInputRepeatsName(name, input) {
  const a = String(name ?? '').replace(/\s+/g, ' ').trim().replace(/…$/, '');
  const b = String(input ?? '').replace(/\s+/g, ' ').trim().replace(/…$/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 16 && long.startsWith(short);
}

function renderToolEventsDropdown(msg) {
  const events = Array.isArray(msg?.toolEvents) ? msg.toolEvents : [];
  if (!events.length) return '';
  const msgId = String(msg.id || 'msg');
  const isExpanded = expandedToolMsgs.has(msgId);
  const total = events.length;
  const runningList = events.filter((e) => e && e.status === 'running');
  const lastRunning = runningList[runningList.length - 1] || null;
  const doneCount = events.filter((e) => e && e.status === 'done').length;
  const errCount = events.filter((e) => e && e.status === 'error').length;
  const editCount = events.filter((e) => e && e.kind === 'edit').length;
  const totalMs = events.reduce((s, e) => s + (Number.isFinite(Number(e?.durationMs)) ? Number(e.durationMs) : 0), 0);
  const durTag = totalMs >= 100 ? ` · ${(totalMs / 1000).toFixed(1)}s` : '';
  const isLive = Boolean(msg.streaming && lastRunning);
  // What the running call is doing (the command, the file, the search), beside its name.
  const runningInput = typeof lastRunning?.input === 'string' ? lastRunning.input.replace(/\s+/g, ' ').trim() : '';

  let summaryInner = '';
  if (isLive) {
    summaryInner = `
      <span class="trace-toggle-lead">
        <span class="trace-st-run" aria-hidden="true">◦</span>
        <span class="trace-run-label" title="${esc(lastRunning.name || 'tool')}">Running ${esc(lastRunning.name || 'tool')}…</span>
        <span class="trace-run-count">(${doneCount}/${total})</span>
        ${runningInput && !traceInputRepeatsName(lastRunning.name, runningInput) ? `<span class="trace-tool-preview">${esc(runningInput)}</span>` : ''}
      </span>
      <span class="trace-chev" aria-hidden="true">${isExpanded ? '▾' : '▸'}</span>
    `;
  } else {
    const statusGlyph = errCount > 0
      ? `<span class="trace-st-err" aria-hidden="true">✕</span>`
      : `<span class="trace-st-ok" aria-hidden="true">✓</span>`;
    const parts = [
      `${total} tool call${total === 1 ? '' : 's'}`,
      editCount ? `${editCount} edit${editCount === 1 ? '' : 's'}` : '',
      errCount ? `${errCount} failed` : '',
    ].filter(Boolean).join(' · ');
    summaryInner = `
      <span class="trace-toggle-lead">
        <span class="trace-chev" aria-hidden="true">${isExpanded ? '▾' : '▸'}</span>
        ${statusGlyph}
        <span>${esc(parts + durTag)}</span>
        ${msg.namesLine ? `<span class="trace-tool-names">${esc(msg.namesLine)}</span>` : ''}
      </span>
    `;
  }

  const listHtml = isExpanded ? `
    <div class="trace-tool-list">
      ${events.map((te, idx) => {
        const teId = String(te?.id || `te_${idx}`);
        const itemKey = `${msgId}:${teId}`;
        const itemOpen = expandedToolItems.has(itemKey);
        const st = te?.status === 'running' ? 'running' : (te?.status === 'error' ? 'error' : 'done');
        const glyph = st === 'running'
          ? '<span class="trace-st-run" aria-hidden="true">◦</span>'
          : (st === 'error' ? '<span class="trace-st-err" aria-hidden="true">✕</span>' : '<span class="trace-st-ok" aria-hidden="true">✓</span>');
        const kindLbl = te?.kind === 'edit' ? 'Edit' : (te?.kind === 'notice' ? 'Notice' : (te?.kind === 'permission' ? 'Perm' : 'Tool'));
        const durLbl = Number.isFinite(Number(te?.durationMs))
          ? `${(Number(te.durationMs) / 1000).toFixed(1)}s`
          : (st === 'running' ? 'live' : '');
        const inText = typeof te?.input === 'string' ? te.input.trim() : '';
        const outText = typeof te?.output === 'string' ? te.output.trim() : '';
        const hasDetails = Boolean(inText || outText);
        let detailHtml = '';
        if (itemOpen && hasDetails) {
          const inBlock = inText ? (() => {
            const cid = `${codeBlockScope}-tool-${msgId}-${teId}-in`;
            codeBlockMap.set(cid, inText);
            return `<div class="trace-io-block"><div class="trace-io-head"><span>Input</span><button type="button" class="code-copy-btn" data-copy-code="${esc(cid)}">Copy</button></div><pre class="trace-io-pre">${esc(inText)}</pre></div>`;
          })() : '';
          const outBlock = outText ? (() => {
            const cid = `${codeBlockScope}-tool-${msgId}-${teId}-out`;
            codeBlockMap.set(cid, outText);
            return `<div class="trace-io-block"><div class="trace-io-head"><span>Output</span><button type="button" class="code-copy-btn" data-copy-code="${esc(cid)}">Copy</button></div><pre class="trace-io-pre">${esc(outText)}</pre></div>`;
          })() : '';
          detailHtml = `<div class="trace-tool-detail">${inBlock}${outBlock}</div>`;
        }
        return `
          <div class="trace-tool-item is-${st} ${itemOpen ? 'is-open' : ''}">
            <button type="button" class="trace-tool-row" data-toggle-tool-item="${esc(itemKey)}" aria-expanded="${itemOpen}" ${hasDetails ? '' : 'disabled'}>
              <span class="trace-tool-left">
                ${glyph}
                <span class="trace-kind-tag">${esc(kindLbl)}</span>
                <span class="trace-tool-name" title="${esc(te?.name || 'tool')}">${esc(te?.name || 'tool')}</span>
                ${inText && !itemOpen && !traceInputRepeatsName(te?.name, inText) ? `<span class="trace-tool-preview">${esc(inText)}</span>` : ''}
              </span>
              <span class="trace-tool-right">
                ${durLbl ? `<span class="trace-tool-dur">${esc(durLbl)}</span>` : ''}
                ${hasDetails ? `<span class="trace-chev" aria-hidden="true">${itemOpen ? '▾' : '▸'}</span>` : ''}
              </span>
            </button>
            ${detailHtml}
          </div>
        `;
      }).join('')}
    </div>
  ` : '';

  return `
    <div class="trace-block trace-tools-block ${isLive ? 'is-live' : ''} ${isExpanded ? 'is-open' : ''}">
      <button type="button" class="trace-toggle-btn trace-tools-btn ${isLive ? 'is-live' : ''}" data-toggle-tools="${esc(msgId)}" aria-expanded="${isExpanded}">
        ${summaryInner}
      </button>
      ${listHtml}
    </div>
  `;
}

function renderSideToolBadge(m) {
  const events = Array.isArray(m?.toolEvents) ? m.toolEvents : [];
  if (!events.length) return '';
  const runningList = events.filter((e) => e && e.status === 'running');
  const lastRunning = runningList[runningList.length - 1] || null;
  const errCount = events.filter((e) => e && e.status === 'error').length;
  const editCount = events.filter((e) => e && e.kind === 'edit').length;
  if (m.streaming && lastRunning) {
    return `<div class="side-tool-badge is-live"><span class="trace-st-run" aria-hidden="true">◦</span><span>${events.length} tool${events.length === 1 ? '' : 's'} · Running ${esc(lastRunning.name || 'tool')}</span></div>`;
  }
  const glyph = errCount > 0 ? '<span class="trace-st-err" aria-hidden="true">✕</span>' : '<span class="trace-st-ok" aria-hidden="true">✓</span>';
  return `<div class="side-tool-badge">${glyph}<span>${events.length} tool${events.length === 1 ? '' : 's'}${editCount ? ` · ${editCount} edit${editCount === 1 ? '' : 's'}` : ''}${errCount ? ` · ${errCount} err` : ''}</span></div>`;
}

function renderLiveStatusLine(m) {
  if (!m || !m.streaming || !m.text || !m.statusLine) return '';
  let elapsedTag = '';
  const explicitSec = Number(m.elapsedSec);
  if (Number.isFinite(explicitSec) && explicitSec > 0) {
    elapsedTag = ` (${Math.round(explicitSec)}s)`;
  } else if (m.at) {
    const dt = Math.floor((Date.now() - Date.parse(m.at)) / 1000);
    if (Number.isFinite(dt) && dt >= 2 && dt < 86400) elapsedTag = ` (${dt}s)`;
  }
  return `<div class="msg-live-status" role="status"><span class="msg-live-glyph" aria-hidden="true">◦</span><span>${esc(m.statusLine)}${elapsedTag}</span></div>`;
}

function renderMessageSubscriptionBanner(lead, message) {
  if (message.turnStatus === 'waiting-for-reset') {
    const wake = subscriptionWake(messageSubscriptionWait(lead, message));
    return `<div class="msg-limit-banner" role="status">▲ Waiting for subscription · ${esc(wake)}</div>`;
  }
  if (!message.limitInfo) return '';
  const reset = message.limitInfo.resetsAtText || message.limitInfo.resetText;
  return `<div class="msg-limit-banner" role="status">▲ stopped: subscription limit reached${reset ? ` · ${esc(reset)}` : ''}</div>`;
}

function isPreviewWorker(worker) {
  return Boolean(worker?.preview === true || String(worker?.placement).toLowerCase() === 'preview');
}

function workerStatusLabel(worker) {
  if (worker.status === 'waiting-for-reset') return 'Waiting for subscription';
  if (worker.status === 'running') return 'Running';
  if (worker.status === 'stopped') return 'Stopped';
  if (isPreviewWorker(worker)) return 'Preview only';
  return worker.status === 'failed' ? 'Fallback' : 'Done';
}

function renderWorkerReset(lead, worker) {
  if (worker.status !== 'waiting-for-reset') return '';
  return `<div class="panel-sub worker-reset-at">${esc(subscriptionWake(workerSubscriptionWait(lead, worker)))}</div>`;
}

function renderWorkerChecks(worker) {
  const preview = isPreviewWorker(worker);
  return (worker.checks || []).map((check) => {
    const failed = check?.pass === false;
    const label = typeof check === 'string' ? check : check?.name || '';
    return `<span class="check-pill${failed ? ' is-fail' : ''}">${preview ? '○' : failed ? '✗' : '✓'} ${esc(label)}</span>`;
  }).join('<span class="step-sep">·</span>');
}

// The turn's responses and the tool calls between them, in order. The first group of calls keeps the message's
// own id, so its open/closed state survives the turn growing more groups.
function renderTurnTimeline(m, timeline) {
  let prev = null;
  let firstGroup = true;
  return timeline.entries.map((entry) => {
    let html = '';
    if (entry.type === 'say') {
      // Back-to-back responses keep a visible separator; calls between two responses already separate them.
      if (prev === 'say') html += '<hr class="md-hr turn-sep">';
      html += `<div class="turn-say${entry.final ? ' is-final' : ''}">${renderMd(entry.text)}</div>`;
    } else {
      const id = firstGroup ? m.id : `${m.id}:g${entry.index}`;
      firstGroup = false;
      html += renderToolEventsDropdown({ id, streaming: entry.live, toolEvents: entry.events, namesLine: toolNamesLine(toolSummary(entry.events)) });
    }
    prev = entry.type;
    return html;
  }).join('');
}

// One line for how a finished turn ended: "✓ Done · 14m 53s · 40 tool calls · 1 failed · 3 edits · 3/3 checks".
function renderTurnFooter(m, footer, checks, open) {
  const kind = footer.outcome.kind;
  const icon = kind === 'done' ? '✓' : (kind === 'failed' ? '✕' : (kind === 'steered' ? '↳' : '▲'));
  const passed = checks.filter((c) => c?.pass !== false).length;
  const parts = footer.parts.slice(1);
  if (checks.length) parts.push(`${passed}/${checks.length} checks${passed === checks.length ? ' ✓' : ''}`);
  const hasDetails = (Array.isArray(m.steps) && m.steps.length > 0) || Boolean(m.contract);
  const completedIso = completionTimestamp(m);
  const completedTime = completedIso ? fmtTime(completedIso) : '';
  const rightHtml = (completedTime || hasDetails)
    ? `<span class="turn-footer-right">${completedTime ? `<time class="turn-footer-time" datetime="${esc(completedIso)}" title="Completed ${esc(completedIso)}">${esc(completedTime)}</time>` : ''}${hasDetails ? `<button type="button" class="turn-footer-toggle" data-toggle-steps="${esc(m.id)}" aria-expanded="${open}">${open ? '▾ details' : '▸ details'}</button>` : ''}</span>`
    : '';
  return `
    <div class="turn-footer is-${esc(kind)}">
      <span class="turn-footer-icon" aria-hidden="true">${icon}</span>
      <span class="turn-footer-label">${esc(footer.outcome.label)}</span>
      ${parts.length ? `<span class="turn-footer-parts">${parts.map(esc).join('<span class="turn-footer-dot">·</span>')}</span>` : ''}
      ${rightHtml}
    </div>
  `;
}

function computerCardIdFromMessage(m) {
  if (!m || m.role !== 'assistant' || m.streaming || typeof m.text !== 'string') return null;
  const line = m.text.trimEnd().split('\n').at(-1) || '';
  return /^\[TEHarness computer: ([a-f0-9]{32})\][ \t]*$/.exec(line)?.[1] || null;
}

function stripComputerCardDirective(m) {
  if (!computerCardIdFromMessage(m)) return m?.text || '';
  return m.text.trimEnd().split('\n').slice(0, -1).join('\n').trimEnd();
}

let activeInlineComputerCardId = null;

function closeInlineComputerCard() {
  activeInlineComputerCardId = null;
  const dock = $('#chat-computer-dock');
  if (!dock) return;
  dock.hidden = true;
  dock.innerHTML = '';
}

async function openInlineComputerCard(cardId, { popOut = false } = {}) {
  const id = String(cardId || '').trim();
  if (!/^[a-f0-9]{32}$/.test(id)) {
    showToast('Invalid Computer card ID');
    return;
  }
  let ticket = null;
  try {
    ticket = await api('/api/computer/viewer-ticket', 'POST', { cardId: id });
  } catch (err) {
    if (err?.status === 404 && !String(err?.message || '').toLowerCase().includes('card')) {
      await api('/api/computer/open', 'POST', { cardId: id });
      showToast('Opened Computer card in browser');
      return;
    }
    throw err;
  }
  if (!ticket?.ok || !ticket.openPath) {
    throw new Error(ticket?.message || 'Could not open Computer card');
  }
  if (popOut) {
    const win = window.open(ticket.openPath, '_blank', 'noopener');
    if (!win) {
      await api('/api/computer/open', 'POST', { cardId: id });
    }
    showToast('Opened Computer card in a new browser window');
    return;
  }
  const dock = $('#chat-computer-dock');
  if (!dock) {
    window.open(ticket.openPath, '_blank', 'noopener');
    showToast('Opened Computer card in browser');
    return;
  }
  activeInlineComputerCardId = id;
  dock.innerHTML = `
    <div class="chat-computer-dock-bar">
      <span class="chat-computer-dock-title">◆ COMPUTER · Interactive Screen</span>
      <div class="chat-computer-dock-actions">
        <button type="button" class="chat-computer-dock-btn" data-computer-dock-popout="${esc(id)}">Pop out</button>
        <button type="button" class="chat-computer-dock-btn" data-computer-dock-close>Close</button>
      </div>
    </div>
    <iframe class="chat-computer-dock-frame" src="${esc(ticket.openPath)}" title="TEHarness Computer" allow="fullscreen"></iframe>
  `;
  dock.hidden = false;
  dock.querySelector('[data-computer-dock-popout]')?.addEventListener('click', () => {
    openInlineComputerCard(id, { popOut: true }).catch((err) => showToast(err?.message || 'Could not pop out Computer card'));
  });
  dock.querySelector('[data-computer-dock-close]')?.addEventListener('click', () => {
    closeInlineComputerCard();
  });
  showToast('Opened Computer card inline');
}

function renderComputerCardSlot(m) {
  const cardId = computerCardIdFromMessage(m);
  if (!cardId) return '';
  const subtitle = m.formCompletionReady
    ? 'Form filled & verified — review and press Submit in the browser'
    : 'Interactive browser session ready';
  return `
    <div class="chat-computer-card${m.formCompletionReady ? ' is-form-ready' : ''}" data-computer-card="${esc(cardId)}">
      <div class="chat-computer-head">
        <span class="chat-computer-badge">◆ COMPUTER</span>
        <span class="chat-computer-sub">${esc(subtitle)}</span>
      </div>
      <button type="button" class="chat-computer-open-btn" data-open-computer="${esc(cardId)}">${m.formCompletionReady ? 'Review &amp; Submit' : 'Open browser'}</button>
    </div>
  `;
}

function renderSingleMessageHtml(lead, m, honest) {
  if (m.kind === 'handoff') {
    return `
      <div class="handoff-divider" role="separator">
        <span class="handoff-line"></span>
        <span class="handoff-text">${esc(m.text || 'Switched lead · context handed off')}</span>
        <span class="handoff-line"></span>
      </div>
    `;
  }
  const isWorkerResult = m.kind === 'worker-result';
  const isUser = m.role === 'user' && !isWorkerResult;
  const isReply = !isUser && !isWorkerResult;
  const hasComputerCard = typeof computerCardIdFromMessage === 'function' && Boolean(computerCardIdFromMessage(m));
  const displayMsg = isReply && hasComputerCard ? { ...m, text: stripComputerCardDirective(m) } : m;
  // A reply reads in the order the agent worked: a response, the tool calls after it, the next response, ...,
  // then one line for how the turn ended. The hub's steps and receipt fold into that line's details.
  const timeline = isReply ? turnTimeline(displayMsg) : null;
  const footer = isReply ? turnFooterParts(m) : null;
  const showFooter = Boolean(isReply && !m.streaming && timeline.entries.length && footer.outcome.kind !== 'waiting');
  const detailsOpen = showFooter && expandedStepMsgs.has(m.id);
  const contractChecks = Array.isArray(m.contract?.checks) ? m.contract.checks : [];
  const contractFailed = contractChecks.some((c) => c?.pass === false);
  const stepsHtml = isReply && (!showFooter || detailsOpen) ? renderStepsRibbon(m) : '';
  const thinkHtml = isReply ? renderThinkingDropdown(m) : '';
  const timelineHtml = isReply ? renderTurnTimeline(m, timeline) : '';
  const hasSay = Boolean(timeline?.entries.some((entry) => entry.type === 'say'));
  const footerHtml = showFooter ? renderTurnFooter(m, footer, contractChecks, detailsOpen) : '';
  const completedIso = isReply ? completionTimestamp(m) : null;
  const completedTime = completedIso ? fmtTime(completedIso) : '';
  const completedTimeHtml = isReply && !showFooter && completedTime
    ? `<div class="msg-completed-at"><time class="turn-footer-time" datetime="${esc(completedIso)}" title="Completed ${esc(completedIso)}">${esc(completedTime)}</time></div>`
    : '';
  // Without a written response (or the footer that says so), the turn's status stands in for the text.
  const needsNote = isReply ? !hasSay && !showFooter : !m.text;
  const emptyNoteHtml = !needsNote ? '' : (isDoneNote(m)
    ? `<p class="msg-done-note">✓ ${esc(emptyReplyNote(m))}</p>`
    : (m.turnStatus === 'steered' ? `<p class="msg-done-note"><em>${esc(emptyReplyNote(m))}</em></p>` : `<p><em>${esc(emptyReplyNote(m))}</em></p>`));
  let contractHtml = '';
  if (m.contract && (!showFooter || detailsOpen || contractFailed)) {
    const q = parseContractQuorum(m.contract);
    const isLocalOnly = m.contract.placement === 'local-only' || m.contract.placement === 'local-cli' || (honest && !m.contract.offloaded && !(m.contract.savedTokensK > 0));
    const saveText = m.contract.savedTokensK > 0
      ? `Saved ~${m.contract.savedTokensK}K tok · ${m.contract.elapsedSec ?? 0}s`
      : (isLocalOnly
        ? `Direct CLI · ${m.contract.elapsedSec ?? 0}s`
        : (m.contract.placement === 'teci-api' || m.contract.offloaded
          ? `TECI API · ${m.contract.elapsedSec ?? 0}s`
          : `Frontier · ${m.contract.elapsedSec ?? 0}s`));
    contractHtml = `
      <div class="contract-receipt">
        <div class="contract-top">
          <span class="contract-quorum-lead">
            ${renderQuorumGlyph(q.passedNodes, q.totalNodes)}
            <span class="contract-id">${q.passedNodes} of ${q.totalNodes} checks passed</span>
          </span>
          <span class="contract-save">${esc(saveText)}</span>
        </div>
        ${q.checks.length ? `
          <div class="check-line">
            ${q.checks.map((c) => `<span class="check-pill${c.pass === false ? ' is-fail' : ''}">${c.pass === false ? '✗' : '✓'} ${esc(c.name)}</span>`).join('<span class="step-sep">·</span>')}
          </div>
        ` : ''}
      </div>
    `;
  }
  const msgProvId = m.provider || lead.provider;
  const msgProvBase = getProviderDisplayMeta(msgProvId, m.customProviderId || (msgProvId === lead.provider ? lead.customProviderId : null));
  const msgAuthorName = m.providerLabel || msgProvBase.name;
  const msgModelDisp = m.modelLabel || m.modelShort || m.model || '';
  const limitHtml = renderMessageSubscriptionBanner(lead, m);
  const failoverHtml = m.failover
    ? `<div class="msg-failover-note">Failover → ${esc(m.failover.toLabel || m.failover.toProvider || 'next route')}${m.failover.reason ? ` (${esc(m.failover.reason)})` : ''}</div>`
    : '';
  const steerTag = isUser
    ? (m.steering === 'steered' ? ' · Steered'
      : (m.steering === 'unconfirmed' ? ' · Delivery unconfirmed'
        : (m.steering === 'refused' ? ' · Delivery declined' : '')))
    : '';
  return `
    <article class="msg-card prov-${esc(msgProvId)} ${isUser ? 'is-user' : ''}" data-msg-id="${esc(m.id || '')}">
      <div class="msg-head">
        ${isWorkerResult ? '<span class="msg-who">Worker result</span>' : isUser
          ? `<span class="msg-who">You</span><span class="msg-meta-quiet">${m.mode === 'READ' ? 'Ask' : 'Work'} · ${esc(m.effort || 'high')}${steerTag}</span>`
          : `<span class="msg-who prov-${esc(msgProvId)}"><span class="msg-who-dot" aria-hidden="true"></span>${esc(msgAuthorName)}</span>${msgModelDisp ? `<span class="msg-meta-quiet">${esc(msgModelDisp)}</span>` : ''}`}
        ${m.routeBadge ? `<span class="msg-route-pill">${esc(m.routeBadge)}</span>` : ''}
        ${m.elapsedSec ? `<span class="msg-meta-quiet">${esc(fmtDuration(Number(m.elapsedSec) * 1000) || `${m.elapsedSec}s`)}</span>` : ''}
        ${!isReply ? `<span class="msg-meta-quiet">${fmtTime(m.at)}</span>` : ''}
        ${!isUser && m.text ? `<button type="button" class="copy-reply-btn" data-copy-msg="${esc(m.id)}">Copy</button>` : ''}
      </div>
      <div class="msg-body">
        ${showFooter ? '' : stepsHtml}
        ${thinkHtml}
        ${isReply ? timelineHtml : (m.text ? renderMd(m.text) : '')}
        ${emptyNoteHtml}
        <div class="${m.vaultLoginSite ? 'chat-login-choices' : 'chat-inline-cards'}">${typeof renderComputerCardSlot === 'function' ? renderComputerCardSlot(m) : ''}${vaultRequestSlot(lead, m)}</div>
        ${renderLiveStatusLine(m)}
        ${limitHtml}
        ${failoverHtml}
        ${footerHtml}
        ${completedTimeHtml}
        ${showFooter ? stepsHtml : ''}
        ${contractHtml}
      </div>
    </article>
  `;
}

function rememberMarkdownFocus(container) {
  const link = document.activeElement;
  if (!link?.matches('.md-link') || !container.contains(link)) return null;
  const message = link.closest('[data-msg-id]');
  if (!message) return null;
  const target = link.getAttribute('href') ?? link.dataset.copyPath;
  const sameTarget = root => [...root.querySelectorAll('.md-link')].filter(el => (el.getAttribute('href') ?? el.dataset.copyPath) === target);
  const index = sameTarget(message).indexOf(link);
  const scroll = link.closest('.side-win-messages, .chat-stream')?.scrollTop;
  return () => {
    if (document.activeElement === link) return true;
    if (document.activeElement !== document.body) return false;
    const updated = container.querySelector(`[data-msg-id="${CSS.escape(message.dataset.msgId)}"]`);
    const replacement = updated && sameTarget(updated)[index];
    if (!replacement) return false;
    replacement.focus({ preventScroll: true });
    const pane = replacement.closest('.side-win-messages, .chat-stream');
    if (pane && scroll != null) pane.scrollTop = scroll;
    return true;
  };
}

// An open panel follows new activity only while its reader is at the end.
const LIVE_PANELS = '.trace-think-panel, .trace-tool-list';
function panelKey(panel) {
  const id = panel.closest('[data-msg-id]').dataset.msgId;
  return id + (panel.classList.contains('trace-think-panel') ? ':thinking' : ':tools');
}
function livePanelScroll(container) {
  const saved = new Map();
  for (const panel of container.querySelectorAll(LIVE_PANELS)) {
    const atEnd = panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 8;
    saved.set(panelKey(panel), atEnd ? -1 : panel.scrollTop);
  }
  return saved;
}
function restoreLivePanelScroll(container, saved, streamingId) {
  for (const panel of container.querySelectorAll(LIVE_PANELS)) {
    const top = saved.get(panelKey(panel));
    if (top !== undefined) panel.scrollTop = top < 0 ? panel.scrollHeight : top;
    else if (panel.closest('[data-msg-id]').dataset.msgId === streamingId) panel.scrollTop = panel.scrollHeight;
  }
}

const pendingScrollBottom = new WeakMap();
function scheduleStreamScrollBottom(stream, forceBottom = false) {
  if (!stream) return;
  const existing = pendingScrollBottom.get(stream);
  if (existing) {
    if (forceBottom) existing.force = true;
    return;
  }
  const stateObj = { force: Boolean(forceBottom) };
  pendingScrollBottom.set(stream, stateObj);
  requestAnimationFrame(() => {
    pendingScrollBottom.delete(stream);
    if (!stream.isConnected) return;
    if (stateObj.force || (stream.scrollHeight - stream.scrollTop - stream.clientHeight < 180)) {
      stream.scrollTop = stream.scrollHeight;
    }
  });
}

function renderLeadQueue(element, lead) {
  const count = lead?.queue?.count || 0;
  const focused = element.contains(document.activeElement);
  element.hidden = count === 0;
  if (!count) {
    element.open = false;
    if (focused) element.parentElement.querySelector('[data-draft-key]')?.focus({ preventScroll: true });
    return;
  }
  const previews = lead.queue.previews || [];
  const first = previews[0]?.preview;
  const label = `${count} queued${first ? ' · ' + first : ''}`;
  if (element.firstElementChild.textContent !== label) element.firstElementChild.textContent = label;
  const lines = previews.map(item => [item.preview, item.statusLine].filter(Boolean).join(' — '));
  if (count > previews.length) lines.push(`${count - previews.length} more queued`);
  const list = element.lastElementChild;
  if (list.childElementCount !== lines.length || lines.some((line, i) => list.children[i].textContent !== line)) {
    list.replaceChildren(...lines.map(line => {
      const row = document.createElement('li');
      row.textContent = line;
      return row;
    }));
  }
}

let mainQueueEdit = null;
const sideQueueEdits = new Map();
let queueEditReqSeq = 0;
let enterBusyMode = 'steer'; // 'steer' | 'queue' (toggled via Alt+Q)

function updateEnterBusyModeUi() {
  const btn = $('#btn-busy-mode');
  if (btn) {
    const isQueue = enterBusyMode === 'queue';
    btn.textContent = isQueue ? 'Enter: Queue' : 'Enter: Steer';
    btn.setAttribute('aria-pressed', isQueue ? 'true' : 'false');
    btn.title = isQueue
      ? 'Enter queues messages while busy (Alt+Q to switch to Steer)'
      : 'Enter steers active turns while busy (Alt+Q to switch to Queue)';
  }
}

function toggleEnterBusyMode() {
  enterBusyMode = enterBusyMode === 'queue' ? 'steer' : 'queue';
  updateEnterBusyModeUi();
  showToast(
    enterBusyMode === 'queue'
      ? 'Enter while busy → Queue (Alt+Q for Steer)'
      : 'Enter while busy → Steer (Alt+Q for Queue)'
  );
}

function isCursorOnFirstLine(input) {
  if (!input) return true;
  const pos = input.selectionStart ?? 0;
  return !String(input.value || '').slice(0, pos).includes('\n');
}

function isCursorOnLastLine(input) {
  if (!input) return true;
  const pos = input.selectionEnd ?? String(input.value || '').length;
  return !String(input.value || '').slice(pos).includes('\n');
}

function renderChatQueueEdit(lead) {
  const host = $('#chat-queue-edit');
  if (!host) return;
  if (mainQueueEdit && lead && mainQueueEdit.leadId !== lead.id) {
    cancelQueueEditForLead(mainQueueEdit.leadId, $('#main-input'), { announce: false });
  }
  if (mainQueueEdit && lead && mainQueueEdit.leadId === lead.id && !(lead.queue?.count > 0)) {
    mainQueueEdit = null;
    showToast('Queued message started — kept your edits in composer');
  }
  const ed = mainQueueEdit && lead && mainQueueEdit.leadId === lead.id ? mainQueueEdit : null;
  const key = ed ? JSON.stringify([ed.leadId, ed.queueId, ed.index, ed.total]) : '';
  if (key === renderCache.chatQueueEdit) return;
  renderCache.chatQueueEdit = key;
  host.hidden = !ed;
  host.dataset.leadId = ed?.leadId || '';
  if (!ed) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = `
    <div class="chat-queue-edit-bar">
      <div style="display:flex;align-items:center;gap:8px;min-width:0">
        <span class="chat-queue-edit-label">✎ Editing queued #${ed.index + 1}/${ed.total}</span>
        <span class="chat-queue-edit-meta">Enter save · Esc cancel${ed.total > 1 ? ' · ↑/↓ prev/next' : ' · ↓ exit'}</span>
      </div>
      <div class="chat-queue-actions">
        ${ed.total > 1 ? '<button type="button" class="goal-loop-btn" data-queue-edit-action="prev">↑ Prev</button><button type="button" class="goal-loop-btn" data-queue-edit-action="next">Next ↓</button>' : ''}
        <button type="button" class="goal-loop-btn" data-queue-edit-action="save">Save</button>
        <button type="button" class="goal-loop-btn" data-queue-edit-action="cancel">Cancel</button>
      </div>
    </div>
  `;
}

function renderSideQueueEditBanner(leadId) {
  const win = sideWindowCache.get(leadId)?.el;
  if (!win) return;
  let banner = win.querySelector('.side-queue-edit-banner');
  const ed = sideQueueEdits.get(leadId) || null;
  if (!ed) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'side-queue-edit-banner';
    const form = win.querySelector('[data-side-form]');
    form?.parentNode?.insertBefore(banner, form);
  }
  banner.innerHTML = `
    <span>✎ Queued #${ed.index + 1}/${ed.total}</span>
    <span class="chat-queue-actions">
      ${ed.total > 1 ? `<button type="button" class="goal-loop-btn" data-side-queue-edit="prev" data-lead-id="${esc(leadId)}">↑</button><button type="button" class="goal-loop-btn" data-side-queue-edit="next" data-lead-id="${esc(leadId)}">↓</button>` : ''}
      <button type="button" class="goal-loop-btn" data-side-queue-edit="save" data-lead-id="${esc(leadId)}">Save</button>
      <button type="button" class="goal-loop-btn" data-side-queue-edit="cancel" data-lead-id="${esc(leadId)}">Esc</button>
    </span>
  `;
}

function getQueueEditState(leadId, isSide) {
  return isSide ? (sideQueueEdits.get(leadId) || null) : (mainQueueEdit?.leadId === leadId ? mainQueueEdit : null);
}

function setQueueEditState(leadId, isSide, next) {
  if (isSide) {
    if (next) sideQueueEdits.set(leadId, next);
    else sideQueueEdits.delete(leadId);
    renderSideQueueEditBanner(leadId);
  } else {
    mainQueueEdit = next;
    renderCache.chatQueueEdit = '__dirty__';
    renderChatQueueEdit(activeLead());
  }
}

async function openQueueEditForLead(leadId, { queueId = null, delta = 0, inputEl = null, isSide = false } = {}) {
  if (!leadId) return false;
  const input = inputEl || (isSide ? sideWindowCache.get(leadId)?.el?.querySelector('.side-win-input') : $('#main-input'));
  if (!input) return false;
  const existing = getQueueEditState(leadId, isSide);
  if (existing && delta !== 0 && Array.isArray(existing.items) && existing.items.length) {
    const draftMap = existing.draftsByQueueId || new Map();
    if (input.value !== existing.originalText) draftMap.set(existing.queueId, input.value);
    else draftMap.delete(existing.queueId);
    const nextIdx = existing.index + delta;
    if (nextIdx >= existing.items.length) {
      cancelQueueEditForLead(leadId, input, { isSide, announce: false });
      return true;
    }
    if (nextIdx < 0) {
      showToast(`At first queued message (#1/${existing.items.length})`);
      return true;
    }
    const item = existing.items[nextIdx];
    const originalText = String(item.text || '');
    const updated = { ...existing, queueId: item.id, index: nextIdx, originalText, draftsByQueueId: draftMap };
    setQueueEditState(leadId, isSide, updated);
    input.value = draftMap.has(item.id) ? draftMap.get(item.id) : originalText;
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
    return true;
  }
  const seq = ++queueEditReqSeq;
  try {
    const { items } = await api(`/api/leads/${encodeURIComponent(leadId)}/queue`);
    if (seq !== queueEditReqSeq) return false;
    if (!Array.isArray(items) || !items.length) {
      showToast('No queued messages to edit');
      return false;
    }
    let idx = items.length - 1;
    if (queueId) {
      const found = items.findIndex((it) => it.id === queueId);
      if (found >= 0) idx = found;
    }
    const item = items[idx];
    const savedDraft = existing ? existing.savedDraft : input.value;
    const next = {
      leadId,
      queueId: item.id,
      index: idx,
      total: items.length,
      items,
      originalText: String(item.text || ''),
      savedDraft,
      draftsByQueueId: new Map(),
    };
    setQueueEditState(leadId, isSide, next);
    input.value = next.originalText;
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
    showToast(`Editing queued #${idx + 1}/${items.length} · ↑/↓ browse · Enter save · Esc cancel`);
    return true;
  } catch (err) {
    if (seq !== queueEditReqSeq) return false;
    showToast(`Could not load queued message · ${err.message}`);
    return false;
  }
}

function cancelQueueEditForLead(leadId, inputEl = null, { isSide = false, announce = true } = {}) {
  const ed = getQueueEditState(leadId, isSide);
  if (!ed) return false;
  const input = inputEl || (isSide ? sideWindowCache.get(leadId)?.el?.querySelector('.side-win-input') : $('#main-input'));
  setQueueEditState(leadId, isSide, null);
  if (input) {
    input.value = ed.savedDraft || '';
    recordDraft(input);
    input.focus();
  }
  if (announce) showToast('Cancelled queued edit');
  return true;
}

async function saveQueueEditForLead(leadId, inputEl = null, { isSide = false } = {}) {
  const ed = getQueueEditState(leadId, isSide);
  if (!ed) return false;
  const input = inputEl || (isSide ? sideWindowCache.get(leadId)?.el?.querySelector('.side-win-input') : $('#main-input'));
  const text = String(input?.value || '').trim();
  if (!text) {
    showToast('Queued message cannot be empty · press Esc to cancel or Remove to delete');
    return false;
  }
  try {
    await api(`/api/leads/${encodeURIComponent(leadId)}/queue/${encodeURIComponent(ed.queueId)}`, 'PATCH', { text });
    setQueueEditState(leadId, isSide, null);
    if (input) {
      input.value = ed.savedDraft || '';
      recordDraft(input);
    }
    showToast(`Updated queued message #${ed.index + 1}`);
    return true;
  } catch (err) {
    if (err.code === 'queue_item_not_found') {
      setQueueEditState(leadId, isSide, null);
      if (input) recordDraft(input);
      showToast('That message already started — kept your edits in composer');
    } else {
      const message = err.code === 'lead_unavailable' ? 'This lead is unavailable' : err.message;
      showToast(`Could not update queued message · ${message}`);
    }
    return false;
  }
}

function renderChatQueue(lead, stream) {
  const section = $('#chat-queue');
  if (!section) return;
  const count = lead?.queue?.count || 0;
  const key = count ? JSON.stringify([lead.id, leadQueueSignature(lead)]) : '';
  if (key === renderCache.chatQueue) return;
  renderCache.chatQueue = key;
  const following = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 180;
  const focusedId = section.contains(document.activeElement) && document.activeElement.dataset.removeQueue;
  section.hidden = !count;
  section.closest('#view-chat')?.classList.toggle('has-queued-messages', Boolean(count));
  const previews = lead?.queue?.previews || [];
  const remaining = count - previews.length;
  section.innerHTML = count ? `
    <div class="chat-queue-head">
      <h2 class="chat-queue-title">Queued messages</h2>
      <span class="chat-queue-hint">↑ to edit</span>
    </div>
    <ol class="chat-queue-list" role="list">
      ${previews.map((item, index) => `
        <li class="chat-queue-row">
          <span class="chat-queue-position">${index + 1}</span>
          <div class="chat-queue-text">
            <span>${esc(item.preview)}</span>
            ${item.statusLine ? `<span class="chat-queue-reason">${esc(item.statusLine)}</span>` : ''}
          </div>
          <div class="chat-queue-actions">
            <button type="button" class="chat-queue-edit-btn" data-edit-queue="${esc(item.id)}"
              aria-label="Edit queued message ${index + 1}">Edit</button>
            <button type="button" class="chat-queue-remove" data-remove-queue="${esc(item.id)}"
              aria-label="Remove queued message ${index + 1}">Remove</button>
          </div>
        </li>
      `).join('')}
    </ol>
    ${remaining > 0 ? `<button type="button" class="chat-queue-more" data-view-queue aria-label="View all ${count} queued messages">+${remaining} more</button>` : ''}
  ` : '';
  section.dataset.leadId = lead?.id || '';
  if (focusedId) {
    const controls = [...section.querySelectorAll('.chat-queue-remove')];
    (controls.find(button => button.dataset.removeQueue === focusedId) || controls[0] || $('#main-input'))?.focus({ preventScroll: true });
  }
  if (following) scheduleStreamScrollBottom(stream, true);
}

// Historical pages and live snapshots use absolute message offsets.
function chatHistory(lead) {
  const recent = lead.messages || [];
  const omitted = Math.max(0, Number(lead.messagesOmitted) || 0);
  const saved = olderMessagesByLead.get(lead.id);
  const overlap = saved && omitted - saved.start;
  if (!saved || !omitted || overlap < 0 || overlap > saved.messages.length ||
      (overlap < saved.messages.length && saved.messages[overlap]?.id !== recent[0]?.id)) {
    olderMessagesByLead.delete(lead.id);
    return { start: omitted, messages: recent };
  }
  if (saved.recent !== recent) {
    saved.messages = saved.messages.slice(0, overlap).concat(recent);
    saved.recent = recent;
  }
  return saved;
}

function formatGoalLoopClock(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function renderChatGoalLoop(lead) {
  const host = $('#chat-goal-loop');
  if (!host) return;
  const g = lead?.goal && ['active', 'paused', 'blocked'].includes(lead.goal.status) ? lead.goal : null;
  const lp = lead?.loop && ['active', 'paused'].includes(lead.loop.status) ? lead.loop : null;
  const sc = lead?.scheduler && ['active', 'paused', 'blocked'].includes(lead.scheduler.status) ? lead.scheduler : null;
  const key = (g || lp || sc) ? JSON.stringify([lead.id, g, lp, sc]) : '';
  if (key === renderCache.chatGoalLoop) return;
  renderCache.chatGoalLoop = key;
  host.hidden = !(g || lp || sc);
  host.dataset.leadId = lead?.id || '';
  if (!g && !lp && !sc) {
    host.innerHTML = '';
    return;
  }
  const rows = [];
  if (g) {
    const modeLbl = g.mode === 'provider' && g.providerStyle ? `provider:${g.providerStyle}` : 'standard';
    const turnLbl = g.maxTurns ? `${g.turnsCompleted || 0}/${g.maxTurns}t` : `${g.turnsCompleted || 0}t`;
    const toggleAction = g.status === 'active' ? 'pause' : 'resume';
    const toggleLabel = g.status === 'active' ? 'Pause' : 'Resume';
    rows.push(`
      <div class="goal-loop-pill is-${esc(g.status)}" data-gl-kind="goal">
        <div class="goal-loop-main">
          <span class="goal-loop-tag">◎ Goal · ${esc(g.status)}</span>
          <span class="goal-loop-meta">${esc(modeLbl)} · ${esc(turnLbl)}</span>
          <span class="goal-loop-text" title="${esc(g.objective)}">${esc(g.objective)}</span>
        </div>
        <div class="goal-loop-actions">
          <button type="button" class="goal-loop-btn" data-goal-action="${toggleAction}">${toggleLabel}</button>
          <button type="button" class="goal-loop-btn" data-goal-action="clear">Clear</button>
        </div>
      </div>
    `);
  }
  if (lp) {
    const schedLbl = lp.cronExpr ? `cron ${lp.cronExpr}` : `every ${lp.intervalLabel || '10m'}`;
    const turnLbl = lp.maxTurns ? `${lp.turnsCompleted || 0}/${lp.maxTurns}t` : `${lp.turnsCompleted || 0}t`;
    const nextLbl = lp.status === 'active' && lp.nextFireAt ? ` · next ${formatGoalLoopClock(lp.nextFireAt)}` : '';
    const toggleAction = lp.status === 'active' ? 'pause' : 'resume';
    const toggleLabel = lp.status === 'active' ? 'Pause' : 'Resume';
    rows.push(`
      <div class="goal-loop-pill is-${esc(lp.status)}" data-gl-kind="loop">
        <div class="goal-loop-main">
          <span class="goal-loop-tag">↻ Loop · ${esc(lp.status)}</span>
          <span class="goal-loop-meta">${esc(schedLbl)} · ${esc(turnLbl)}${esc(nextLbl)}</span>
          <span class="goal-loop-text" title="${esc(lp.prompt)}">${esc(lp.prompt)}</span>
        </div>
        <div class="goal-loop-actions">
          <button type="button" class="goal-loop-btn" data-loop-action="${toggleAction}">${toggleLabel}</button>
          <button type="button" class="goal-loop-btn" data-loop-action="stop">Stop</button>
        </div>
      </div>
    `);
  }
  if (sc) {
    const turnLbl = sc.maxTurns ? `${sc.turnsCompleted || 0}/${sc.maxTurns}t` : `${sc.turnsCompleted || 0}t`;
    const maxLbl = sc.maxDurationLabel ? `max ${sc.maxDurationLabel}` : 'no limit';
    const nextLbl = sc.status === 'active' && sc.nextWakeAt ? ` · wake ${formatGoalLoopClock(sc.nextWakeAt)}` : '';
    const toggleAction = sc.status === 'active' ? 'pause' : 'resume';
    const toggleLabel = sc.status === 'active' ? 'Pause' : 'Resume';
    rows.push(`
      <div class="goal-loop-pill is-${esc(sc.status)}" data-gl-kind="scheduler">
        <div class="goal-loop-main">
          <span class="goal-loop-tag">⏱ Scheduler · ${esc(sc.status)}</span>
          <span class="goal-loop-meta">${esc(turnLbl)} · ${esc(maxLbl)}${esc(nextLbl)}</span>
          <span class="goal-loop-text" title="${esc(sc.objective)}">${esc(sc.objective)}</span>
        </div>
        <div class="goal-loop-actions">
          ${sc.status === 'active' ? '<button type="button" class="goal-loop-btn" data-scheduler-action="wake">Wake</button>' : ''}
          <button type="button" class="goal-loop-btn" data-scheduler-action="${toggleAction}">${toggleLabel}</button>
          <button type="button" class="goal-loop-btn" data-scheduler-action="stop">Stop</button>
        </div>
      </div>
    `);
  }
  host.innerHTML = rows.join('');
}

function renderChatView(force = false) {
  const lead = activeLead();
  const stream = $('#chat-stream');
  const transcript = $('#chat-transcript') || stream;
  renderChatQueue(lead, stream);
  if (typeof renderChatQueueEdit === 'function') renderChatQueueEdit(lead);
  if (typeof renderChatGoalLoop === 'function') renderChatGoalLoop(lead);
  if (!lead) {
    const emptyKey = '__chat_empty__';
    if (!force && renderCache.chat === emptyKey) return;
    renderCache.chat = emptyKey;
    if (transcript) {
      transcript.innerHTML = renderGettingStartedCardHtml({ noLeads: true });
    }
    return;
  }
  const { start: remainingOmitted, messages: msgs } = chatHistory(lead);
  const totalMsgCount = Number(lead.messageCount) || remainingOmitted + msgs.length;
  const lastM = msgs[msgs.length - 1];
  const honest = isLiveOrHonestBackend(state);
  const expKey = `${[...expandedStepMsgs].join(',')}|${[...expandedThinkMsgs].join(',')}|${[...expandedToolMsgs].join(',')}|${[...expandedToolItems].join(',')}`;
  const messagesKey = transcriptKey(msgs);
  const chatKey = `${lead.id}|${lead.provider}|${lead.customProviderId || ''}|${honest ? 1 : 0}|${totalMsgCount}|${remainingOmitted}|${messagesKey}|${expKey}`;
  if (!force && chatKey === renderCache.chat) return;

  if (!force && (hasActiveSelectionInside(stream) || stream?.querySelector?.('.chat-vault-form, .chat-signin-form :focus'))) {
    deferredChatRender = true;
    return;
  }
  deferredChatRender = false;
  const restoreLink = rememberMarkdownFocus(stream);
  renderCache.chat = chatKey;
  const cached = !force ? chatBucketCache.get(lead.id) : null;
  if (cached && cached.key === chatKey) {
    if (transcript.firstElementChild !== cached.el) {
      transcript.replaceChildren(cached.el);
      restoreLink?.();
    }
    return;
  }

  const prefixKey = transcriptKey(msgs.slice(0, -1));
  codeBlockScope = 'chat';
  // Surgical fast-path for live streaming updates (updates ONLY the last message card in place!)
  if (!force && cached && transcript.firstElementChild === cached.el && totalMsgCount > 1 && cached.expandedKey === expKey && cached.honest === honest && cached.remainingOmitted === remainingOmitted && lastM) {
    if (cached.prefixKey === prefixKey && msgs.length === cached.msgCount && cached.lastMsgId === (lastM.id || '') && cached.el.lastElementChild) {
      const liveCard = cached.el.lastElementChild;
      const panelScroll = livePanelScroll(liveCard);
      liveCard.outerHTML = renderSingleMessageHtml(lead, lastM, honest);
      restoreLivePanelScroll(cached.el.lastElementChild, panelScroll, lastM.streaming ? lastM.id : null);
      cached.key = chatKey;
      cached.messagesKey = messagesKey;
      if (!restoreLink?.()) scheduleStreamScrollBottom(stream, userSentTurn);
      return;
    }
    if (cached.messagesKey === prefixKey && msgs.length === cached.msgCount + 1 && cached.msgCount >= 2) {
      cached.el.insertAdjacentHTML('beforeend', renderSingleMessageHtml(lead, lastM, honest));
      cached.key = chatKey;
      cached.prefixKey = prefixKey;
      cached.messagesKey = messagesKey;
      cached.msgCount = msgs.length;
      cached.lastMsgId = lastM.id || '';
      if (!restoreLink) scheduleStreamScrollBottom(stream, userSentTurn);
      return;
    }
  }

  const bucket = document.createElement('div');
  bucket.className = 'chat-lead-bucket';
  bucket.dataset.bucketLead = lead.id;

  const loadEarlierHtml = remainingOmitted > 0
    ? `<div class="load-earlier-wrap"><button type="button" class="btn-ghost load-earlier-btn" data-load-earlier="${esc(lead.id)}" data-before="${remainingOmitted}">Load ${remainingOmitted} earlier message${remainingOmitted === 1 ? '' : 's'}</button></div>`
    : '';

  const gettingStartedHtml = totalMsgCount === 0 ? renderGettingStartedCardHtml({ noLeads: false, leadName: lead.name }) : '';
  bucket.innerHTML = loadEarlierHtml + gettingStartedHtml + msgs.map((m) => renderSingleMessageHtml(lead, m, honest)).join('') + (totalMsgCount <= 1 ? `
    <div class="starter-chips">
      <button type="button" class="starter-chip" data-starter="Run a checked verification suite and emit a contract receipt">Run checked verification suite</button>
      <button type="button" class="starter-chip" data-starter="Summarize current worktree diff and stage a clean PR">Audit diff &amp; stage PR</button>
      <button type="button" class="starter-chip" data-starter="Deploy production billing OAuth migration (test fail-closed gate)">Test high-stakes fail-closed gate</button>
    </div>
  ` : '');

  chatBucketCache.set(lead.id, {
    key: chatKey,
    prefixKey,
    messagesKey,
    el: bucket,
    msgCount: msgs.length,
    lastMsgId: lastM?.id || '',
    expandedKey: expKey,
    honest,
    remainingOmitted,
  });
  const panelScroll = livePanelScroll(stream);
  transcript.replaceChildren(bucket);
  restoreLivePanelScroll(bucket, panelScroll, lastM?.streaming ? lastM.id : null);

  if (restoreLink?.()) return;
  if (window.innerWidth <= 860 && !userSentTurn && msgs.length <= 2) {
    stream.scrollTop = 0;
  } else {
    scheduleStreamScrollBottom(stream, true);
  }
}

function dispatchComputers(lead) {
  return workerDispatchComputers(
    state?.workspaces || [],
    lead,
    computerInventory(state?.computers),
    state?.fleet?.computers || [],
    connectedDevicesCache || []
  );
}

function updateFolderChoices(input, scope, computerId, selectDefault = false) {
  if (input.id === 'spawn-workspace') {
    input.dataset.defaultPlaceholder ??= input.placeholder;
    input.disabled = computerId === 'auto';
    if (input.disabled) {
      input.value = '';
      input.placeholder = 'Workspace folder on selected computer';
      return;
    }
    input.placeholder = input.dataset.defaultPlaceholder ?? '';
  }
  const ws = workspaceForLead(state?.workspaces || [], scope);
  let choices = workspaceFolders(ws).filter(f => f.computerId === computerId);
  if (!choices.length && computerId && String(computerId).startsWith('pair-')) {
    const fc = (state?.fleet?.computers || []).find(c => c?.connectedPairId === computerId || c?.computerId === computerId);
    const cd = (connectedDevicesCache || []).find(d => d?.id === computerId);
    const fallback = fc?.folder || cd?.folder || '';
    if (fallback) choices = [{ computerId, path: fallback }];
  }
  const key = JSON.stringify(choices.map(f => f.path));
  if (input.list && input.dataset.folderChoices !== key) {
    input.list.replaceChildren(...choices.map(f => new Option(f.path, f.path)));
    input.dataset.folderChoices = key;
  }
  if (selectDefault && (Array.isArray(ws?.folders) || choices.length)) {
    input.value = choices.find(f => f.path === scope.workspace)?.path || choices[0]?.path || '';
  }
}

function computerProviders(comp, isRemote, isConnect) {
  const compClis = Array.isArray(comp?.clis) && comp.clis.length ? new Set(comp.clis.map((x) => String(x).toLowerCase())) : null;
  const cliMap = { claude: 'claude', codex: 'codex', antigravity: 'agy', grok: 'grok' };
  const connectSupported = new Set(['claude', 'codex', 'grok']);
  if (!compClis || compClis.has('agy') || compClis.has('gemini') || compClis.has('antigravity')) connectSupported.add('antigravity');

  const allBuiltin = Object.values(state?.providers || {})
    .filter(p => p.id !== 'ollama' && (!isRemote || p.id !== 'teci') && (!isConnect || connectSupported.has(p.id)));
  const builtin = allBuiltin.filter(p => !compClis || p.id === 'teci' || !cliMap[p.id] || compClis.has(cliMap[p.id]) || compClis.has(p.id) || (p.id === 'antigravity' && compClis.has('gemini')));
  return { allBuiltin, builtin };
}

function updateWorkerProviders(form, target, lead) {
  const select = form.querySelector('#worker-provider');
  const remote = target && target.id !== 'local';
  const { builtin } = computerProviders(target, remote, target?.isConnectWorker);
  const vendors = builtin.filter(p => p.id !== 'teci');
  const key = JSON.stringify([target?.id, vendors.map(p => [p.id, p.name])]);
  if (key === select.dataset.choices) return;
  const preferred = select.dataset.choices ? select.value : lead.provider;
  select.replaceChildren(new Option('Default vendor', ''), ...vendors.map(p => new Option(p.name, p.id)));
  select.value = vendors.some(p => p.id === preferred) ? preferred : '';
  select.dataset.choices = key;
}

function updateWorkerComputerChoices(select, lead) {
  const choices = dispatchComputers(lead);
  const form = select.form;
  select.disabled = !choices.length;
  form.querySelector('[type=submit]').disabled = !choices.length || form.dataset.submitting === 'true';
  const automatic = state?.automaticComputeManagement !== false && choices.length > 0;
  const key = JSON.stringify([automatic, computerChoicesKey(choices)]);
  const input = form.querySelector('#worker-folder');
  const refresh = (resetFolder = false) => {
    input.disabled = select.value === 'auto';
    if (input.disabled) input.value = '';
    else updateFolderChoices(input, lead, select.value, resetFolder);
    updateWorkerProviders(form, choices.find(c => c.id === select.value), lead);
  };
  if (select.dataset.choices === key) {
    refresh();
    return;
  }
  const previous = select.value;
  const options = choices.map(c => new Option(c.isConnectWorker ? `${c.name || c.id} (Connect)` : (c.name || c.id), c.id));
  if (automatic) options.unshift(new Option('Automatic', 'auto'));
  if (!options.length) options.push(new Option('No worker computers available', ''));
  select.replaceChildren(...options);
  const preserve = select.dataset.choices && options.some(option => option.value === previous);
  if (preserve) select.value = previous;
  else if (!automatic && choices.some(c => c.id === lead.computerId)) select.value = lead.computerId;
  select.dataset.choices = key;
  refresh(previous !== select.value);
  select.onchange = () => refresh(true);
}

async function dispatchWorkspaceWorker(lead, body) {
  const choices = dispatchComputers(lead);
  const computerId = body.computerId || (state?.automaticComputeManagement !== false && choices.length ? 'auto' : '') || choices.find(c => c.id === lead.computerId)?.id || choices[0]?.id;
  const chosen = choices.find(c => c.id === computerId);
  if (!chosen && !(computerId === 'auto' && choices.length && state?.automaticComputeManagement !== false)) throw new Error('No eligible worker computer selected');
  const ws = workspaceForLead(state?.workspaces || [], lead);
  const folder = computerId === 'auto' ? undefined : body.folder || (chosen.isConnectWorker ? workspaceFolderForComputer(ws, chosen.id, chosen.folder || '') : undefined);
  return api(`/api/leads/${lead.id}/dispatch-worker`, 'POST', {...body, ...(folder ? { folder } : {}), computerId, workspaceId: lead.workspaceId});
}

function renderWorkersView(force = false) {
  const lead = activeLead();
  const pane = $('#view-workers');
  if (!lead) {
    if (!force && renderCache.workers === '__workers_empty__') return;
    renderCache.workers = '__workers_empty__';
    if (pane) {
      pane.innerHTML = `<div class="pane-scroll"><div class="empty-stage-card"><h2 class="empty-stage-title">No active leads yet</h2><p class="empty-stage-desc">Spawn your first lead to inspect worker DAGs, placement, and live logs.</p><div class="empty-stage-actions"><button type="button" class="btn-primary" data-spawn-first-lead>+ Spawn Your First Lead</button></div></div></div>`;
      pane.querySelector('[data-spawn-first-lead]')?.addEventListener('click', () => openSpawnModal(false));
    }
    return;
  }
  const prov = getProviderDisplayMeta(lead.provider, lead.customProviderId);
  const workers = lead.workers || [];
  const tx = state.activationLayer || {};
  const hosted = hostedWorkerEnabled();
  const honest = isLiveOrHonestBackend();
  const workersKey = `${computerChoicesKey(dispatchComputers(lead))}|${lead.id}|${lead.name}|${lead.provider}|${lead.customProviderId || ''}|${lead.model || ''}|${lead.branch}|${lead.effort}|${getLeadFleetMode(lead)}|${getLeadFleetCustomLimit(lead) || ''}|${lead.speedTier || 'standard'}|${tx.preset}|${tx.riskContext}|${selectedWorkerKey}|${honest}|${hosted}|${state.autoManageLeads}|${workers.map((w) => `${workerPlacementFingerprint(w)}:${w.elapsedSec}:${(w.logs || []).length}`).join(',')}|${(state.leads || []).map((l) => `${l.id}:${l.provider}:${l.customProviderId || ''}:${l.name}:${l.model || ''}:${(l.workers || []).length}:${l.offloadPct}:${l.workers?.[0]?.provider || ''}`).join(',')}`;
  const previousForm = $('#worker-dispatch-form');
  if (!force && workersKey === renderCache.workers && previousForm) {
    updateWorkerComputerChoices(previousForm.querySelector('#worker-computer'), lead);
    return;
  }
  const retainedForm = previousForm?.dataset.leadId === lead.id ? previousForm : null;
  const focused = retainedForm?.contains(document.activeElement) ? document.activeElement : null;
  renderCache.workers = workersKey;

  const cols = Math.max(1, Math.min(workers.length, 4));
  const topRowWorkers = workers.slice(0, cols);

  const workerKey = (w, i) => String(w.id || `${lead.id}-w-${w.name}-${i}`);
  let selectedIdx = workers.findIndex((w, i) => workerKey(w, i) === selectedWorkerKey);
  if (selectedIdx < 0 && workers.length) {
    selectedIdx = 0;
    selectedWorkerKey = workerKey(workers[0], 0);
  }
  const selectedWorker = workers[selectedIdx] || null;

  // Collective SVG fan-out curves (Mind hue / Collective white / Amber running — zero green)
  const paths = topRowWorkers.map((w, i) => {
    const xEnd = ((i + 0.5) / cols) * 100;
    const isRunning = w.status === 'running';
    const isSel = i === selectedIdx;
    const workerProvId = String(w.provider || lead.provider || '').replace(/[^a-z0-9_-]/gi, '');
    const stroke = isRunning ? 'var(--amber)' : (w.placement === 'teci' ? 'var(--collective)' : `var(--mind-${workerProvId}, var(--collective))`);
    const cls = isRunning ? 'class="dag-edge-running"' : '';
    const opacity = isSel ? '0.92' : (isRunning ? '0.86' : '0.42');
    const width = isSel ? '2.2' : (isRunning ? '2' : '1.5');
    const dot = isRunning
      ? `<circle cx="${xEnd}" cy="35" r="${isSel ? '2.5' : '2.1'}" fill="var(--amber)"/>`
      : `<circle cx="${xEnd}" cy="35" r="${isSel ? '2.3' : '1.6'}" fill="${stroke}" fill-opacity="${isSel ? '0.95' : '0.65'}"/>`;
    return `
      <path ${cls} d="M 50 0 C 50 19, ${xEnd} 15, ${xEnd} 35" fill="none" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${width}" vector-effect="non-scaling-stroke"/>
      ${dot}
    `;
  }).join('');

  const getWorkerLogLines = (w) => (Array.isArray(w.logs) && w.logs.length
    ? w.logs
    : [
        `[preflight] ${w.name} contract checks verified (${(w.checks || []).length} checks)`,
        `[route] placement=${w.placement || 'teci'} · ${w.kvSavings || 'standard context'} · elapsed=${w.elapsedSec ?? 0}s`,
        `[status] ${w.status === 'running' ? 'active execution in progress…' : 'completed cleanly ✓'}`,
      ]);
  const renderInspectorLogs = (w) => getWorkerLogLines(w).map((ln, idx) => {
    const low = String(ln).toLowerCase();
    const cls = ln.includes('✓') || low.includes('pass') || low.includes('ok') || low.includes('complete')
      ? 'worker-log-ok'
      : (low.includes('warn') || low.includes('running') || low.includes('fail-closed') ? 'worker-log-warn' : '');
    return `<div class="worker-log-line"><span class="worker-log-num">${String(idx + 1).padStart(2, '0')}</span><span class="${cls}">${esc(ln)}</span></div>`;
  }).join('');
  let selectedLogCopyId = '';
  if (selectedWorker) {
    selectedLogCopyId = `workers-log-${lead.id}-${selectedWorker.id || selectedIdx}`;
    codeBlockMap.set(selectedLogCopyId, getWorkerLogLines(selectedWorker).join('\n'));
  }

  const isTeciPlacement = (w) => w?.placement === 'teci' || w?.placement === 'teci-api';
  const isPreviewWorker = (w) => Boolean(w?.preview === true || String(w?.placement).toLowerCase() === 'preview');
  const placementLabel = (worker) => {
    if (isPreviewWorker(worker)) return 'Preview only';
    switch (worker.placement) {
      case 'remote': return 'Remote';
      case 'teci-api': return 'TECI API';
      case 'teci': return `TECI ${worker.nodes || 16}n`;
      case 'frontier': return 'Frontier';
      case 'local': return 'Local';
      default: return worker.placement || 'Unknown';
    }
  };
  const allComps = state?.computers || [];
  const effectiveCompChoices = launchComputers(lead);
  const dispatchDisabled = effectiveCompChoices.length ? '' : 'disabled';

  pane.innerHTML = `
    <div class="pane-scroll">
      <div class="panel-card">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">TEHarness Checked Worker DAG — ${esc(lead.name)}</h2>
            <div class="panel-sub">${esc(lead.branch)} · Open f(x) Preflight Hook · t(x) preset: ${esc(tx.preset || 'auto')} · click a worker to inspect logs</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button id="btn-dispatch-local" ${dispatchDisabled} class="btn-primary" type="button">+ Dispatch Local Worker</button>
            ${hosted ? `<button id="btn-dispatch-teci-api" ${dispatchDisabled} class="btn-ghost" type="button">+ Opt-In TECI API Worker</button>` : ''}
          </div>
        </div>

        <form id="worker-dispatch-form" class="worker-dispatch-bar" data-lead-id="${esc(lead.id)}" aria-label="Dispatch Multi-Computer Worker">
          <select id="worker-computer" class="field-input worker-dispatch-select" aria-label="Target Worker Computer"></select>
          <select id="worker-provider" class="field-input worker-dispatch-select" aria-label="Worker vendor"></select>
          <input id="worker-folder" class="field-input mono-code worker-dispatch-folder" type="text" value="${esc(lead.workspace || '~/workspace/teharness')}" placeholder="Target folder" list="worker-folder-options" aria-label="Target Worker Folder"><datalist id="worker-folder-options"></datalist>
          <input id="worker-objective" class="field-input worker-dispatch-obj" type="text" placeholder="Worker objective (e.g. run unit tests on build box)…" aria-label="Worker Objective">
          <button id="btn-dispatch-custom-worker" ${dispatchDisabled} class="btn-primary" type="submit">+ Dispatch Worker</button>
        </form>

        <div class="dag-stage">
          <div class="dag-tier-root">
            <span class="prov-pill prov-${esc(lead.provider)}">${esc(prov.short)}</span>
            <strong>${esc(lead.name)}</strong>
            <span class="msg-meta-quiet">${esc(lead.effort || 'high')} · Fleet ${esc(getParallelismLabel(getLeadFleetMode(lead), getLeadFleetCustomLimit(lead)))}${lead.speedTier && lead.speedTier !== 'standard' ? ` · ${esc(SPEED_TIER_LABELS[lead.speedTier] || lead.speedTier)}` : ''}</span>
          </div>
          <svg class="dag-svg-wrap" viewBox="0 0 100 22" preserveAspectRatio="none" style="height:22px" aria-hidden="true">
            <line x1="50" y1="0" x2="50" y2="22" stroke="var(--border-strong)" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
          </svg>
          <div class="dag-tier-gate">
            <span>t(x) Activation Gate + Preflight</span>
            <span>·</span>
            <span>preset: ${esc(tx.preset || 'auto')}</span>
            <span>·</span>
            <span>risk: ${esc(tx.riskContext || 'standard')}</span>
          </div>
          ${workers.length ? `
            <svg class="dag-svg-wrap" viewBox="0 0 100 38" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>
            <div class="dag-grid" style="--dag-cols:${cols}">
              ${workers.map((w, idx) => {
                const isRunning = w.status === 'running';
                const isPrev = isPreviewWorker(w);
                const key = workerKey(w, idx);
                const isSel = idx === selectedIdx;
                const isApi = isTeciPlacement(w);
                const compLabel = w.computerName || allComps.find((c) => c.id === w.computerId)?.name || w.computerId || 'This computer';
                const folderLabel = w.folder || lead.workspace || '~/workspace/teharness';
                const wProvId = w.provider || lead.provider;
                const wProvMeta = getProviderDisplayMeta(wProvId, wProvId === lead.provider ? lead.customProviderId : null);
                const modelChip = w.modelLabel || w.model || '';
                const failoverChip = w.failover?.fromProvider && w.failover.fromProvider !== wProvId
                  ? `failover from ${getProviderDisplayMeta(w.failover.fromProvider).short}`
                  : '';
                return `
                  <button type="button" class="worker-node ${isApi ? 'is-teci' : ''} ${isRunning ? 'is-running' : ''} ${isSel ? 'is-selected' : ''}" data-worker-key="${esc(key)}" aria-pressed="${isSel}">
                    <div class="worker-eyebrow">
                      <span class="worker-status-tag ${isRunning ? 'is-running' : ''}">
                        <span class="worker-status-dot"></span>
                        <span>${esc(workerStatusLabel(w))}</span>
                      </span>
                      <span style="display:inline-flex;align-items:center;gap:4px">
                        ${isRunning && w.id ? `<span class="worker-stop-btn" role="button" tabindex="0" data-stop-worker="${esc(w.id)}" title="Stop running worker">■ Stop</span>` : ''}
                        <span class="worker-badge ${isPrev ? 'wb-preview' : (isApi ? 'wb-teci' : 'wb-frontier')}">${esc(placementLabel(w))}</span>
                      </span>
                    </div>
                    <div class="worker-name" title="${esc(w.name)}">${esc(w.name)}</div>
                    <div class="worker-target-meta" title="${esc(compLabel)} · ${esc(folderLabel)}"><span class="prov-pill prov-${esc(wProvId)}">${esc(wProvMeta.short)}</span><span class="worker-placement-pill">@${esc(compLabel)} · ${esc(folderLabel)}</span></div>
                    <div class="panel-sub">${esc(w.role)}${modelChip ? ` · ${esc(modelChip)}` : ''}${failoverChip ? ` · ${esc(failoverChip)}` : ''}${w.kvSavings ? ` · ${esc(w.kvSavings)}` : ''} · ${w.elapsedSec ?? 0}s</div>
                    ${renderWorkerReset(lead, w)}
                    <div class="check-line">${renderWorkerChecks(w)}</div>
                  </button>
                `;
              }).join('')}
            </div>

            ${selectedWorker ? `
              <section id="worker-inspector" class="worker-inspector" aria-label="Selected Worker Inspector">
                <div class="worker-inspector-head">
                  <div class="worker-inspector-title">
                    <span class="worker-status-tag ${selectedWorker.status === 'running' ? 'is-running' : ''}">
                      <span class="worker-status-dot"></span>
                      <span>${esc(workerStatusLabel(selectedWorker))}</span>
                    </span>
                    <span class="prov-pill prov-${esc(selectedWorker.provider || lead.provider)}">${esc(getProviderDisplayMeta(selectedWorker.provider || lead.provider, (selectedWorker.provider || lead.provider) === lead.provider ? lead.customProviderId : null).short)}</span>
                    <span>${esc(selectedWorker.name)}</span>
                    <span class="worker-badge ${isPreviewWorker(selectedWorker) ? 'wb-preview' : (isTeciPlacement(selectedWorker) ? 'wb-teci' : 'wb-frontier')}">${esc(placementLabel(selectedWorker))}</span>
                    ${selectedWorker.status === 'running' && selectedWorker.id ? `<button type="button" class="worker-stop-btn" data-stop-worker="${esc(selectedWorker.id)}">■ Stop Worker</button>` : ''}
                  </div>
                  <div class="worker-inspector-stats">
                    <span class="worker-placement-pill">@${esc(selectedWorker.computerName || allComps.find((c) => c.id === selectedWorker.computerId)?.name || 'This computer')} · ${esc(selectedWorker.folder || lead.workspace || '')}</span>
                    <span>${esc(selectedWorker.role || 'Worker')}</span>
                    ${(selectedWorker.modelLabel || selectedWorker.model) ? `<span>·</span><span>${esc(selectedWorker.modelLabel || selectedWorker.model)}</span>` : ''}
                    ${selectedWorker.kvSavings ? `<span>·</span><span>${esc(selectedWorker.kvSavings)}</span>` : ''}
                    <span>·</span>
                    <span>${selectedWorker.elapsedSec ?? 0}s</span>
                    <button type="button" class="code-copy-btn worker-copy-log-btn" data-copy-code="${esc(selectedLogCopyId)}">Copy Log</button>
                  </div>
                </div>
                <div class="worker-inspector-body">
                  ${renderWorkerReset(lead, selectedWorker)}
                  <div class="check-line">${renderWorkerChecks(selectedWorker)}</div>
                  <div class="worker-logs-term" role="log" aria-label="Worker Logs">${renderInspectorLogs(selectedWorker)}</div>
                </div>
              </section>
            ` : ''}
          ` : !effectiveCompChoices.length ? '<p class="panel-sub">No worker computers available.</p>' : `<p class="panel-sub">No workers yet — click "+ Dispatch Local Worker" or use the Dispatch bar above.</p>`}
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-head">
          <h2 class="panel-title">All Individual Leads Overview</h2>
          <span class="panel-sub">Direct Mode</span>
        </div>
        <div class="table-scroll">
          <table class="lcb-table">
            <thead><tr><th>Provider</th><th>Lead</th><th>Branch</th><th>Workers</th><th>Offload</th><th>${honest ? 'Tokens' : 'Frontier Saved'}</th></tr></thead>
            <tbody>
              ${(state.leads || []).map((l) => {
                const p = getProviderDisplayMeta(l.provider, l.customProviderId);
                const rTok = Number(l.tokensUsed || l.cliTokens || 0);
                const isCur = l.id === lead.id;
                const liveW = (l.workers || []).find((w) => w.status === 'running') || (l.workers || [])[0];
                const failoverBadge = liveW?.provider && liveW.provider !== l.provider
                  ? ` <span class="msg-meta-quiet" title="Worker failed over to ${esc(getProviderDisplayMeta(liveW.provider).name)}">→ ${esc(getProviderDisplayMeta(liveW.provider).short)}</span>`
                  : '';
                return `<tr class="lead-overview-row${isCur ? ' is-active' : ''}" data-switch-lead="${esc(l.id)}" tabindex="0" role="button" aria-label="Switch to ${esc(l.name)}"${isCur ? ' aria-current="true"' : ''}>
                  <td><span class="prov-pill prov-${esc(l.provider)}">${esc(p.short)}</span>${failoverBadge}</td>
                  <td><strong>${isCur ? '▸ ' : ''}${esc(l.name)}</strong></td>
                  <td class="mono-code">${esc(l.branch)}</td>
                  <td>${(l.workers || []).length}</td>
                  <td>${l.offloadPct ?? 0}%</td>
                  <td>${honest ? (rTok > 0 ? `${fmtTok(rTok)} tok` : formatSavedTokens({ frontierTokensSavedK: l.tokensSavedK ?? 0 })) : (l.tokensSavedK ? `-${formatSavedTokens({ frontierTokensSavedK: l.tokensSavedK })}` : '0 tok')}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  pane.querySelectorAll('[data-stop-worker]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const wid = btn.dataset.stopWorker;
      api(`/api/leads/${lead.id}/workers/${encodeURIComponent(wid)}/stop`, 'POST', {})
        .then(() => showToast(`Stopped worker ${wid}`))
        .catch((err) => showToast(err.message));
    });
  });
  if (retainedForm) {
    $('#worker-dispatch-form').replaceWith(retainedForm);
    if (focused) focused.focus({ preventScroll: true });
  }
  const form = $('#worker-dispatch-form');
  updateWorkerComputerChoices(form.querySelector('#worker-computer'), lead);
  form.onsubmit = (e) => {
    e.preventDefault();
    const computerId = form.querySelector('#worker-computer').value;
    if (!computerId) { showToast('Choose an available workspace computer'); return; }
    const folder = form.querySelector('#worker-folder').value.trim() || lead.workspace;
    const input = form.querySelector('#worker-objective');
    const draft = input.value;
    const objective = draft.trim() || 'Checked verification task';
    const submit = form.querySelector('[type=submit]');
    if (submit.disabled) return;
    form.dataset.submitting = 'true';
    submit.disabled = true;
    dispatchWorkspaceWorker(lead, { computerId, folder, objective, provider: form.querySelector('#worker-provider').value || undefined, kind: 'local' })
      .then((res) => {
        if (input.value === draft) input.value = '';
        const w = res?.worker;
        showToast(w?.preview ? `Dispatched preview-only worker on ${w.computerName || computerId}` : `Dispatched worker on ${w?.computerName || computerId}`);
      })
      .catch((err) => showToast(`Worker refused: ${err.message}`))
      .finally(() => {
        delete form.dataset.submitting;
        submit.disabled = form.querySelector('#worker-computer').disabled;
      });
  };
  pane.querySelectorAll('[data-worker-key]').forEach((node) => {
    node.addEventListener('click', () => {
      selectedWorkerKey = node.dataset.workerKey;
      renderWorkersView(true);
    });
  });
  $('#btn-dispatch-local')?.addEventListener('click', () => {
    form.requestSubmit();
  });
  $('#btn-dispatch-teci-api')?.addEventListener('click', () => {
    if (!hostedWorkerEnabled()) return;
    dispatchWorkspaceWorker(lead, { kind: 'teci-api' })
      .then((res) => showToast(res?.worker?.status === 'done' ? 'Dispatched Opt-In TECI API worker' : 'Hosted worker did not complete'))
      .catch((err) => showToast(err.message));
  });
  pane.querySelectorAll('[data-copy-code]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const text = codeBlockMap.get(btn.dataset.copyCode);
      if (text == null) return;
      const ok = await copyTextToClipboard(text);
      if (ok) {
        flashCopyButton(btn);
        showToast('Copied worker log to clipboard');
      } else {
        showToast('Copy failed — select and copy manually');
      }
    });
  });
  pane.querySelectorAll('[data-switch-lead]').forEach((row) => {
    row.addEventListener('click', () => {
      switchActiveLeadOptimistic(row.dataset.switchLead);
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        switchActiveLeadOptimistic(row.dataset.switchLead);
      }
    });
  });
}

function renderDiffHunkWithLineNumbers(hunk, lang = 'js') {
  let oldLn = 1;
  let newLn = 1;
  const rows = String(hunk || '').split('\n').map((ln) => {
    const m = ln.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (m) {
      oldLn = Number(m[1]);
      newLn = Number(m[2]);
      return `<div class="diff-line-row diff-hunk"><span class="diff-ln">…</span><span class="diff-ln">…</span><span class="diff-txt">${esc(ln)}</span></div>`;
    }
    if (ln.startsWith('+')) {
      const body = highlightCodeLine(ln.slice(1), lang);
      const row = `<div class="diff-line-row diff-add"><span class="diff-ln"></span><span class="diff-ln">${newLn}</span><span class="diff-txt"><span class="diff-sigil">+</span>${body}</span></div>`;
      newLn += 1;
      return row;
    }
    if (ln.startsWith('-')) {
      const body = highlightCodeLine(ln.slice(1), lang);
      const row = `<div class="diff-line-row diff-del"><span class="diff-ln">${oldLn}</span><span class="diff-ln"></span><span class="diff-txt"><span class="diff-sigil">-</span>${body}</span></div>`;
      oldLn += 1;
      return row;
    }
    const codePart = ln.startsWith(' ') ? ln.slice(1) : ln;
    const body = highlightCodeLine(codePart, lang);
    const row = `<div class="diff-line-row"><span class="diff-ln">${oldLn}</span><span class="diff-ln">${newLn}</span><span class="diff-txt"><span class="diff-sigil"> </span>${body}</span></div>`;
    oldLn += 1;
    newLn += 1;
    return row;
  }).join('');
  return `<div class="diff-lines-inner">${rows}</div>`;
}

function renderDiffSplitSideBySide(hunk, lang = 'js') {
  let oldLn = 1;
  let newLn = 1;
  const lines = String(hunk || '').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const ln = lines[i];
    const m = ln.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (m) {
      oldLn = Number(m[1]);
      newLn = Number(m[2]);
      out.push(`<div class="diff-sbs-hunk">${esc(ln)}</div>`);
      i += 1;
      continue;
    }
    if (ln.startsWith('-') || ln.startsWith('+')) {
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].startsWith('-')) {
        dels.push({ ln: oldLn++, text: lines[i].slice(1) });
        i += 1;
      }
      while (i < lines.length && lines[i].startsWith('+')) {
        adds.push({ ln: newLn++, text: lines[i].slice(1) });
        i += 1;
      }
      const rows = Math.max(dels.length, adds.length);
      for (let r = 0; r < rows; r += 1) {
        const d = dels[r];
        const a = adds[r];
        const leftCell = d
          ? `<div class="diff-sbs-cell diff-del"><span class="diff-ln">${d.ln}</span><span class="diff-sbs-txt"><span class="diff-sigil">-</span>${highlightCodeLine(d.text, lang)}</span></div>`
          : `<div class="diff-sbs-cell diff-sbs-empty"><span class="diff-ln"></span><span class="diff-sbs-txt"></span></div>`;
        const rightCell = a
          ? `<div class="diff-sbs-cell diff-add"><span class="diff-ln">${a.ln}</span><span class="diff-sbs-txt"><span class="diff-sigil">+</span>${highlightCodeLine(a.text, lang)}</span></div>`
          : `<div class="diff-sbs-cell diff-sbs-empty"><span class="diff-ln"></span><span class="diff-sbs-txt"></span></div>`;
        out.push(`<div class="diff-sbs-row">${leftCell}${rightCell}</div>`);
      }
      continue;
    }
    const codePart = ln.startsWith(' ') ? ln.slice(1) : ln;
    const hl = highlightCodeLine(codePart, lang);
    out.push(`
      <div class="diff-sbs-row">
        <div class="diff-sbs-cell"><span class="diff-ln">${oldLn}</span><span class="diff-sbs-txt"><span class="diff-sigil"> </span>${hl}</span></div>
        <div class="diff-sbs-cell"><span class="diff-ln">${newLn}</span><span class="diff-sbs-txt"><span class="diff-sigil"> </span>${hl}</span></div>
      </div>
    `);
    oldLn += 1;
    newLn += 1;
    i += 1;
  }

  return `<div class="diff-sbs-grid"><div class="diff-sbs-colheads"><span class="diff-sbs-colhead">BEFORE (BASE)</span><span class="diff-sbs-colhead">AFTER (WORKTREE)</span></div>${out.join('')}</div>`;
}

function renderDiffsView(force = false) {
  const lead = activeLead();
  const pane = $('#view-diffs');
  if (!lead) {
    if (!force && renderCache.diffs === '__diffs_empty__') return;
    renderCache.diffs = '__diffs_empty__';
    if (pane) {
      pane.innerHTML = `<div class="pane-scroll"><div class="empty-stage-card"><h2 class="empty-stage-title">No active leads yet</h2><p class="empty-stage-desc">Spawn your first lead to review unified or side-by-side worktree diffs and stage PRs.</p><div class="empty-stage-actions"><button type="button" class="btn-primary" data-spawn-first-lead>+ Spawn Your First Lead</button></div></div></div>`;
      pane.querySelector('[data-spawn-first-lead]')?.addEventListener('click', () => openSpawnModal(false));
    }
    return;
  }
  const diffs = lead.diffs || [];
  const filterQ = diffFileFilter.trim().toLowerCase();
  const filteredDiffs = diffs
    .map((d, origIdx) => ({ d, origIdx }))
    .filter(({ d }) => !filterQ || String(d.file || '').toLowerCase().includes(filterQ));
  let safeIdx = Math.min(selectedDiffIdx, Math.max(0, diffs.length - 1));
  if (filteredDiffs.length && !filteredDiffs.some((x) => x.origIdx === safeIdx)) {
    safeIdx = filteredDiffs[0].origIdx;
  }
  const activeDiff = filteredDiffs.length ? (diffs[safeIdx] || null) : null;
  const diffsKey = `${diffPaneFingerprint(lead)}|${safeIdx}|${diffViewMode}|${filterQ}`;
  if (!force && diffsKey === renderCache.diffs) return;
  const filterWasFocused = document.activeElement?.id === 'diff-filter';
  const filterSelStart = filterWasFocused ? document.activeElement.selectionStart : null;
  const filterSelEnd = filterWasFocused ? document.activeElement.selectionEnd : null;
  renderCache.diffs = diffsKey;

  const activeLang = activeDiff ? langFromFile(activeDiff.file) : 'js';
  const totalAdd = diffs.reduce((acc, d) => acc + Number(d.added || 0), 0);
  const totalDel = diffs.reduce((acc, d) => acc + Number(d.removed || 0), 0);

  pane.innerHTML = `
    <div class="pane-scroll">
      <div class="section-head">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <h2 class="panel-title">Git Worktree Diffs — ${esc(lead.branch)}</h2>
            ${lead.isGitRepo ? `<span class="status-chip chip-ok">Live Git</span>` : ''}
          </div>
          <div class="panel-sub">${esc(lead.workspace)} · ${diffs.length} changed file${diffs.length === 1 ? '' : 's'} · +${totalAdd} -${totalDel}${lead.gitExcludedCredentialsCount ? ` · ${lead.gitExcludedCredentialsCount} secret file fenced` : ''}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          ${lead.isGitRepo ? `<button id="btn-create-worktree" class="btn-ghost" type="button" title="Create isolated git worktree for this lead">+ Worktree</button>` : ''}
          ${activeDiff ? `<button id="btn-ask-about-file" class="btn-ghost" type="button">Ask Lead About File</button>` : ''}
          ${lead.prStatus
            ? `<span class="status-chip chip-ok">✓ ${esc(lead.prStatus.summary || `Staged on ${lead.branch} — ready to push`)}</span>`
            : `<button id="btn-stage-pr" class="btn-primary" type="button">Stage &amp; Prepare PR</button>`}
        </div>
      </div>

      ${diffs.length ? `
        <div class="diff-split ${diffViewMode === 'split' ? 'is-sbs' : ''}">
          <nav class="diff-files-nav" aria-label="Changed Files">
            <div class="diff-nav-summary">
              <span>${filteredDiffs.length}/${diffs.length} file${diffs.length === 1 ? '' : 's'}</span>
              <span><span class="diff-add-num">+${totalAdd}</span> <span class="diff-del-num">-${totalDel}</span></span>
            </div>
            <input id="diff-filter" class="diff-filter-input" type="search" autocomplete="off" spellcheck="false" placeholder="Filter files…" value="${esc(diffFileFilter)}" aria-label="Filter changed files">
            ${filteredDiffs.length ? filteredDiffs.map(({ d, origIdx }) => {
              const parts = String(d.file || '').split('/');
              const base = parts.pop() || d.file;
              const dir = parts.join('/') || '.';
              const tot = Math.max(1, Number(d.added || 0) + Number(d.removed || 0));
              const addW = Math.round((Number(d.added || 0) / tot) * 100);
              const delW = 100 - addW;
              return `
                <button type="button" class="diff-file-btn ${origIdx === safeIdx ? 'active' : ''}" data-diff-idx="${origIdx}" title="${esc(d.file)}">
                  <span class="diff-file-name">${esc(base)}</span>
                  <span class="diff-file-dir">${esc(dir)}</span>
                  <span class="diff-file-stat-row">
                    <span><span class="diff-add-num">+${d.added}</span> <span class="diff-del-num">-${d.removed}</span></span>
                    <span class="diff-stat-bar"><span class="diff-stat-add" style="width:${addW}%"></span><span class="diff-stat-del" style="width:${delW}%"></span></span>
                  </span>
                </button>
              `;
            }).join('') : `<div class="diff-filter-empty">No files match "${esc(diffFileFilter)}"</div>`}
          </nav>
          ${activeDiff ? `
            <div class="diff-file-card">
              <div class="diff-file-head">
                <span class="diff-head-path" title="${esc(activeDiff.file)}">${esc(activeDiff.file)}</span>
                <span class="diff-head-badges">
                  <button type="button" id="btn-copy-diff" class="code-copy-btn">Copy Diff</button>
                  <div class="diff-mode-seg" role="group" aria-label="Diff View Mode">
                    <button type="button" class="diff-mode-btn ${diffViewMode === 'unified' ? 'active' : ''}" data-diff-mode="unified" aria-pressed="${diffViewMode === 'unified'}">Unified</button>
                    <button type="button" class="diff-mode-btn ${diffViewMode === 'split' ? 'active' : ''}" data-diff-mode="split" aria-pressed="${diffViewMode === 'split'}">Split</button>
                  </div>
                  <span class="diff-status-pill">${esc(activeDiff.status || 'modified')}</span>
                  <span><span class="diff-add-num">+${activeDiff.added}</span> <span class="diff-del-num">-${activeDiff.removed}</span></span>
                </span>
              </div>
              <div class="diff-code">${diffViewMode === 'split' ? renderDiffSplitSideBySide(activeDiff.hunk, activeLang) : renderDiffHunkWithLineNumbers(activeDiff.hunk, activeLang)}</div>
            </div>
          ` : '<div class="panel-card"><p class="panel-sub">No diff selected — clear the file filter to view all changes.</p></div>'}
        </div>
      ` : '<div class="panel-card"><p class="panel-sub">Clean worktree — zero uncommitted edits on this branch.</p></div>'}
    </div>
  `;

  const filterEl = $('#diff-filter');
  if (filterEl) {
    if (filterWasFocused) {
      filterEl.focus({ preventScroll: true });
      if (filterSelStart != null && filterSelEnd != null) {
        try { filterEl.setSelectionRange(filterSelStart, filterSelEnd); } catch {}
      }
    }
    filterEl.addEventListener('input', (e) => {
      diffFileFilter = e.target.value || '';
      renderDiffsView(true);
    });
  }
  $('#btn-copy-diff')?.addEventListener('click', async () => {
    if (!activeDiff) return;
    const rawDiff = activeDiff.hunk || `--- ${activeDiff.file}`;
    const ok = await copyTextToClipboard(rawDiff);
    if (ok) {
      flashCopyButton($('#btn-copy-diff'));
      showToast(`Copied diff for ${activeDiff.file}`);
    } else {
      showToast('Copy failed — select and copy manually');
    }
  });

  pane.querySelectorAll('[data-diff-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedDiffIdx = Number(btn.dataset.diffIdx);
      renderDiffsView(true);
    });
  });
  pane.querySelectorAll('[data-diff-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      diffViewMode = btn.dataset.diffMode === 'split' ? 'split' : 'unified';
      try { localStorage.setItem(STORAGE_KEYS.diffMode, diffViewMode); } catch {}
      renderDiffsView(true);
    });
  });
  $('#btn-ask-about-file')?.addEventListener('click', () => {
    switchView('chat');
    $('#main-input').value = `Review ${activeDiff.file} and verify edge cases before creating the PR.`;
    recordDraft($('#main-input'));
    $('#main-input').focus();
  });
  $('#btn-create-worktree')?.addEventListener('click', () => {
    api(`/api/leads/${lead.id}/worktree`, 'POST', { repoRoot: lead.workspace, ref: 'HEAD' })
      .then((res) => showToast(`Isolated worktree ready (${res?.branch || lead.branch})`))
      .catch((err) => showToast(err.message));
  });
  $('#btn-stage-pr')?.addEventListener('click', () => {
    api(`/api/leads/${lead.id}/pr`, 'POST', {})
      .then((res) => showToast(res?.summary || `Staged on ${lead.branch} — ready to push & open PR`))
      .catch((err) => showToast(err.message));
  });
}

function fmtSignalTag(label, val) {
  if (!val) return '';
  const sign = val > 0 ? '+' : '';
  return `<span>${label} ${sign}${Number(val).toFixed(2)}</span>`;
}


// ---------------------------------------------------------------------------
// Autonomous System Doctor View (Always-On 3-Role Supervisor & Strong Tiers)
// ---------------------------------------------------------------------------
function fetchDoctorConnectedComputers(force = false, announce = false) {
  if (connectedDevicesInflight) return connectedDevicesInflight;
  if (!force && connectedDevicesFetchedAt && (Date.now() - connectedDevicesFetchedAt) < 15_000) return Promise.resolve();
  const ep = force ? '/api/computers/resources?refresh=1' : '/api/computers/resources';
  connectedDevicesInflight = api(ep).then((result) => {
    if (Array.isArray(result?.devices)) {
      replaceConnectedDevices(result.devices);
    }
    if (result?.resourcesById && typeof result.resourcesById === 'object') {
      connectedResourcesById = result.resourcesById;
    }
    connectedDevicesError = result?.brokerError
      ? 'Connect broker unavailable. Showing the local computer and known paired computers.'
      : null;
    connectedDevicesFetchedAt = Date.now();
    if (announce) {
      const merged = getAllDoctorComputers();
      const onlineCount = merged.filter((c) => c.online).length;
      showToast(`Connected computers & resources refreshed · ${onlineCount}/${merged.length} online`);
    }
    if (activeView === 'doctor') renderDoctorView(true);
  }).catch(() => {
    connectedDevicesError = 'Connect broker unavailable. Showing the local computer and known paired computers.';
    connectedDevicesFetchedAt = Date.now();
    if (announce) showToast('Could not probe computer resources — showing cached inventory');
    if (activeView === 'doctor') renderDoctorView(true);
  }).finally(() => {
    connectedDevicesInflight = null;
  });
  return connectedDevicesInflight;
}

function getAllDoctorComputers() {
  return allConnectedComputers({
    configured: state?.computers || [],
    fleetComputers: state?.fleet?.computers || [],
    connectDevices: connectedDevicesCache,
    resourcesById: connectedResourcesById,
    launchComputers: state?.launchStatus?.computers || [],
    localTelemetry: state?.telemetry || null,
    workspaces: state?.workspaces || [],
    localComputerId: state?.fleet?.localComputerId || null,
  });
}

function formatComputerResources(comp) {
  return formatComputerResourcesSummary(comp?.resources, { compact: false });
}

let launchWorkspaceId = '';
let launchComputerId = '';

function currentLaunchCapacity() {
  return launchCapacity(state, { workspaceId: launchWorkspaceId, computerId: launchComputerId }, getAllDoctorComputers());
}

function launchScopePath() {
  return '/api/launch-limits?' + new URLSearchParams({ workspaceId: launchWorkspaceId, computerId: launchComputerId });
}

// One row per computer: name, CPU against its limit, load per CPU against its limit, CLIs running, and the scheduler's
// verdict. The whole row is a button that selects the computer (and clears the selection when pressed again).
function renderLaunchTarget(comp, { selected = false } = {}) {
  const pill = { ready: 'Ready', waiting: 'Waiting', offline: 'Offline', unknown: 'Unknown' }[comp.state];
  const cpuOff = comp.cpuLimit === 100;
  const cpuOver = !cpuOff && Number.isFinite(comp.cpuPercent) && comp.cpuPercent > comp.cpuLimit;
  const loadOver = Number.isFinite(comp.loadPerCore) && comp.loadPerCore >= comp.loadLimit;
  const fill = Number.isFinite(comp.cpuPercent) ? Math.min(100, Math.max(0, comp.cpuPercent)) : 0;
  const capFull = comp.slotCap && comp.slotCap.used >= comp.slotCap.limit;
  return `<li class="launch-target" data-state="${esc(comp.state)}">
    <button class="launch-target-btn" type="button" data-launch-computer="${esc(comp.id)}"${selected ? ' aria-current="true"' : ''}
      aria-label="${esc(`${comp.name}: ${pill}${comp.reason ? '. ' + comp.reason : ''}`)}">
      <span class="launch-cell launch-cell-name"><strong>${esc(comp.baseName || comp.name)}</strong>${comp.routeTag ? `<span class="launch-route">${esc(comp.routeTag)}</span>` : ''}</span>
      <span class="launch-cell launch-cell-cpu">
        <span class="launch-cell-label">CPU</span>
        <span class="launch-bar${cpuOver ? ' is-over' : ''}" aria-hidden="true">
          <span class="launch-bar-fill" style="width:${fill}%"></span>
          ${cpuOff ? '' : `<span class="launch-bar-limit" style="left:${Math.min(100, Math.max(0, comp.cpuLimit))}%"></span>`}
        </span>
        <span class="launch-num${cpuOver ? ' launch-full' : ''}">${esc(formatLaunchPercent(comp.cpuPercent))}<small> / ${esc(cpuOff ? 'off' : formatLaunchCpuLimit(comp.cpuLimit))}</small></span>
      </span>
      <span class="launch-cell launch-cell-load"><span class="launch-cell-label">Load</span><span class="launch-num${loadOver ? ' launch-full' : ''}">${esc(Number.isFinite(comp.loadPerCore) ? comp.loadPerCore.toFixed(2) : formatLaunchLoad(comp.loadPerCore))}<small> / ${esc(formatLaunchLoad(comp.loadLimit))}</small></span></span>
      <span class="launch-cell launch-cell-clis"><span class="launch-cell-label">CLIs</span><span class="launch-num">${esc(comp.used)}${comp.slotCap ? `<small${capFull ? ' class="launch-full"' : ''}> · cap ${esc(comp.slotCap.used)}/${esc(comp.slotCap.limit)}</small>` : ''}${comp.waiting ? `<small class="launch-full"> · ${esc(comp.waiting)} waiting</small>` : ''}</span></span>
      <span class="launch-cell launch-cell-status"><span class="launch-pill" data-state="${esc(comp.state)}">${esc(pill)}</span></span>
      ${comp.reason && comp.state !== 'offline' ? `<span class="launch-target-reason">${esc(comp.reason)}</span>` : ''}
    </button>
  </li>`;
}

function renderLaunchScopeControls({ workspaces, computers }) {
  const workspaceOptions = workspaces.map(ws =>
    `<option value="${esc(ws.id)}"${ws.id === launchWorkspaceId ? ' selected' : ''}>${esc(ws.name)}</option>`).join('');
  const computerOptions = computers.map(comp =>
    `<option value="${esc(comp.id)}"${comp.id === launchComputerId ? ' selected' : ''}>${esc(comp.name)}${comp.status === 'offline' ? ' (offline)' : ''}</option>`).join('');
  return `<label class="sr-only" for="launch-workspace">Workspace</label>
    <select class="launch-select" id="launch-workspace"><option value="">All workspaces</option>${workspaceOptions}</select>
    <label class="sr-only" for="launch-computer">Computer</label>
    <select class="launch-select" id="launch-computer"><option value="">All computers</option>${computerOptions}</select>`;
}

function renderLaunchCapacity({ computers, computer, scoped, used, caps, cpu, load, waits, summary, additionalUsage, viewerOnlyNotice = '', viewerOnlyComputers = [] }) {
  const [hub, ...scopeCaps] = caps;
  const tone = !summary.known ? 'unknown' : summary.ready === summary.total && summary.total ? 'ready' : summary.ready ? 'partial' : 'blocked';
  const shown = computer ? [computer] : computers;
  const source = value => (value.source === 'Hub default' ? '' : ` <small>(${esc(value.source.toLowerCase())})</small>`);
  const facts = [
    scoped ? `<span>${esc(used)} in this selection</span>` : '',
    `<span${hub.used >= hub.limit ? ' class="launch-full"' : ''}>${esc(hub.used)} / ${esc(hub.limit)} hub CLI slots in use</span>`,
    ...additionalUsage.map(label => `<span>${esc(label)}</span>`),
    `<span>CPU limit ${esc(cpu.value === 100 ? 'off' : formatLaunchCpuLimit(cpu.value))}${source(cpu)}</span>`,
    `<span>Load limit ${esc(formatLaunchLoad(load.value))} per CPU${source(load)}</span>`,
    waits.length ? '' : '<span>No launches waiting</span>',
  ].filter(Boolean).join('');
  // Waiting launches come first when there are any: they are the ones that can be opened and acted on.
  const waitList = waits.length ? `
      <div class="launch-panel launch-waits">
        <h3 class="launch-panel-title">Waiting to launch <span>${waits.length}</span></h3>
        <ul class="system-launch-waits" aria-label="Waiting launches">
          ${waits.map((wait, index) => `
            <li>
              <button type="button" class="btn-ghost" id="launch-wait-${esc(wait.workerId || wait.leadId)}" data-launch-wait="${index}">${esc(wait.name || (wait.workerId ? 'Open worker' : 'Open chat'))}</button>
              <span class="system-launch-route">${esc(wait.workspaceName)} / ${esc(wait.computerName)}</span>
              <span class="launch-target-reason">${esc(wait.reason)}</span>
            </li>`).join('')}
        </ul>
      </div>` : '';
  return `
    <p class="system-launch-summary" data-state="${tone}" role="status">${esc(summary.text)}</p>
    <p class="system-launch-facts">${facts}</p>
    ${waitList}
    ${shown.length ? `<div class="launch-panel">
      <div class="launch-head-row" aria-hidden="true"><span>Computer</span><span>CPU / limit</span><span>Load per CPU</span><span>CLIs</span><span>Status</span></div>
      <ul class="system-launch-targets" aria-label="Launch targets">
        ${shown.map(comp => renderLaunchTarget(comp, { selected: comp === computer })).join('')}
      </ul>
    </div>` : ''}
    ${viewerOnlyNotice && shown.length ? `<p class="panel-sub launch-viewer-notice" role="note" data-viewer-only-count="${esc(viewerOnlyComputers.length)}">${esc(viewerOnlyNotice)}</p>` : ''}
    ${scopeCaps.length ? `<ul class="system-launch-caps" aria-label="Applicable CLI slot limits">
      ${scopeCaps.map(cap => `<li${cap.used >= cap.limit ? ' class="launch-full"' : ''}><small>${esc(cap.scope)}</small> <strong>${esc(cap.name)}</strong> <span>${esc(cap.used)} / ${esc(cap.limit)} slots${cap.used >= cap.limit ? ' · Full' : ''}</span></li>`).join('')}
    </ul>` : ''}`;
}

function renderDoctorView(force = false) {
  const el = $('#view-doctor');
  if (!el || !state) return;
  const launchStatus = state.launchStatus;
  if (launchWorkspaceId && !state.workspaces?.some(ws => ws.id === launchWorkspaceId)) launchWorkspaceId = '';
  let launch = currentLaunchCapacity();
  if (launchComputerId && launchComputerId !== launch.computer?.id) {
    launchComputerId = launch.computer?.id || '';
    launch = currentLaunchCapacity();
  }
  if (!connectedDevicesFetchedAt || (Date.now() - connectedDevicesFetchedAt) >= 15_000) {
    void fetchDoctorConnectedComputers(false);
  }
  const doc = state.doctor || {};
  const route = doc.activeRoute || {};
  const stats = doc.stats || {};
  const roles = Array.isArray(doc.roles) ? doc.roles : [];
  const chain = Array.isArray(doc.failoverChain) ? doc.failoverChain : [];
  const alerts = Array.isArray(doc.activeAlerts) ? doc.activeAlerts : [];
  const suppressed = Array.isArray(doc.suppressedAlerts) ? doc.suppressedAlerts : [];
  const journal = Array.isArray(doc.recentJournal) ? doc.recentJournal.slice(0, 24) : [];
  const connectedComputers = getAllDoctorComputers();
  const filteredJournal = journal.filter((j) => {
    if (doctorJournalFilter === 'all') return true;
    const hay = `${j.kind || ''} ${j.summary || ''} ${j.message || ''}`.toLowerCase();
    if (doctorJournalFilter === 'remediations') {
      return /(heal|remediat|recover|restart|failover|cooldown|clear|wake|fix)/.test(hay);
    }
    if (doctorJournalFilter === 'alerts') {
      return /(alert|warn|err|stall|escalat|fail|limit|timeout|degrad)/.test(hay);
    }
    return true;
  }).slice(0, 12);

  const leadsList = Array.isArray(state.leads) ? state.leads : [];
  const tlAccounts = Array.isArray(state.telogins?.accounts)
    ? state.telogins.accounts.filter((a) => !a.catalog?.placeholder)
    : [];
  const boardEntries = Array.isArray(state.board) ? state.board.slice(0, 8) : [];
  const providerSummaryKey = BUILTIN_PROVIDER_ORDER.map((pid) => {
    const p = state.providers?.[pid];
    const accs = tlAccounts.filter((a) => a.provider === pid && a.enabled && a.catalog?.status !== 'unavailable' && !a.needsSignIn);
    const ready = accs.filter((a) => !a.isLimited && a.health !== 'rate-limited').length;
    return `${pid}:${p?.quotaRemainingPct ?? 'n'}:${ready}/${accs.length}`;
  }).join('|');
  const leadWorkloadKey = leadsList.map((l) => `${l.computerId || 'local'}:${l.status}`).join(',');

  const fp = JSON.stringify({
    launchStatus,
    launch,
    enabled: doc.enabled,
    alive: doc.alive,
    state: doc.state,
    autoHeal: doc.autoHeal,
    autoEscalate: doc.autoEscalate,
    route,
    chain,
    roles: roles.map((r) => [r.id, r.status, r.alertCount]),
    alerts,
    suppressedCount: suppressed.length,
    stats,
    journalTop: journal[0]?.id || '',
    journalLen: journal.length,
    journalFilter: doctorJournalFilter,
    execMode: state.execMode,
    fleetMode: state.fleetCustomLimit ? `${state.fleetCustomLimit}f` : getParallelismLabel(state.fleetMode || state.fleet?.mode || 'normal', state.fleetCustomLimit),
    providerSummaryKey,
    leadWorkloadKey,
    boardTop: boardEntries[0]?.id || '',
    boardLen: boardEntries.length,
    computers: connectedComputers.map((c) => [
      c.id, c.name, c.status, c.platformLabel, c.transportLabel, c.roleLabel, c.folder,
      c.clis?.length || 0,
      c.resources?.availMemBytes || 0,
      c.resources?.cpuBusyPercent ?? -1,
      c.resources?.freeDiskBytes || 0,
      c.resources?.resourceNote || '',
      (c.workspaceRoles || []).map((w) => `${w.workspaceId}:${w.role}`).join(','),
    ]),
    connectedDevicesError,
  });
  if (!force && renderCache.doctor === fp) return;
  renderCache.doctor = fp;

  const tiers = doc.modelTiers || {};
  const enabled = doc.enabled !== false;
  const autoHeal = doc.autoHeal !== false;
  const statusText = !enabled ? 'PAUSED' : doc.alive ? 'ALIVE' : 'STANDBY';
  const statusChipClass = !enabled ? 'chip-muted' : alerts.length > 0 ? 'chip-warn' : 'chip-ok';

  const leadsByComp = new Map();
  let workingLeadsCount = 0;
  for (const l of leadsList) {
    const cid = l?.computerId || 'local';
    const cur = leadsByComp.get(cid) || { total: 0, working: 0 };
    cur.total += 1;
    if (l?.status === 'working') {
      cur.working += 1;
      workingLeadsCount += 1;
    }
    leadsByComp.set(cid, cur);
  }

  const GiB = 1024 ** 3;
  let clusterCores = 0;
  let clusterTotalMem = 0;
  let clusterAvailMem = 0;
  let clusterFreeDisk = 0;
  for (const c of connectedComputers) {
    if (!c.online || c.viewerOnly) continue;
    const r = c.resources || {};
    if (Number.isFinite(Number(r.cpuCount))) clusterCores += Number(r.cpuCount);
    else if (Number.isFinite(Number(r.cores))) clusterCores += Number(r.cores);
    if (Number.isFinite(Number(r.totalMemBytes)) && Number(r.totalMemBytes) > 0) {
      clusterTotalMem += Number(r.totalMemBytes);
      if (Number.isFinite(Number(r.availMemBytes))) clusterAvailMem += Number(r.availMemBytes);
    }
    if (Number.isFinite(Number(r.freeDiskBytes)) && Number(r.freeDiskBytes) > 0) {
      clusterFreeDisk += Number(r.freeDiskBytes);
    }
  }
  const clusterAvailGiB = clusterTotalMem > 0 ? (clusterAvailMem / GiB).toFixed(1) : null;
  const clusterTotalGiB = clusterTotalMem > 0 ? (clusterTotalMem / GiB).toFixed(0) : null;
  const clusterDiskGiB = clusterFreeDisk > 0 ? Math.round(clusterFreeDisk / GiB) : null;
  const apiInfo = resolveApiStatusInfo();
  const storeOk = doc.checks?.storeHealthy !== false;
  const fleetMode = state.fleetCustomLimit ? `${state.fleetCustomLimit}f` : getParallelismLabel(state.fleetMode || state.fleet?.mode || 'normal', state.fleetCustomLimit);

  const providerQuotaCardsHtml = BUILTIN_PROVIDER_ORDER.map((pid) => {
    const p = state.providers?.[pid];
    if (!p) return '';
    const hasQ = typeof p.quotaRemainingPct === 'number' && Number.isFinite(p.quotaRemainingPct);
    const pct = hasQ ? Math.max(0, Math.min(100, Math.round(p.quotaRemainingPct))) : null;
    const accs = tlAccounts.filter((a) => a.provider === pid && a.enabled && a.catalog?.status !== 'unavailable' && !a.needsSignIn);
    const readyCnt = accs.filter((a) => !a.isLimited && a.health !== 'rate-limited').length;
    const toneCls = pct === null ? '' : pct === 0 ? 'is-crit' : pct < 20 ? 'is-warn' : 'is-ok';
    const subLabel = pid === 'teci'
      ? (hostedWorkerEnabled() ? (apiInfo.label || 'TECI API Live') : 'TECI API Off')
      : (accs.length > 0 ? `${readyCnt}/${accs.length} subscriptions ready` : (p.connected ? 'Local CLI ready' : 'Not configured'));
    return `
      <button type="button" class="doc-quota-card ${toneCls}" data-open-telogins="1" title="Click to manage ${esc(p.name)} in Local TELogins">
        <div class="doc-quota-head">
          <span class="prov-pill prov-${esc(pid)}">${esc(p.short)}</span>
          <span class="doc-quota-pct">${pct === null ? '—' : `${pct}%`}</span>
        </div>
        <div class="doc-quota-name">${esc(p.name)}</div>
        <div class="doc-comp-meter" aria-label="${esc(p.name)} ${pct === null ? 'unknown' : `${pct}% usable`}"><div class="doc-comp-meter-fill ${toneCls}" style="width:${pct ?? 0}%"></div></div>
        <div class="doc-quota-sub">${esc(subLabel)}</div>
      </button>`;
  }).join('');

  const roleCards = roles.map((r) => {
    const isHealthy = r.status === 'healthy';
    const isPaused = r.status === 'paused';
    const rChip = isHealthy ? 'chip-ok' : isPaused ? 'chip-muted' : 'chip-warn';
    const dotCls = isHealthy ? 'doc-dot-healthy' : isPaused ? 'doc-dot-paused' : 'doc-dot-warn';
    const authList = (r.authority || []).slice(0, 2).map((a) => `<li>${esc(a)}</li>`).join('');
    const boundList = (r.hardBoundaries || []).slice(0, 2).map((b) => `<li>${esc(b)}</li>`).join('');
    return `
      <div class="doc-role-card">
        <div class="doc-role-head">
          <div class="doc-role-title-wrap">
            <span class="doc-health-dot ${dotCls}" aria-hidden="true"></span>
            <span class="doc-role-title" title="${esc(r.title)}">${esc(r.title)}</span>
          </div>
          <span class="status-chip ${rChip}">${esc(String(r.status || 'healthy').toUpperCase())}</span>
        </div>
        <div class="doc-role-mandate">${esc(r.mandate)}</div>
        <div class="doc-role-meta">
          <div>
            <div class="doc-role-meta-label">Authority</div>
            <ul class="doc-role-list">${authList}</ul>
          </div>
          <div>
            <div class="doc-role-meta-label">Hard Boundaries</div>
            <ul class="doc-role-list">${boundList}</ul>
          </div>
        </div>
      </div>`;
  }).join('');

  const tierList = chain.length
    ? chain
    : ['claude', 'codex', 'antigravity', 'grok'].map((p, i) => ({ rank: i + 1, provider: p, ...(tiers[p] || {}) }));

  const tierRows = tierList.map((t) => {
    const prov = (state.providers || {})[t.provider] || {};
    const ready = t.inCooldown
      ? `Cooldown (${t.cooldownReason || 'limit'})`
      : t.cliHealthy
        ? `Ready (${t.cliVersion || 'CLI'})`
        : t.cliInstalled
          ? 'CLI Installed'
          : 'Policy Ready';
    const effortStr = t.effort ? t.effort : 'built-in xhigh';
    const isActive = route.provider === t.provider;
    return `
      <div class="doc-tier-card ${isActive ? 'is-active-tier' : ''}">
        <div class="doc-tier-head">
          <span class="doc-tier-rank"><span class="prov-pill prov-${esc(t.provider)}">#${Number(t.rank || 1)} ${esc(prov.name || t.provider)}</span></span>
          ${isActive ? '<span class="doc-tier-active-pill">Active</span>' : ''}
        </div>
        <div class="doc-tier-model" title="${esc(t.model || prov.model || 'n/a')}">${esc(t.model || prov.model || 'n/a')}</div>
        <div class="doc-tier-sub">Effort: ${esc(effortStr)} · ${esc(ready)}</div>
      </div>`;
  }).join('');

  const alertHtml = alerts.length
    ? `<div class="doc-alert-list">${alerts.map((a) => `<div class="doc-alert-item"><strong>${esc(typeof a === 'string' ? a : (a.code || 'Alert'))}</strong>${typeof a === 'object' && (a.detail || a.message) ? ` — ${esc(a.detail || a.message)}` : ''}</div>`).join('')}</div>`
    : `<div class="panel-sub">No active actionable alerts — all 3 Doctor roles, TELogins routes, and crash-safe store checks are healthy.</div>`;

  const journalHtml = filteredJournal.length
    ? `<div class="doc-journal-list">${filteredJournal.map((j) => {
        const msg = String(j.summary || j.message || '');
        const looksGreen = alerts.length === 0 && /(?:all\s+\d+\s+doctor\s+roles\s+healthy|0\s+active\s+alert|diagnostic\s+check\s+green)/i.test(msg);
        const kindLabel = looksGreen ? 'ok' : (j.kind || 'check');
        return `
        <div class="doc-journal-row">
          <div class="doc-journal-meta">
            <span class="doc-journal-time">${esc(fmtTime(j.at) || j.at || '')}</span>
            <span class="doc-journal-role">${esc(j.role || 'lead-doctor')}</span>
            <span class="doc-journal-kind ${looksGreen ? 'is-ok' : ''}">${esc(kindLabel)}</span>
          </div>
          <div class="doc-journal-msg">${esc(msg)}</div>
        </div>`;
      }).join('')}</div>`
    : `<div class="panel-sub">${doctorJournalFilter === 'all' ? 'No journal entries yet.' : `No matching ${doctorJournalFilter} entries yet.`}</div>`;

  const boardHtml = boardEntries.length
    ? `<div class="doc-journal-list">${boardEntries.map((b) => `
        <div class="doc-journal-row">
          <div class="doc-journal-meta">
            <span class="doc-journal-time">${esc(fmtTime(b.at) || b.at || '')}</span>
            <span class="doc-journal-kind">${esc(String(b.tag || b.kind || 'NOTE').toUpperCase())}</span>
            ${b.author ? `<span class="doc-journal-role">${esc(b.author)}</span>` : ''}
          </div>
          <div class="doc-journal-msg">${esc(b.text || '')}</div>
        </div>`).join('')}</div>`
    : `<div class="panel-sub">No cross-lead board activity yet.</div>`;

  const onlineComputersCount = connectedComputers.filter((c) => c.online).length;
  const workComputersCount = connectedComputers.filter((c) => c.allowWorkers).length;
  const viewerComputersCount = connectedComputers.filter((c) => c.viewerOnly).length;
  const computersSub = [
    `${connectedComputers.length} computer${connectedComputers.length === 1 ? '' : 's'}`,
    `${onlineComputersCount} online`,
    `${workComputersCount} work-ready`,
    viewerComputersCount > 0 ? `${viewerComputersCount} viewer-only` : null,
    clusterCores > 0 ? `${clusterCores} cores` : null,
    clusterAvailGiB && clusterTotalGiB ? `${clusterAvailGiB}/${clusterTotalGiB} GiB free` : null,
    clusterDiskGiB ? `${clusterDiskGiB} GiB disk` : null,
  ].filter(Boolean).join(' · ');

  const computerCardsHtml = connectedComputers.map((c) => {
    const dotCls = c.online ? 'doc-dot-healthy' : c.status === 'paused' ? 'doc-dot-warn' : 'doc-dot-paused';
    const chipCls = c.online ? 'chip-ok' : c.status === 'paused' ? 'chip-warn' : 'chip-muted';
    const statusLabel = c.online ? 'ONLINE' : c.status === 'paused' ? 'PAUSED' : c.status === 'offline' ? 'OFFLINE' : 'UNCHECKED';
    const compLeadIds = c.local ? ['local'] : [...new Set([c.id, ...(Array.isArray(c.ids) ? c.ids : []), ...(Array.isArray(c.sshAliasIds) ? c.sshAliasIds : [])].filter(Boolean))];
    let compLeads = null;
    for (const cid of compLeadIds) {
      const hit = leadsByComp.get(cid);
      if (!hit) continue;
      if (!compLeads) compLeads = { total: 0, working: 0 };
      compLeads.total += hit.total;
      compLeads.working += hit.working;
    }
    const metaParts = [
      c.platformLabel,
      c.transportLabel,
      compLeads && compLeads.total > 0 ? `${compLeads.total} lead${compLeads.total === 1 ? '' : 's'}${compLeads.working > 0 ? ` (${compLeads.working} active)` : ''}` : null,
    ].filter(Boolean);
    const resStr = formatComputerResources(c);
    const hasMemBar = !c.viewerOnly && Number.isFinite(c.resources?.totalMemBytes) && c.resources.totalMemBytes > 0 && Number.isFinite(c.resources?.availMemBytes);
    const memUsedPct = hasMemBar
      ? Math.max(0, Math.min(100, Math.round(((c.resources.totalMemBytes - c.resources.availMemBytes) / c.resources.totalMemBytes) * 100)))
      : null;
    const memToneCls = memUsedPct === null ? '' : memUsedPct >= 90 ? 'is-crit' : memUsedPct >= 75 ? 'is-warn' : 'is-ok';
    const cpuBusyPct = !c.viewerOnly && c.resources?.cpuBusyPercent != null && Number.isFinite(Number(c.resources.cpuBusyPercent))
      ? Math.max(0, Math.min(100, Math.round(Number(c.resources.cpuBusyPercent))))
      : null;
    const cpuToneCls = cpuBusyPct === null ? '' : cpuBusyPct >= 90 ? 'is-crit' : cpuBusyPct >= 75 ? 'is-warn' : 'is-ok';
    const wsRoles = Array.isArray(c.workspaceRoles) ? c.workspaceRoles : [];
    const wsHtml = wsRoles.length
      ? wsRoles.map((w) => {
          const cls = w.isPrimary ? 'is-primary' : w.viewerOnly ? 'is-viewer' : 'is-worker';
          return `<span class="doc-comp-ws-pill ${cls}"><strong>${esc(w.workspaceName)}</strong> · ${esc(w.roleLong)}</span>`;
        }).join('')
      : `<span class="doc-comp-ws-pill ${c.viewerOnly ? 'is-viewer' : ''}">${esc(c.roleLabel)}</span>`;
    const cliStr = Array.isArray(c.clis) && c.clis.length ? `CLIs: ${c.clis.join(', ')}` : '';
    const detailLines = [
      c.folder ? c.folder : (c.sshTarget ? `ssh ${c.sshTarget}` : ''),
      cliStr,
      c.error ? `Error: ${c.error}` : '',
    ].filter(Boolean);
    return `
      <div class="doc-comp-card ${c.local ? 'is-local-comp' : ''}" data-system-computer="${esc(c.id)}">
        <div class="doc-comp-head">
          <div class="doc-role-title-wrap">
            <span class="doc-health-dot ${dotCls}" aria-hidden="true"></span>
            <span class="doc-role-title" title="${esc(c.name)}">${esc(c.name)}</span>
          </div>
          <div class="doc-comp-head-actions">
            ${!c.local ? `<button type="button" class="role-toggle-btn ${c.allowWorkers ? 'is-work' : 'is-viewer'}" data-system-toggle-workers="${esc(c.id)}" aria-pressed="${c.allowWorkers}" title="${c.allowWorkers ? 'Work computer (workers allowed) — click to switch to Viewer only' : 'Viewer only (no workers) — click to enable Work computer'}">${c.allowWorkers ? 'Work computer' : 'Viewer only'}</button>` : ''}
            <span class="status-chip ${chipCls}">${esc(statusLabel)}</span>
          </div>
        </div>
        <div class="doc-comp-meta">
          ${metaParts.map((m) => `<span class="doc-comp-pill">${esc(m)}</span>`).join('')}
        </div>
        ${resStr ? `
          <div class="doc-comp-res">
            <div class="doc-comp-res-label">Resources</div>
            <div class="doc-comp-res-val mono-code" title="${esc(resStr)}">${esc(resStr)}</div>
            ${memUsedPct !== null ? `
              <div class="doc-comp-meter-row">
                <span class="doc-comp-meter-lbl">RAM ${memUsedPct}%</span>
                <div class="doc-comp-meter" aria-label="Memory ${memUsedPct}% used"><div class="doc-comp-meter-fill ${memToneCls}" style="width:${memUsedPct}%"></div></div>
              </div>` : ''}
            ${cpuBusyPct !== null ? `
              <div class="doc-comp-meter-row">
                <span class="doc-comp-meter-lbl">CPU ${cpuBusyPct}%</span>
                <div class="doc-comp-meter" aria-label="CPU ${cpuBusyPct}% busy"><div class="doc-comp-meter-fill ${cpuToneCls}" style="width:${cpuBusyPct}%"></div></div>
              </div>` : ''}
          </div>` : ''}
        <div class="doc-comp-ws">
          <div class="doc-comp-res-label">Workspace Roles</div>
          <div class="doc-comp-ws-list">${wsHtml}</div>
        </div>
        ${detailLines.length ? `<div class="doc-comp-detail mono-code">${detailLines.map((l) => `<div title="${esc(l)}">${esc(l)}</div>`).join('')}</div>` : ''}
      </div>`;
  }).join('');

  if (shownDialog?.id === 'cli-limits') refreshCliLimitEffects?.();
  const scrollTop = el.querySelector('.pane-scroll')?.scrollTop || 0;
  const focusId = el.contains(document.activeElement) ? document.activeElement.id : '';
  el.innerHTML = `
    <div class="pane-scroll">
      <section class="section-block system-launch" aria-labelledby="system-launch-title">
        <div class="section-head">
          <div>
            <h2 class="panel-title" id="system-launch-title">Launch capacity</h2>
            <div class="panel-sub">Where a new CLI can start now, by CPU, load and slot limits</div>
          </div>
          <div class="launch-toolbar">
            ${launchStatus ? renderLaunchScopeControls(launch) : ''}
            <button id="btn-cli-limits" class="btn-ghost" type="button" aria-haspopup="dialog" aria-controls="cli-limits" aria-keyshortcuts="L" title="Launch limits (L)">Edit limits</button>
          </div>
        </div>
        ${launchStatus ? renderLaunchCapacity(launch) : ''}
      </section>
      <section class="section-block" id="doctor-connected-computers">
        <div class="section-head">
          <div>
            <h2 class="panel-title">Connected Computers</h2>
            <div class="panel-sub">${esc(computersSub)}${connectedDevicesError ? ` · ${esc(connectedDevicesError)}` : ''}</div>
          </div>
          <div class="policy-row">
            <button id="btn-doctor-refresh-computers" class="btn-ghost" type="button">Refresh Computers</button>
            <button id="btn-doctor-manage-computers" class="btn-ghost" type="button">Manage in Settings</button>
          </div>
        </div>
        <div class="doc-computers-grid">${computerCardsHtml}</div>
      </section>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Doctor Status</div>
          <div class="kpi-val doc-status-row"><span class="status-chip ${statusChipClass}">${esc(statusText)}</span></div>
          <div class="kpi-sub doc-kpi-sub">${esc(route.provider || 'claude')} · ${roles.filter((r) => r.status === 'healthy').length}/${roles.length || 3} roles healthy</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Cluster Capacity</div>
          <div class="kpi-val">${onlineComputersCount}/${connectedComputers.length} Online</div>
          <div class="kpi-sub doc-kpi-sub">${clusterCores > 0 ? `${clusterCores} cores` : `${workComputersCount} work-ready`}${clusterAvailGiB && clusterTotalGiB ? ` · ${clusterAvailGiB}/${clusterTotalGiB} GiB free` : ''}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Engine &amp; Fleet</div>
          <div class="kpi-val">${state.execMode === 'live-cli' ? 'Live CLI' : 'Preview'}</div>
          <div class="kpi-sub doc-kpi-sub">${esc(apiInfo.label || 'Direct CLIs')} · Fleet ${esc(fleetMode)} · ${workingLeadsCount}/${leadsList.length} leads</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Safe Auto-Heal &amp; Store</div>
          <div class="kpi-val">${autoHeal ? 'Safe ON' : 'Manual'}</div>
          <div class="kpi-sub doc-kpi-sub">${storeOk ? 'Store OK' : 'Store Warning'} · ${Number(stats.totalChecks || 0)} chk · ${Number(stats.totalWakes || 0)} wake</div>
        </div>
      </div>

      ${alerts.length > 0 ? `
        <section class="panel-card doc-alert-banner" id="doctor-active-alerts-top">
          <h2 class="panel-title">Active Health Alerts (${alerts.length})</h2>
          ${alertHtml}
        </section>` : ''}

      <section class="section-block">
        <div class="section-head">
          <div>
            <h2 class="panel-title">Autonomous Doctor Controls</h2>
            <div class="panel-sub">Active tier: ${esc(route.model || 'claude-opus-5-5')} (${esc(route.effort || 'xhigh')}) · progress-aware stall guard · zero silent downgrades</div>
          </div>
          <div class="policy-row">
            <button id="btn-doctor-wake" class="btn-primary" type="button">Wake Doctor Now</button>
            <button id="btn-doctor-escalate" class="btn-ghost" type="button">Deep Escalation Check</button>
            <button id="btn-doctor-diagnose" class="btn-ghost" type="button">Run Diagnostic Pass</button>
            <button id="btn-doctor-toggle-autoheal" class="btn-ghost" type="button">${autoHeal ? 'Disable Safe Auto-Heal' : 'Enable Safe Auto-Heal'}</button>
            <button id="btn-doctor-toggle-pause" class="btn-ghost" type="button">${enabled ? 'Pause Doctor' : 'Resume Doctor'}</button>
            <button id="btn-doctor-clear-cooldowns" class="btn-ghost" type="button">Clear Cooldowns</button>
            <button id="btn-copy-diagnostics" class="btn-ghost" type="button">Copy Diagnostics</button>
          </div>
        </div>
      </section>

      <section class="section-block" id="doctor-provider-quotas">
        <div class="section-head">
          <div>
            <h2 class="panel-title">Connected Minds &amp; Subscription Quotas</h2>
            <div class="panel-sub">Real usable capacity across enabled subscriptions (rate-limited accounts count as 0% · click any provider to manage TELogins)</div>
          </div>
          <div class="policy-row">
            <button id="btn-doctor-open-telogins" class="btn-ghost" type="button">Manage Subscriptions</button>
          </div>
        </div>
        <div class="doc-quota-grid">${providerQuotaCardsHtml}</div>
      </section>

      <section class="section-block">
        <div>
          <h2 class="panel-title">Doctor Roles &amp; Hard Boundaries</h2>
          <div class="panel-sub">Three non-overlapping autonomous supervisors with explicit authority and safety boundaries</div>
        </div>
        <div class="doc-role-grid">${roleCards}</div>
      </section>

      <section class="section-block">
        <div>
          <h2 class="panel-title">TELogins Strong Model Tiers &amp; Failover Chain</h2>
          <div class="panel-sub">Strongest current-generation models across all 4 CLI providers — automatic cooldown failover</div>
        </div>
        <div class="doc-tier-grid">${tierRows}</div>
      </section>

      ${alerts.length === 0 ? `
        <section class="panel-card">
          <h2 class="panel-title">Active Health Alerts</h2>
          ${alertHtml}
        </section>` : ''}

      <section class="panel-card" id="doctor-board">
        <div class="doc-journal-head">
          <h2 class="panel-title">Shared Cross-Lead Board</h2>
          <span class="panel-sub">${boardEntries.length} recent</span>
        </div>
        ${boardHtml}
      </section>

      <section class="panel-card">
        <div class="doc-journal-head">
          <h2 class="panel-title">Persisted Doctor Journal</h2>
          <div class="doc-filter-pills" role="tablist" aria-label="Filter Doctor Journal">
            ${[
              ['all', 'All'],
              ['remediations', 'Remediations'],
              ['alerts', 'Alerts'],
            ].map(([k, lbl]) => `<button type="button" class="tl-filter-btn ${doctorJournalFilter === k ? 'active' : ''}" data-doc-jfilter="${k}" role="tab" aria-selected="${doctorJournalFilter === k}">${lbl}</button>`).join('')}
          </div>
        </div>
        ${journalHtml}
      </section>
    </div>`;

  el.querySelectorAll('[data-open-telogins]').forEach((btn) => {
    btn.addEventListener('click', () => openTeloginsModal());
  });
  $('#btn-doctor-open-telogins')?.addEventListener('click', () => openTeloginsModal());

  el.querySelectorAll('[data-doc-jfilter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      doctorJournalFilter = btn.dataset.docJfilter || 'all';
      renderDoctorView(true);
    });
  });
  $('#btn-cli-limits')?.addEventListener('click', openCliLimits);
  $('#launch-workspace')?.addEventListener('change', event => {
    launchWorkspaceId = event.target.value;
    renderDoctorView(true);
  });
  $('#launch-computer')?.addEventListener('change', event => {
    launchComputerId = event.target.value;
    renderDoctorView(true);
  });
  el.querySelectorAll('[data-launch-computer]').forEach(button => {
    button.addEventListener('click', () => {
      // A second click on the selected computer goes back to all computers.
      launchComputerId = launchComputerId === button.dataset.launchComputer ? '' : button.dataset.launchComputer;
      renderDoctorView(true);
      $('#launch-computer')?.focus({ preventScroll: true });
    });
  });
  el.querySelector('.pane-scroll').scrollTop = scrollTop;
  if (focusId) {
    const focused = el.querySelector(`#${CSS.escape(focusId)}`);
    (focused || (focusId.startsWith('launch-wait-') ? $('#btn-cli-limits') : null))?.focus({ preventScroll: true });
  }
  el.querySelectorAll('[data-launch-wait]').forEach(button => {
    button.addEventListener('click', () => {
      const wait = launch.waits[Number(button.dataset.launchWait)];
      if (!wait || !state.leads.some(lead => lead.id === wait.leadId)) return;
      switchActiveLeadOptimistic(wait.leadId);
      if (wait.workerId) selectedWorkerKey = wait.workerId;
      switchView(wait.workerId ? 'workers' : 'chat');
      if (wait.workerId) renderWorkersView(true);
    });
  });
  $('#btn-copy-diagnostics')?.addEventListener('click', async () => {
    const lines = [
      `TEHarness Diagnostics (${new Date().toISOString()})`,
      `Doctor: ${statusText} · Auto-Heal: ${autoHeal ? 'ON' : 'Manual'} · Mode: ${state.execMode || 'preview'}`,
      `Active Route: ${route.provider || 'claude'} / ${route.model || 'n/a'} (effort: ${route.effort || 'xhigh'})`,
      `Checks: ${Number(stats.totalChecks || 0)} · Wakes: ${Number(stats.totalWakes || 0)} · Heals: ${Number(stats.totalRemediations || 0)} · Escalations: ${Number(stats.totalEscalations || 0)}`,
      `Roles: ${roles.map((r) => `${r.title || r.id}=${r.status}`).join(', ') || 'none'}`,
      `Connected Computers (${connectedComputers.length}): ${connectedComputers.map((c) => {
        const res = formatComputerResources(c);
        const ws = (c.workspaceRoles || []).map((w) => `${w.workspaceName}:${w.roleLong}`).join(', ');
        return `${c.name} [${c.status}${c.platformLabel ? ', ' + c.platformLabel : ''}, ${c.transportLabel}${res ? ', ' + res : ''}${ws ? ', workspaces: ' + ws : ''}]`;
      }).join(' | ') || 'none'}`,
      `Alerts (${alerts.length}): ${alerts.length ? alerts.map((a) => (typeof a === 'string' ? a : (a.detail || a.message || a.code))).join(' | ') : 'none'}`,
      `Recent Journal (${journal.length}):`,
      ...journal.slice(0, 8).map((j) => `  - [${j.at || ''}] ${j.role || 'doctor'} (${j.kind || 'check'}): ${j.summary || j.message || ''}`),
    ];
    const ok = await copyTextToClipboard(lines.join('\n'));
    if (ok) {
      flashCopyButton($('#btn-copy-diagnostics'));
      showToast('Copied diagnostics summary to clipboard');
    } else {
      showToast('Copy failed — select and copy manually');
    }
  });

  $('#btn-doctor-wake')?.addEventListener('click', () => {
    api('/api/doctor/wake', 'POST', { reason: 'Manual wake from TEHarness GUI' })
      .then(() => { showToast('Doctor wake executed'); renderDoctorView(true); })
      .catch((err) => showToast(err.message));
  });
  $('#btn-doctor-escalate')?.addEventListener('click', () => {
    api('/api/doctor/wake', 'POST', { reason: 'Deep escalation check from TEHarness GUI', escalate: true, role: 'lead-doctor' })
      .then(() => { showToast('Doctor deep escalation check completed'); renderDoctorView(true); })
      .catch((err) => showToast(err.message));
  });
  $('#btn-doctor-diagnose')?.addEventListener('click', () => {
    api('/api/doctor/diagnose', 'POST', { reason: 'Manual diagnostic pass from TEHarness GUI' })
      .then(() => { showToast('Doctor diagnostic pass completed'); renderDoctorView(true); })
      .catch((err) => showToast(err.message));
  });
  $('#btn-doctor-toggle-autoheal')?.addEventListener('click', () => {
    api('/api/doctor/policy', 'POST', { autoHeal: !autoHeal })
      .then(() => { showToast(`Doctor Safe Auto-Heal ${!autoHeal ? 'enabled' : 'disabled'}`); renderDoctorView(true); })
      .catch((err) => showToast(err.message));
  });
  $('#btn-doctor-toggle-pause')?.addEventListener('click', () => {
    api('/api/doctor/policy', 'POST', { enabled: !enabled })
      .then(() => { showToast(enabled ? 'Doctor paused' : 'Doctor resumed'); renderDoctorView(true); })
      .catch((err) => showToast(err.message));
  });
  $('#btn-doctor-clear-cooldowns')?.addEventListener('click', () => {
    api('/api/doctor/clear-cooldowns', 'POST', {})
      .then(() => { showToast('Cleared provider failover cooldowns'); renderDoctorView(true); })
      .catch((err) => showToast(err.message));
  });
  $('#btn-doctor-refresh-computers')?.addEventListener('click', () => {
    void fetchDoctorConnectedComputers(true, true);
  });
  $('#btn-doctor-manage-computers')?.addEventListener('click', () => {
    openSettingsModal();
  });
  el.querySelectorAll('[data-system-toggle-workers]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.systemToggleWorkers;
      const comp = connectedComputers.find((c) => c.id === cid);
      const nextAllow = !(comp?.allowWorkers !== false);
      btn.disabled = true;
      try {
        const res = await api('/api/computers', 'POST', { action: 'set-allow-workers', id: cid, allowWorkers: nextAllow });
        if (res?.state) applyIncomingState(res.state);
        await Promise.allSettled([fetchDoctorConnectedComputers(true, true), refreshPairedComputers()]);
        showToast(`${comp?.name || cid} → ${nextAllow ? 'Work computer (workers allowed)' : 'Viewer only (no workers)'}`);
      } catch (err) {
        btn.disabled = false;
        showToast(`Could not update computer role: ${err.message}`);
      }
    });
  });
}

function renderOffloadView(force = false) {
  const pane = $('#view-offload');
  const pol = state.offloadPolicy || {};
  const m = pol.metrics || {};
  const t = state.telemetry || {};
  const tx = state.activationLayer || {};
  const actUnits = tx.units || [];
  const apiInfo = resolveApiStatusInfo();
  const honest = isLiveOrHonestBackend(state);
  const teciOptIn = hostedWorkerEnabled();
  const teciOn = Boolean(state?.teciApiEnabled ?? state?.telogins?.teciApi?.enabled ?? state?.apiClient?.teciApiEnabled)
    && !['frontier-only', 'local-only', 'teci-local'].includes(pol.mode);
  const hostedStatus = t.teciApiReachable === true ? 'TECI API Live'
    : (t.teciApiReachable === false ? 'TECI API Offline' : 'TECI API Opt-In');
  const preview = state.execMode === 'preview';
  const activationName = (unit) => preview && unit.kind === 'teci'
    ? unit.name.replace(/^TECI /, '').replace(/ \(16n\)$/, '')
    : unit.name;
  const byoOn = Boolean(state.telogins?.byoLocal?.enabled);
  const lead = activeLead();
  const totalContracts = Number(m.totalContracts ?? 0);
  const offloadedContracts = Number(m.offloadedContracts ?? 0);
  const offloadPct = Math.max(0, Number(m.offloadPct ?? 0));
  const savedUsd = Number(state.savings?.savedUsd ?? m.dollarsSavedToday ?? 0);
  const savedTokStr = formatSavedTokens(m);
  const savedTokRaw = getSavedTokensRaw(m);
  const reachMultStr = formatQuotaMultiplier(m);
  const liveHits = Number(m.liveTeciHits ?? 0);
  const fallbackCalls = Number(m.fallbackCalls ?? 0);
  const tokensIn = Math.max(Number(m.teciTokensIn ?? 0), Number(m.apiTokensIn ?? 0));
  const tokensOut = Math.max(Number(m.teciTokensOut ?? 0), Number(m.apiTokensOut ?? 0));
  const avgLat = m.avgApiLatencyMs != null
    ? `${Math.round(m.avgApiLatencyMs)} ms`
    : (t.teciApiLastLatencyMs != null ? `${Math.round(t.teciApiLastLatencyMs)} ms` : '—');
  const effTeciN = displayedTeciNodesWeb();
  const savedTeciN = savedTeciNodesWeb();
  const activeTeciN = Number(state.teciNodesActive ?? state.fleet?.teciNodesActive ?? 0);
  const hubFleetCap = Number.isSafeInteger(state.fleetCustomLimit) && state.fleetCustomLimit > 0 ? state.fleetCustomLimit : null;
  const offloadKey = `${honest ? 1 : 0}|${preview}|${teciOptIn ? 1 : 0}|${byoOn ? 1 : 0}|${pol.mode}|${state.fleetMode || ''}|${hubFleetCap ?? 'auto'}|${effTeciN}|${savedTeciN}|${activeTeciN}|${offloadPct}|${savedUsd}|${totalContracts}|${offloadedContracts}|${savedTokRaw}|${reachMultStr}|${liveHits}|${fallbackCalls}|${tokensIn}|${tokensOut}|${t.localLlmReachable ? 1 : 0}|${t.localLlmTempC ?? ''}|${t.teciApiReachable ?? ''}|${t.teciApiLastLatencyMs ?? ''}|${tx.preset}|${tx.riskContext}|${tx.manualOverrideEnabled ? 1 : 0}|${tx.autoEscalateBias ?? 0}|${actUnits.map((u) => `${u.id}:${u.state}:${u.t_wake}:${u.a_u}:${u.d_escalate ?? 0}`).join(',')}|${apiInfo.code}|${advOverridesOpen ? 1 : 0}`;
  if (!force && offloadKey === renderCache.offload) return;
  renderCache.offload = offloadKey;

  const kpiHtml = `
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Measured Offload</div>
          <div class="kpi-val">${offloadPct}%</div>
          <div class="kpi-sub">${offloadedContracts} / ${totalContracts} contracts · ${liveHits} hit${liveHits === 1 ? '' : 's'} / ${fallbackCalls} fallback</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Quota Saved Today</div>
          <div class="kpi-val">${formatSavedUsd(savedUsd)}</div>
          <div class="kpi-sub">${reachMultStr} reach · ${savedTokStr} saved</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Hosted API Tokens</div>
          <div class="kpi-val">${fmtTok(tokensIn + tokensOut)}</div>
          <div class="kpi-sub">${fmtTok(tokensIn)} in · ${fmtTok(tokensOut)} out · avg ${avgLat}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Routing &amp; Global TECI n</div>
          <div class="kpi-val">${preview ? 'Local Preview' : (teciOptIn ? `${hostedStatus} · ${effTeciN}n` : `0n · ${byoOn ? 'BYO Local' : 'TECI Off'}`)}</div>
          <div class="kpi-sub">${preview ? 'Simulation only · no model execution' : (teciOptIn ? `Max ${effTeciN}n TECI nodes (${activeTeciN} busy · TECI only)` : `0n active (saved ${savedTeciN}n · TECI API off)`)}</div>
        </div>
      </div>
  `;

  pane.innerHTML = `
    <div class="pane-scroll">
      ${kpiHtml}

      <!-- LOCAL / AUTOMATIC t(x) HYSTERESIS WAKE & SLEEP LAYER -->
      <div class="panel-card">
        <div class="tx-preset-bar">
          <div>
            <h2 class="panel-title">${honest ? 'Local t(x) Hysteresis — Automatic Wake &amp; Sleep' : 'TECI t(x) Activation Service — Automatic Wake &amp; Sleep'}</h2>
            <div class="panel-sub">${honest ? 'Computed locally with zero ToolsEnabled phone-home — your CLIs connect directly to their providers while fail-closed gates protect high-stakes tasks' : 'Calibrated automatically via the TECI Placement API — zero manual threshold tuning required'}</div>
          </div>
          <div class="policy-row">
            ${[
              ['saver', 'Quota Saver'],
              ['auto', honest ? 'Auto t(x) (Default)' : 'Auto t(x) (Recommended)'],
              ['frontier', 'Max Frontier'],
            ].map(([id, lbl]) => `<button type="button" class="policy-btn ${tx.preset === id ? 'active' : ''}" data-tx-preset="${id}">${lbl}</button>`).join('')}
            <button type="button" class="policy-btn ${tx.riskContext === 'high-stakes' ? 'active' : ''}" id="btn-tx-risk" title="Test how the risk guard wakes Frontier units on Deploy/Billing/Auth ops">
              ${tx.riskContext === 'high-stakes' ? 'Risk: High-Stakes (Fail-Closed)' : 'Risk: Standard'}
            </button>
          </div>
        </div>

        <div class="tx-service-strip">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="api-status-badge ${apiInfo.cls}">${esc(apiInfo.label)}</span>
            <span>${honest ? 'Local wake/sleep hysteresis · zero phone-home · fail-closed on high-stakes markers' : 'Automatic wake/sleep routing · fail-closed on high-stakes markers'}</span>
          </div>
          <div class="tx-legend-items">
            <span class="tx-legend-item"><span class="legend-swatch swatch-signal"></span>Activation signal</span>
            <span class="tx-legend-item"><span class="legend-swatch swatch-needle"></span>Wake threshold t(x)</span>
            <span class="tx-legend-item"><span class="legend-swatch swatch-hyst"></span>Hysteresis sleep zone</span>
          </div>
        </div>

        <div class="act-list">
          ${actUnits.map((u) => {
            const awake = u.state === 'AWAKE';
            const aPct = Math.round(Number(u.a_u || 0) * 100);
            const tPct = Math.round(Number(u.t_wake || 0) * 100);
            const sPct = Math.round(Number(u.t_sleep || 0) * 100);
            const autoCalibrated = !honest && Number.isFinite(u.t_computed) && Math.abs((u.t_computed - u.t_base) - ((u.d_quota || 0) + (u.d_risk || 0) + (u.d_preset || 0) + (u.d_escalate || 0))) > 0.004;
            const signals = [
              `<span>baseline ${Number(u.t_base ?? u.t_wake ?? 0.5).toFixed(2)}</span>`,
              honest ? `<span>local hysteresis</span>` : (autoCalibrated ? `<span>api-calibrated</span>` : ''),
              !honest ? fmtSignalTag('quota', u.d_quota) : '',
              fmtSignalTag('risk guard', u.d_risk),
              fmtSignalTag('preset', u.d_preset),
              fmtSignalTag('escalate', u.d_escalate),
              tx.manualOverrideEnabled && u.manual_t != null ? `<span style="color:var(--amber)">manual pin ${Number(u.manual_t).toFixed(2)}</span>` : '',
            ].filter(Boolean).join(' · ');
            return `
              <div class="act-row ${awake ? 'is-awake' : ''}">
                <span class="act-state ${awake ? 'act-awake' : 'act-sleep'}">${esc(u.state)}</span>
                <div>
                  <div class="act-name">${esc(activationName(u))}</div>
                  <div class="act-note">${esc(u.note)}</div>
                </div>
                <div class="act-gauge-col">
                  <div class="act-gauge-top">
                    <span>signal <strong>${Number(u.a_u).toFixed(2)}</strong></span>
                    <span class="act-tx-val">t(x) <strong>${Number(u.t_wake).toFixed(2)}</strong></span>
                  </div>
                  <div class="act-gauge-track">
                    <div class="act-gauge-hyst" style="left:${sPct}%;width:${Math.max(2, tPct - sPct)}%"></div>
                    <div class="act-gauge-fill" style="width:${aPct}%"></div>
                    <div class="act-gauge-needle" style="left:${tPct}%"></div>
                  </div>
                  <div class="act-deltas">${signals}</div>
                </div>
                <div class="act-saved">${honest ? `${u.obsCount ?? 0} obs` : `-${u.sleepSavedK ?? 0}K tok`}<br><span style="color:var(--muted)">${u.wakeRatePct ?? 0}% wake</span></div>
              </div>
            `;
          }).join('')}
        </div>

        <details class="adv-drawer" ${advOverridesOpen ? 'open' : ''}>
          <summary class="adv-summary" id="adv-summary">
            <span>Manual Threshold Override Drawer (${tx.manualOverrideEnabled ? 'Custom Pins Active' : 'Automatic t(x) Active'})</span>
            <span>${advOverridesOpen ? '▾ Hide' : '▸ Expand'}</span>
          </summary>
          <div style="display:flex;justify-content:flex-end;margin-top:8px">
            <button type="button" class="btn-ghost" id="btn-tx-reset">Reset All to Auto t(x)</button>
          </div>
          <div class="adv-grid">
            ${actUnits.map((u) => `
              <div class="adv-slider-card">
                <div style="display:flex;justify-content:space-between;gap:6px">
                  <span>${esc(activationName(u).split('(')[0].trim())}</span>
                  <strong style="color:var(--amber)">t=${Number(u.t_wake).toFixed(2)}</strong>
                </div>
                <input class="act-slider" type="range" min="0.10" max="0.95" step="0.02" value="${u.t_wake}" data-act-id="${esc(u.id)}">
              </div>
            `).join('')}
          </div>
        </details>
      </div>

      <div class="panel-card">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Quota Saver Caps — Fleet Agents (f) &amp; TECI Concurrency (n)</h2>
            <div class="panel-sub">Fleet cap (<code>f</code>) bounds simultaneous hub Fleet agents (e.g. <code>12f</code> or dynamic <code>f(x)</code>). TECI concurrency (<code>n</code>) bounds simultaneous TECI workers only — per-request TECI reasoning depth is controlled by <strong>Low / Medium / High</strong> effort.</div>
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;justify-content:space-between;margin-top:8px">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="meta-quiet">Fleet Cap (f):</span>
            ${[
              ['auto', 'f(x)'],
              ['4', '4f'],
              ['8', '8f'],
              ['12', '12f'],
              ['16', '16f'],
              ['24', '24f'],
              ['32', '32f'],
            ].map(([val, lbl]) => {
              const active = val === 'auto' ? hubFleetCap === null : hubFleetCap === Number(val);
              return `<button type="button" class="policy-btn ${active ? 'active' : ''}" data-offload-fleet-cap="${val}">${lbl}</button>`;
            }).join('')}
            <input id="offload-fleet-cap-input" class="field-input mono-code" style="width:84px;padding:4px 8px" type="text" value="${hubFleetCap ? `${hubFleetCap}f` : 'f(x)'}" placeholder="12f / f(x)" aria-label="Custom Fleet cap">
            <button type="button" id="btn-offload-fleet-cap-apply" class="btn-ghost">Apply</button>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="meta-quiet">TECI Scheduler Cap (n):</span>
            <button type="button" id="offload-teci-prev" class="btn-ghost" ${(!teciOn || effTeciN <= 1) ? 'disabled' : ''}>‹</button>
            <strong id="offload-teci-display" class="mono-code">${teciOn ? `${effTeciN}n` : `0n (saved ${savedTeciN}n)`}</strong>
            <button type="button" id="offload-teci-next" class="btn-ghost" ${(!teciOn || effTeciN >= 256) ? 'disabled' : ''}>›</button>
          </div>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">${honest ? 'Routing Policy &amp; Observed Task Classes' : 'TECI Cost-Offload Route &amp; Qualification Gate'}</h2>
            ${preview ? '<div class="panel-sub">Preview simulates dispatch locally.</div>' : (honest ? '<div class="panel-sub">TEHarness ($0 Forever) runs locally with zero ToolsEnabled phone-home · your own CLIs connect directly to their providers while hosted TECI offload stays OFF unless you opt in</div>' : '')}
          </div>
          <div class="policy-row">
            ${preview ? '' : `
              <button type="button" class="policy-btn ${teciOn ? 'active' : ''}" data-pol="on">TECI API ON (Free)</button>
              <button type="button" class="policy-btn ${teciOn ? '' : 'active'}" data-pol="off">TECI API OFF</button>
            `}
            ${state.execMode === 'live-cli' && lead ? '<button type="button" id="btn-dispatch-frontier" class="btn-ghost">+ Frontier Worker</button>' : ''}
            ${teciOptIn && lead ? '<button type="button" id="btn-dispatch-teci" class="btn-ghost">+ Hosted TECI Worker</button>' : ''}
          </div>
        </div>
        <div class="table-scroll">
          <table class="lcb-table">
            <thead><tr><th>Task Class</th><th>Route</th><th>${honest ? 'Status' : '95% LCB'}</th><th>${honest ? 'Observed' : 'Contracts'}</th><th>Avg Latency</th></tr></thead>
            <tbody>
              ${(pol.taskClasses || []).map((tc) => `
                <tr>
                  <td><strong>${esc(tc.label)}</strong></td>
                  <td><span class="${tc.status === 'qualified' || tc.status === 'observed-offload' ? 'route-chip-ok' : 'route-chip-fc'}">${preview ? 'Local Preview' : esc(tc.route)}</span></td>
                  <td class="mono-code">${honest ? esc(tc.status || 'local-default') : (tc.lcb95 != null ? tc.lcb95.toFixed(2) : 'Fail-Closed')}</td>
                  <td class="mono-code">${tc.n ?? 0}</td>
                  <td class="mono-code">${tc.avgLatencyMs != null ? `${tc.avgLatencyMs} ms` : (honest ? '—' : 'User Sub')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  pane.querySelectorAll('[data-tx-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      api('/api/tx', 'POST', { preset: btn.dataset.txPreset, manualOverrideEnabled: false })
        .then(() => showToast(`t(x) preset → ${btn.dataset.txPreset}`))
        .catch((err) => showToast(err.message));
    });
  });
  $('#btn-tx-risk')?.addEventListener('click', () => {
    const nextRisk = tx.riskContext === 'high-stakes' ? 'standard' : 'high-stakes';
    api('/api/tx', 'POST', { riskContext: nextRisk })
      .then(() => showToast(nextRisk === 'high-stakes' ? 'High-Stakes risk: t(x) woke Frontier & gated offload' : 'Standard risk: t(x) restored balanced mode'))
      .catch((err) => showToast(err.message));
  });
  $('#adv-summary')?.addEventListener('click', () => { advOverridesOpen = !advOverridesOpen; });
  $('#btn-tx-reset')?.addEventListener('click', () => {
    api('/api/tx', 'POST', { manualOverrideEnabled: false, clearOverrides: true })
      .then(() => showToast('Restored automatic t(x) for all units'))
      .catch((err) => showToast(err.message));
  });
  pane.querySelectorAll('[data-act-id]').forEach((slider) => {
    slider.addEventListener('change', () => {
      api(`/api/activations/${slider.dataset.actId}`, 'PATCH', { t_wake: Number(slider.value) })
        .then((res) => showToast(`Pinned ${res.unit.name} → ${res.unit.state} (t=${res.unit.t_wake.toFixed(2)})`))
        .catch((err) => showToast(err.message));
    });
  });
  pane.querySelectorAll('[data-pol]').forEach((btn) => {
    btn.addEventListener('click', () => {
      // TECI API ON lets t(x) route checkable tasks to free hosted TECI; OFF keeps every worker on the CLIs.
      const on = btn.dataset.pol === 'on';
      api('/api/settings', 'POST', { offloadMode: on ? 'auto' : 'frontier-only', teciApiEnabled: on })
        .then(() => showToast(on ? 'TECI API ON · free · t(x) picks which tasks' : 'TECI API OFF · every worker runs on your CLI subscriptions'))
        .catch((err) => showToast(err.message));
    });
  });
  pane.querySelector('#btn-dispatch-frontier')?.addEventListener('click', () => {
    dispatchWorkspaceWorker(lead, { kind: 'frontier' })
      .then(() => showToast('Dispatched Frontier worker'))
      .catch((err) => showToast(err.message));
  });
  const applyOffloadFleetCap = (rawVal) => {
    const clean = String(rawVal || '').trim().toLowerCase();
    const isAuto = !clean || clean === 'auto' || clean === 'f(x)' || clean === 'fx' || clean === '0f' || clean === 'unlimited';
    let nextCap = null;
    if (!isAuto) {
      const m = /^(\d+)f?$/.exec(clean);
      const parsed = m ? Number(m[1]) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 512) {
        showToast('Enter f(x) or a Fleet cap between 1f and 512f');
        return;
      }
      nextCap = parsed;
    }
    const mode = state.fleetMode && ['normal', 'extra', 'max', 'twin'].includes(state.fleetMode) ? state.fleetMode : 'normal';
    api('/api/settings', 'POST', { fleetMode: mode, fleetCustomLimit: nextCap })
      .then(() => showToast(nextCap ? `Quota Saver · Fleet cap → ${nextCap}f hub-wide` : 'Quota Saver · Fleet cap → f(x) dynamic'))
      .catch((err) => showToast(err.message));
  };
  pane.querySelectorAll('[data-offload-fleet-cap]').forEach((btn) => {
    btn.addEventListener('click', () => applyOffloadFleetCap(btn.dataset.offloadFleetCap));
  });
  pane.querySelector('#btn-offload-fleet-cap-apply')?.addEventListener('click', () => {
    applyOffloadFleetCap(pane.querySelector('#offload-fleet-cap-input')?.value);
  });
  pane.querySelector('#offload-fleet-cap-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyOffloadFleetCap(e.currentTarget.value);
    }
  });
  pane.querySelector('#offload-teci-prev')?.addEventListener('click', () => stepTeciNodesWeb(-1));
  pane.querySelector('#offload-teci-next')?.addEventListener('click', () => stepTeciNodesWeb(1));
  pane.querySelector('#btn-dispatch-teci')?.addEventListener('click', () => {
    if (!hostedWorkerEnabled()) return;
    dispatchWorkspaceWorker(lead, { kind: 'teci' })
      .then((res) => showToast(res?.worker?.status === 'done' ? 'Dispatched hosted TECI worker' : 'Hosted worker did not complete'))
      .catch((err) => showToast(err.message));
  });
}

function clearLeadUnreadIfNeeded(leadId) {
  const lead = (state?.leads || []).find((l) => l.id === leadId);
  if (!lead || !lead.unread || clearingUnreadIds.has(leadId)) return;
  clearingUnreadIds.add(leadId);
  api(`/api/leads/${leadId}`, 'PATCH', { clearUnread: true })
    .catch(() => {})
    .finally(() => { clearingUnreadIds.delete(leadId); });
}

function buildSideWindowElement(lead, isCollapsed) {
  const prov = getProviderDisplayMeta(lead.provider, lead.customProviderId);
  const mInfo = resolveLeadModel(lead);
  const hasAsk = (lead.asks || []).some((a) => !a.resolved);
  const isFailed = lead.status === 'failed' || lead.status === 'error';
  const dotCls = hasAsk ? 'dot-ask' : (isFailed ? 'dot-failed' : (lead.status === 'working' ? 'dot-working' : 'dot-ready'));
  const isRead = (typeof composerMode === 'function' ? composerMode(lead) : lead.mode) === 'READ';
  const { messages: msgs } = chatHistory(lead);
  const groupedOpts = buildGroupedModelOptionsHtml(lead);
  const sideModelControl = `<select class="side-model-select" data-side-model="${esc(lead.id)}" aria-label="Switch vendor or model for ${esc(lead.name)}" title="Switch vendor or model (${esc(prov.name)} · ${esc(mInfo.label)})">${groupedOpts}</select>`;

  const sec = document.createElement('section');
  sec.className = `side-chat-window prov-${esc(lead.provider)} ${isCollapsed ? 'is-collapsed' : ''}`;
  sec.dataset.sideLead = lead.id;
  sec.innerHTML = `
    <div class="side-win-head">
      <div class="side-win-toprow">
        <div class="side-win-title-wrap" data-side-title-toggle="${esc(lead.id)}" title="${isCollapsed ? 'Click to expand side chat' : esc(lead.name)}">
          <span class="lead-dot prov-${esc(lead.provider)} ${dotCls}"></span>
          <span class="side-win-name">${esc(lead.name)}</span>
          ${lead.unread ? `<span class="side-unread-pill">${lead.unread} new</span>` : ''}
        </div>
        <div class="side-win-btns">
          <button type="button" class="side-stop-btn hidden" data-stop-side="${esc(lead.id)}" title="Interrupt running turn">■</button>
          <button type="button" class="side-mini-btn side-collapse-btn" data-collapse-side="${esc(lead.id)}" aria-expanded="${!isCollapsed}" title="${isCollapsed ? 'Expand side chat pane' : 'Collapse side chat pane'}">${isCollapsed ? '▸' : '▾'}</button>
          <button type="button" class="side-mode-pill ${isRead ? 'is-read' : ''}" data-side-mode="${esc(lead.id)}" title="Toggle Ask / Work for this side lead">${isRead ? 'Ask' : 'Work'}</button>
          <button type="button" class="side-mini-btn" data-fork-side="${esc(lead.id)}" title="Fork side conversation (Shift+click to keep in Side Chat)" aria-label="Fork side conversation"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.75" stroke="currentColor" stroke-width="1.5"/><circle cx="11.5" cy="3.5" r="1.75" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="12.5" r="1.75" stroke="currentColor" stroke-width="1.5"/><path d="M4.5 5.25v1.5c0 1.4 1.1 2.25 3.5 2.75M11.5 5.25v1.5c0 1.4-1.1 2.25-3.5 2.75M8 9.5v1.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button>
          <button type="button" class="side-mini-btn" data-swap-main="${esc(lead.id)}" title="Swap into Main Stage">⇄<span class="side-swap-lbl"> Main</span></button>
          <button type="button" class="side-mini-btn" data-unpin-side="${esc(lead.id)}" title="Unpin Side Chat">✕</button>
        </div>
      </div>
      <div class="side-win-subrow">
        ${sideModelControl}
        <span class="side-win-branch" title="${esc(lead.branch || 'main')}">${esc(lead.branch || 'main')}</span>
        ${lead.queue?.count ? `<span class="side-queue-badge">${lead.queue.count} queued</span>` : ''}
      </div>
    </div>
    <div class="side-win-messages">
      ${msgs.map((m) => {
        if (m.kind === 'handoff') {
          return `
            <div class="handoff-divider" role="separator">
              <span class="handoff-line"></span>
              <span class="handoff-text">${esc(m.text || 'Switched lead · context handed off')}</span>
              <span class="handoff-line"></span>
            </div>
          `;
        }
        let cLine = '';
        if (m.contract) {
          const q = parseContractQuorum(m.contract);
          const tokTag = m.contract.savedTokensK > 0 ? ` · -${m.contract.savedTokensK}K tok` : '';
          cLine = `<div class="side-contract-line">${renderQuorumGlyph(q.passedNodes, q.totalNodes)}<span>${q.passedNodes}/${q.totalNodes} checks${tokTag}</span></div>`;
        }
        const mProvId = m.provider || lead.provider;
        const mProvMeta = getProviderDisplayMeta(mProvId, m.customProviderId || (mProvId === lead.provider ? lead.customProviderId : null));
        const mAuthorShort = m.providerLabel || mProvMeta.short;
        const mLimitHtml = renderMessageSubscriptionBanner(lead, m);
        const isWorkerResult = m.kind === 'worker-result';
        const isUser = m.role === 'user' && !isWorkerResult;
        const steerTag = isUser
          ? (m.steering === 'steered' ? ' · Steered'
            : (m.steering === 'unconfirmed' ? ' · Delivery unconfirmed'
              : (m.steering === 'refused' ? ' · Delivery declined' : '')))
          : '';
        const author = isWorkerResult ? 'Worker result' : isUser ? `You${steerTag}` : mAuthorShort;
        const isSideReply = !isUser && !isWorkerResult;
        const sideCompletedIso = isSideReply ? completionTimestamp(m) : null;
        const sideCompleted = sideCompletedIso ? fmtTime(sideCompletedIso) : '';
        const sideDur = isSideReply && m.elapsedSec ? (fmtDuration(Number(m.elapsedSec) * 1000) || `${m.elapsedSec}s`) : '';
        const sideFootHtml = isSideReply && !m.streaming && (sideCompleted || sideDur)
          ? `<div class="side-msg-foot">${sideCompleted ? `<time class="side-msg-time" datetime="${esc(sideCompletedIso)}">${esc(sideCompleted)}</time>` : ''}${sideCompleted && sideDur ? '<span class="turn-footer-dot">·</span>' : ''}${sideDur ? `<span>${esc(sideDur)}</span>` : ''}</div>`
          : '';
        const sideText = typeof stripComputerCardDirective === 'function' ? stripComputerCardDirective(m) : (m.text || '');
        return `
          <div class="side-msg prov-${esc(mProvId)} ${isUser ? 'is-user' : ''}" data-msg-id="${esc(m.id || '')}">
            <div class="side-msg-meta">
              <strong class="${isUser || isWorkerResult ? '' : 'side-msg-author-mind'}">${esc(author)}</strong>
              <span class="side-msg-meta-right">
                ${!isSideReply ? `<span>${fmtTime(m.at)}</span>` : ''}
                ${!isUser && m.text ? `<button type="button" class="side-copy-btn" data-copy-msg="${esc(m.id)}" title="Copy message">Copy</button>` : ''}
              </span>
            </div>
            ${isSideReply ? renderSideToolBadge(m) : ''}
            <div>${m.text ? renderMd(sideText) : (isDoneNote(m) ? `<span class="msg-done-note">✓ ${esc(emptyReplyNote(m))}</span>` : (m.turnStatus === 'steered' ? `<span class="msg-done-note"><em>${esc(emptyReplyNote(m))}</em></span>` : `<em>${esc(emptyReplyNote(m))}</em>`))}</div>
            <div class="${m.vaultLoginSite ? 'chat-login-choices' : 'chat-inline-cards'}">${typeof renderComputerCardSlot === 'function' ? renderComputerCardSlot(m) : ''}${vaultRequestSlot(lead, m)}</div>
            ${renderLiveStatusLine(m)}
            ${mLimitHtml}
            ${cLine}
            ${sideFootHtml}
          </div>
        `;
      }).join('')}
    </div>
    <details class="lead-queue" hidden><summary aria-live="polite"></summary><ol></ol></details>
    <form class="side-win-form" data-side-form="${esc(lead.id)}">
      <input class="side-win-input" data-lead-id="${esc(lead.id)}" type="text" placeholder="Message ${esc(lead.name)}…">
      <button class="side-win-send" type="submit">Send</button>
    </form>
  `;
  const selEl = sec.querySelector('.side-model-select');
  if (selEl) selEl.value = getLeadModelSelectValue(lead);
  return sec;
}

function renderSideDock(force = false) {
  const sLeads = sideLeads().map(leadWithPendingSettings);
  const mainId = activeLead()?.id;
  const sideSet = new Set(sLeads.map((l) => l.id));

  const pinSel = $('#pin-lead-select');
  const unpinned = (state.leads || []).filter((l) => l.id !== mainId && !sideSet.has(l.id));
  const pinOptsHtml = `<option value="">+ Pin…</option>` +
    unpinned.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
  if (pinOptsHtml !== lastPinOptsHtml) {
    lastPinOptsHtml = pinOptsHtml;
    pinSel.innerHTML = pinOptsHtml;
  }

  $('#side-tab-chats').classList.toggle('active', sideSubTab === 'chats');
  $('#side-tab-chats').setAttribute('aria-selected', String(sideSubTab === 'chats'));
  $('#side-tab-board').classList.toggle('active', sideSubTab === 'board');
  $('#side-tab-board').setAttribute('aria-selected', String(sideSubTab === 'board'));
  $('#side-chats-stack').classList.toggle('hidden', sideSubTab !== 'chats');
  $('#side-board-pane').classList.toggle('hidden', sideSubTab !== 'board');

  const cpSideKey = getCustomProviders().map((c) => `${c.id}:${c.enabled ? 1 : 0}`).join(',');
  const prioSideKey = Array.isArray(state.providerPriority) ? state.providerPriority.join(',') : '';
  const sideKey = `${sideSubTab}|${sLeads.length}|${cpSideKey}|${prioSideKey}|${[...collapsedSideLeads].join(',')}|${sLeads.map((l) => {
    return `${l.id}:${l.provider}:${l.customProviderId || ''}:${l.model}:${l.modelShort}:${l.status}:${l.mode}:${l.branch}:${l.unread}:${l.queue?.count || 0}:${transcriptKey(chatHistory(l).messages)}`;
  }).join('|')}`;

  if (force || sideKey !== renderCache.side) {
    const stack = $('#side-chats-stack');
    const restoreLink = rememberMarkdownFocus(stack);
    if (!force && (hasActiveSelectionInside(stack) || stack?.querySelector?.('.chat-vault-form, .chat-signin-form :focus'))) {
      deferredSideRender = true;
    } else {
      deferredSideRender = false;
      renderCache.side = sideKey;
      codeBlockScope = 'side';
      if (!sLeads.length) {
        stack.innerHTML = `<div class="side-empty-state">No side chat pinned · pick any lead from your projects</div>`;
      } else {
        const nodes = [];

        sLeads.forEach((lead) => {
          const isCollapsed = collapsedSideLeads.has(lead.id);
          const hasAsk = (lead.asks || []).some((a) => !a.resolved);
          const cardKey = `${lead.id}:${lead.name}:${lead.provider}:${lead.customProviderId || ''}:${cpSideKey}:${prioSideKey}:${lead.model}:${lead.modelShort}:${lead.status}:${lead.mode}:${lead.branch}:${lead.unread}:${lead.queue?.count || 0}:${hasAsk ? 1 : 0}:${isCollapsed ? 1 : 0}:${transcriptKey(chatHistory(lead).messages)}`;
        let entry = sideWindowCache.get(lead.id);
        let rebuilt = false;
        if (force || !entry || entry.key !== cardKey) {
          const oldInp = entry?.el?.querySelector('.side-win-input');
          const oldInpVal = oldInp ? oldInp.value : null;
          const oldQueue = entry?.el?.querySelector('.lead-queue');
          const oldMsgBox = entry?.el?.querySelector('.side-win-messages');
          const prevScrollTop = oldMsgBox ? oldMsgBox.scrollTop : null;
          const wasNearBottom = !oldMsgBox || (oldMsgBox.scrollHeight - oldMsgBox.scrollTop - oldMsgBox.clientHeight < 80);
          const wasFocused = oldInp && document.activeElement === oldInp;
          const selStart = wasFocused ? oldInp.selectionStart : null;
          const selEnd = wasFocused ? oldInp.selectionEnd : null;
          const el = buildSideWindowElement(lead, isCollapsed);
          if (oldQueue?.open) el.querySelector('.lead-queue').open = true;
          entry = { key: cardKey, el, restoreFocus: wasFocused, restoreQueueFocus: oldQueue?.contains(document.activeElement),
            selStart, selEnd, prevScrollTop, wasNearBottom, oldInpVal };
          sideWindowCache.set(lead.id, entry);
          rebuilt = true;
        }
        const sideInp = entry.el.querySelector('.side-win-input');
        const activeSideEdit = sideQueueEdits.get(lead.id);
        if (activeSideEdit && !(lead.queue?.count > 0)) {
          sideQueueEdits.delete(lead.id);
          if (sideInp) {
            sideInp.dataset.draftKey = 'lead:' + lead.id;
            if (rebuilt && entry.oldInpVal != null) sideInp.value = entry.oldInpVal;
            recordDraft(sideInp);
          }
          renderSideQueueEditBanner(lead.id);
          showToast('Queued message started — kept your edits in composer');
        } else if (activeSideEdit) {
          if (sideInp) {
            sideInp.dataset.draftKey = 'lead:' + lead.id;
            if (rebuilt && entry.oldInpVal != null) sideInp.value = entry.oldInpVal;
          }
          renderSideQueueEditBanner(lead.id);
        } else {
          bindDraft(sideInp, 'lead:' + lead.id);
        }
        nodes.push({ entry, rebuilt });
      });

      // Surgical DOM reconciliation: leave unchanged side-chat windows mounted in place!
      const desiredSet = new Set(nodes.map((n) => n.entry.el));
      for (const child of [...stack.children]) {
        if (!desiredSet.has(child)) child.remove();
      }
      nodes.forEach(({ entry }, i) => {
        const cur = stack.children[i];
        if (cur !== entry.el) {
          stack.insertBefore(entry.el, cur || null);
        }
      });
      for (const { entry, rebuilt } of nodes) {
        if (rebuilt) {
          const msgBox = entry.el.querySelector('.side-win-messages');
          if (entry.restoreQueueFocus) {
            const queue = entry.el.querySelector('.lead-queue');
            renderLeadQueue(queue, sLeads.find(lead => lead.id === entry.el.dataset.sideLead));
            (queue.hidden ? entry.el.querySelector('.side-win-input') : queue.firstElementChild)?.focus({ preventScroll: true });
          }
          if (msgBox) {
            msgBox.scrollTop = (entry.wasNearBottom !== false || entry.prevScrollTop == null)
              ? msgBox.scrollHeight
              : entry.prevScrollTop;
          }
          if (entry.restoreFocus) {
            const inp = entry.el.querySelector('.side-win-input');
            if (inp) {
              inp.focus();
              if (entry.selStart != null && entry.selEnd != null) {
                try { inp.setSelectionRange(entry.selStart, entry.selEnd); } catch {}
              }
            }
            entry.restoreFocus = false;
          }
        }
      }
      restoreLink?.();
      }
    }
  }

  for (const lead of sLeads) {
    refreshLeadStop(lead.id);
    const queue = sideWindowCache.get(lead.id)?.el.querySelector('.lead-queue');
    if (queue) renderLeadQueue(queue, lead);
  }
  const boardKey = JSON.stringify(state.board || []);
  if (force || boardKey !== renderCache.board) {
    renderCache.board = boardKey;
    const entries = state.board || [];
    $('#side-board-pane .board-list').innerHTML = entries.length
      ? entries.map((b) => `
        <div class="board-item">
          <div class="board-meta">
            <span>${esc(b.tag)} · ${esc(b.author)}</span>
            <span style="color:var(--faint)">${fmtTime(b.at)}</span>
          </div>
          <div>${esc(b.text)}</div>
        </div>
      `).join('')
      : `<div class="leads-empty"><span>No notes on the Shared Board yet — post below or run <code>/board &lt;message&gt;</code>.</span></div>`;
  }
}

// ---------------------------------------------------------------------------
// Local TELogins & TECI Free-Tier API Key Modal
// ---------------------------------------------------------------------------
async function fetchTelogins(refresh = false) {
  try {
    const res = refresh
      ? await api('/api/telogins', 'POST', { action: 'test' })
      : await api('/api/telogins', 'GET');
    teloginsData = normalizeTeloginsPayload(res);
  } catch {
    teloginsData = normalizeTeloginsPayload(state?.telogins || teloginsData || {});
  }
  renderTeloginsModal();
}

/** Remaining percentage for one usage window ('7d' or '5h'), or the single reading the account reports. */
function accountUsageReading(acc, windowKey) {
  const key = windowKey === '5h' ? 'fiveHour' : 'sevenDay';
  const label = windowKey === '5h' ? '5h' : '7d';
  const longName = windowKey === '5h' ? '5-hour' : 'weekly';
  const clamp = (v) => Math.max(0, Math.min(100, Math.round(v)));
  const windows = acc?.catalog?.windows;
  if (windows && typeof windows === 'object' && Object.keys(windows).length) {
    const w = windows[key];
    if (w && Number.isFinite(w.remainingPct)) {
      const pct = clamp(w.remainingPct);
      const when = w.resetAt ? ` · resets ${new Date(w.resetAt).toLocaleString()}` : '';
      return { pct, label, missing: false, title: `${pct}% of the ${longName} allowance remaining${w.label ? ` (${w.label})` : ''}${when}` };
    }
    return { pct: null, label, missing: true, title: `This subscription reports no ${longName} window` };
  }
  if (Number.isFinite(acc?.quotaRemainingPct)) {
    const pct = clamp(acc.quotaRemainingPct);
    return { pct, label: '', missing: false, title: `${pct}% quota remaining` };
  }
  return { pct: null, label, missing: false, title: '' };
}

async function openTeloginsModal() {
  closeAllModals();
  teloginsFilter = 'all';
  teloginsSearch = '';
  $('#telogins-account-error').textContent = '';
  if (!teloginsData) {
    teloginsData = normalizeTeloginsPayload(state?.telogins || {});
  }
  renderTeloginsModal();
  showDialog('telogins-backdrop');
  await fetchTelogins(false);
}

function setExecMode(nextMode) {
  const mode = nextMode === 'live-cli' ? 'live-cli' : 'preview';
  api('/api/settings', 'POST', { execMode: mode })
    .then(() => {
      showToast(mode === 'live-cli' ? 'Execution Mode → Live CLI (real local drivers)' : 'Execution Mode → Preview (instant local simulation)');
      renderTeloginsModal();
    })
    .catch((err) => showToast(err.message));
}

async function persistAccountOrder(move, { refocusId = null, refocusDir = null } = {}) {
  const error = $('#telogins-account-error');
  error.textContent = '';
  try {
    const res = await api('/api/telogins', 'POST', { action: 'reorder', ...move });
    teloginsData = normalizeTeloginsPayload(res);
    renderTeloginsModal();
    if (refocusId) {
      const listEl = $('#telogins-accounts-list');
      const altDir = refocusDir === 'up' ? 'down' : 'up';
      const nextBtn = listEl?.querySelector(`[data-tl-move="${CSS.escape(refocusId)}"][data-acct-move="${refocusDir}"]:not(:disabled)`)
        || listEl?.querySelector(`[data-tl-move="${CSS.escape(refocusId)}"][data-acct-move="${altDir}"]:not(:disabled)`)
        || listEl?.querySelector(`[data-tl-id="${CSS.escape(refocusId)}"]`);
      nextBtn?.focus({ preventScroll: true });
    }
    showToast('Account priority saved');
  } catch (err) {
    error.textContent = `Could not save account priority: ${err.message}`;
  }
}

function renderTeloginsModal() {
  const data = teloginsData || normalizeTeloginsPayload(state?.telogins || {});
  const accounts = data.accounts || [];
  const showModels = (id, rows) => { const el = $(id); if (el) el.textContent = (rows || []).map(row => `${row.model} (${row.provider})`).join(', ') || 'None available'; };
  showModels('#telogins-models-lead', data.presentedModels?.lead);
  showModels('#telogins-models-worker', data.presentedModels?.worker);
  const listEl = $('#telogins-accounts-list');
  if (!listEl) return;
  const apiInfo = resolveApiStatusInfo();
  const isLiveCli = state?.execMode === 'live-cli';

  const prevBtn = $('#exec-mode-preview');
  const liveBtn = $('#exec-mode-live');
  if (prevBtn && liveBtn) {
    prevBtn.classList.toggle('active', !isLiveCli);
    prevBtn.setAttribute('aria-selected', String(!isLiveCli));
    liveBtn.classList.toggle('active', isLiveCli);
    liveBtn.setAttribute('aria-selected', String(isLiveCli));
  }
  const execDesc = $('#exec-mode-desc');
  if (execDesc) {
    execDesc.textContent = isLiveCli
      ? 'Live CLI active — turns stream through your detected local CLIs with safety & secret guards.'
      : 'Preview runs instant local simulation (0 quota burn). Flip to Live CLI to stream real local CLIs.';
  }

  const comps = Array.isArray(state?.computers) ? state.computers : [];
  const compNameFor = (cid) => {
    if (!cid || cid === 'local') return '';
    return comps.find((c) => c.id === cid)?.name || cid;
  };
  const customListPreview = data.customProviders || getCustomProviders();
  document.querySelectorAll('#telogins-filter-bar [data-tl-filter]').forEach((btn) => {
    const key = btn.dataset.tlFilter;
    const isAct = key === teloginsFilter;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-selected', String(isAct));
    if (key === 'custom') {
      btn.textContent = customListPreview.length ? `Custom (${customListPreview.length})` : 'Custom';
    }
  });
  document.querySelectorAll('#telogins-filter-bar [data-tl-window]').forEach((btn) => {
    const isAct = btn.dataset.tlWindow === teloginsUsageWindow;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-checked', String(isAct));
  });
  const searchEl = $('#telogins-search');
  if (searchEl && document.activeElement !== searchEl && searchEl.value !== teloginsSearch) {
    searchEl.value = teloginsSearch;
  }

  const primaryAcc = accounts.find((a) => a.enabled !== false && !a.isLimited && a.catalog?.status !== 'unavailable') || null;
  const searchLow = teloginsSearch.trim().toLowerCase();
  const visibleEntries = accounts
    .map((acc, globalIdx) => ({ acc, globalIdx }))
    .filter(({ acc }) => {
      if (teloginsFilter === 'custom') return false;
      if (teloginsFilter !== 'all' && acc.provider !== teloginsFilter) return false;
      if (!searchLow) return true;
      const compName = compNameFor(acc.computerId);
      const hay = `${acc.name || ''} ${acc.provider || ''} ${acc.short || ''} ${acc.cli || ''} ${acc.profileDir || ''} ${compName}`.toLowerCase();
      return hay.includes(searchLow);
    });

  if (teloginsFilter === 'custom') {
    listEl.innerHTML = `<div class="leads-empty">${customListPreview.length ? `${customListPreview.length} custom API/CLI provider${customListPreview.length === 1 ? '' : 's'} shown in "Add Any API Key or Custom CLI" below` : 'No custom API keys or CLIs yet — add one below'}</div>`;
  } else if (!visibleEntries.length) {
    listEl.innerHTML = `<div class="leads-empty">No subscriptions match "${esc(teloginsSearch.trim() || teloginsFilter)}"</div>`;
  } else {
    const cliAccounts = accounts.filter((a) => a.authKind !== 'byok-api' && a.provider !== 'teci');
    const anyCliDetected = cliAccounts.some((a) => a.detected);
    const onboardBannerHtml = (!anyCliDetected && !customListPreview.length && teloginsFilter === 'all' && !searchLow)
      ? `<div class="tl-onboard-banner" role="status">
          <div class="tl-onboard-title">No local CLIs detected on PATH yet</div>
          <div class="tl-onboard-desc">Install any supported CLI (<code>claude</code>, <code>codex</code>, <code>agy</code>, or <code>grok</code>), add an OpenAI/Anthropic API key or custom CLI below, or enable the $0 Opt-In TECI API preview.</div>
          <div class="tl-onboard-actions">
            <button type="button" class="btn-primary" data-focus-custom-provider>+ Add API Key / Custom CLI</button>
          </div>
        </div>`
      : '';
    listEl.innerHTML = onboardBannerHtml + visibleEntries.map(({ acc, globalIdx }) => {
      const isApi = acc.authKind === 'byok-api' || acc.provider === 'teci';
      const statusOk = isApi ? acc.enabled : acc.detected && acc.catalog?.status !== 'unavailable';
      const verSuffix = acc.driverVersion ? ` · ${acc.driverVersion}` : '';
      const statusLabel = isApi
        ? (acc.enabled ? `● ${apiInfo.short}` : '○ Paused')
        : acc.catalog?.status === 'unavailable' ? '○ Unavailable'
        : (acc.detected ? `● Detected${verSuffix || (acc.cliLocation ? ` (${acc.cli})` : '')}` : `○ Not in PATH`);
      const remoteComp = compNameFor(acc.computerId);
      const isPrimary = primaryAcc && primaryAcc.id === acc.id;
      const usage = accountUsageReading(acc, teloginsUsageWindow);
      const quotaPct = usage.pct;
      const quotaHtml = quotaPct != null
        ? `<span class="tl-quota-wrap" title="${esc(usage.title)}"><span class="tl-quota-bar"><span class="tl-quota-fill" style="width:${quotaPct}%"></span></span><span class="tl-quota-chip">${esc(usage.label)} ${quotaPct}%</span></span>`
        : (usage.missing ? `<span class="tl-quota-wrap tl-quota-missing" title="${esc(usage.title)}"><span class="tl-quota-chip">${esc(usage.label)} —</span></span>` : '');
      const limitBadgeHtml = acc.isLimited
        ? `<span class="tl-limit-pill" title="${esc(acc.limitedReason || 'Subscription rate limit active')}">▲ Rate-limited${acc.limitedResetText ? ` · ${esc(acc.limitedResetText)}` : ''}</span>`
        : '';
      return `
        <div class="telogins-row tl-acc-row prov-${esc(acc.provider)} ${acc.enabled ? '' : 'is-disabled'}" data-tl-id="${esc(acc.id)}" draggable="true" tabindex="0">
          <span class="tl-drag-grip" aria-hidden="true" title="Drag to reorder priority">⋮⋮</span>
          <span class="telogins-rank">#${globalIdx + 1}</span>
          <div class="telogins-info">
            <div class="telogins-name-row">
              <span class="prov-pill prov-${esc(acc.provider)}">${esc(acc.short)}</span>
              <span class="telogins-cli-name">${esc(acc.name)}</span>
              ${isPrimary ? `<span class="tl-primary-pill">#1 Primary</span>` : ''}
              ${remoteComp ? `<span class="tl-comp-chip" title="Host computer: ${esc(remoteComp)}">@${esc(remoteComp)}</span>` : ''}
              <span class="cli-status-pill ${statusOk ? 'cli-detected' : 'cli-missing'}">${esc(statusLabel)}</span>
              ${quotaHtml}
              ${limitBadgeHtml}
              <span class="tl-primary-pill">${esc(acc.planType)} · ${esc(acc.roleGrant)}${acc.creditsAllowed ? ' · credits' : ''}${acc.lastResort ? ' · last resort' : ''}</span>
            </div>
            <div class="telogins-sub">${esc(acc.detail || '')}</div>
            ${acc.profileDir ? `<div class="telogins-profile-dir" title="${esc(acc.profileDir)}">${esc(acc.profileDir)}</div>` : ''}
          </div>
          <div class="telogins-controls">
            ${acc.isLimited ? `<button type="button" class="tl-clear-limit-btn" data-tl-clear-limit="${esc(acc.id)}" title="Clear rate-limit cooldown for ${esc(acc.name)}">Clear limit</button>` : ''}
            <button type="button" class="order-btn" data-tl-move="${esc(acc.id)}" data-acct-move="up" data-dir="up" ${globalIdx === 0 ? 'disabled' : ''} title="Move ${esc(acc.name)} higher in failover order" aria-label="Move ${esc(acc.name)} up">↑</button>
            <button type="button" class="order-btn" data-tl-move="${esc(acc.id)}" data-acct-move="down" data-dir="down" ${globalIdx === accounts.length - 1 ? 'disabled' : ''} title="Move ${esc(acc.name)} lower in failover order" aria-label="Move ${esc(acc.name)} down">↓</button>
            <label class="switch-wrap" title="${acc.enabled ? 'Enabled in failover pool' : 'Disabled in failover pool'}">
              <input type="checkbox" data-tl-toggle="${esc(acc.id)}" ${acc.enabled ? 'checked' : ''} aria-label="Toggle ${esc(acc.name)}">
              <span class="switch-track"></span>
            </label>
          </div>
        </div>
      `;
    }).join('');
    listEl.querySelector('[data-focus-custom-provider]')?.addEventListener('click', () => {
      $('#custom-provider-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      $('#custom-api-label')?.focus();
    });
  }

  // Smooth HTML5 Drag-and-Drop + Keyboard Reorder on .tl-acc-row
  const clearDropClasses = () => {
    listEl.querySelectorAll('.tl-acc-row').forEach((r) => {
      r.classList.remove('drop-before', 'drop-after', 'is-dragging');
    });
  };
  listEl.querySelectorAll('.tl-acc-row').forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      draggedAccountId = row.dataset.tlId;
      row.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggedAccountId);
      }
    });
    row.addEventListener('dragover', (e) => {
      if (!draggedAccountId || draggedAccountId === row.dataset.tlId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const rect = row.getBoundingClientRect();
      const placeAfter = (e.clientY - rect.top) > rect.height / 2;
      listEl.querySelectorAll('.tl-acc-row').forEach((r) => {
        if (r !== row) r.classList.remove('drop-before', 'drop-after');
      });
      row.classList.toggle('drop-after', placeAfter);
      row.classList.toggle('drop-before', !placeAfter);
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drop-before', 'drop-after');
    });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      const srcId = draggedAccountId || e.dataTransfer?.getData('text/plain');
      const targetId = row.dataset.tlId;
      const placeAfter = row.classList.contains('drop-after');
      clearDropClasses();
      draggedAccountId = null;
      if (!srcId || !targetId || srcId === targetId) return;
      const fromIdx = data.accounts.findIndex((a) => a.id === srcId);
      const targetIdx = data.accounts.findIndex((a) => a.id === targetId);
      if (fromIdx < 0 || targetIdx < 0) return;
      const toIndex = targetIdx - Number(fromIdx < targetIdx) + Number(placeAfter);
      persistAccountOrder({ id: srcId, toIndex });
    });
    row.addEventListener('dragend', () => {
      draggedAccountId = null;
      clearDropClasses();
    });
    row.addEventListener('keydown', (e) => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      const id = row.dataset.tlId;
      persistAccountOrder({ id, direction: e.key === 'ArrowUp' ? 'up' : 'down' });
    });
  });

  listEl.querySelectorAll('[data-tl-clear-limit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.tlClearLimit;
      try {
        const res = await api('/api/telogins', 'POST', { action: 'clear_limit', id });
        teloginsData = normalizeTeloginsPayload(res);
        renderTeloginsModal();
        showToast('Cleared subscription rate limit');
      } catch (err) {
        showToast(`Clear limit: ${err.message}`);
      }
    });
  });

  listEl.querySelectorAll('[data-tl-toggle]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const id = inp.dataset.tlToggle;
      const enabled = inp.checked;
      const target = data.accounts.find((a) => a.id === id);
      const error = $('#telogins-account-error');
      error.textContent = '';
      inp.checked = !enabled;
      inp.disabled = true;
      try {
        const res = await api('/api/telogins', 'POST', { action: 'toggle', id, enabled });
        teloginsData = normalizeTeloginsPayload(res);
        renderTeloginsModal();
        showToast(`${target?.name || id} ${enabled ? 'enabled' : 'paused'} in local failover`);
      } catch (err) {
        renderTeloginsModal();
        error.textContent = `Could not update subscription: ${err.message}`;
      }
    });
  });

  listEl.querySelectorAll('[data-tl-move]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.tlMove;
      const dir = btn.dataset.acctMove || btn.dataset.dir;
      persistAccountOrder({ id, direction: dir }, { refocusId: id, refocusDir: dir });
    });
  });

  // Optional BYO Local / Ollama section
  const byo = data.byoLocal || {};
  const byoToggle = $('#byo-local-toggle');
  if (byoToggle) byoToggle.checked = Boolean(byo.enabled);
  const byoBadge = $('#byo-local-badge');
  if (byoBadge) {
    byoBadge.textContent = byo.enabled
      ? (byo.reachable ? 'Connected' : (byo.url ? 'Configured' : 'Enabled'))
      : 'Off';
    byoBadge.className = `api-status-badge ${byo.enabled && byo.reachable ? 'status-live' : (byo.enabled ? 'status-local' : 'status-offline')}`;
  }
  const byoUrlInp = $('#byo-local-url');
  if (byoUrlInp && document.activeElement !== byoUrlInp) byoUrlInp.value = byo.url || '';
  const byoModelInp = $('#byo-local-model');
  if (byoModelInp && document.activeElement !== byoModelInp) byoModelInp.value = byo.model || '';

  // Opt-In Free TECI API ($0 Research Preview) section
  const teciToggle = $('#teci-api-optin-toggle');
  if (teciToggle) teciToggle.checked = Boolean(data.teciApiEnabled);
  const badge = $('#telogins-api-badge');
  if (badge) {
    badge.textContent = data.teciApiEnabled ? apiInfo.label : 'Off (Direct CLIs)';
    badge.className = `api-status-badge ${data.teciApiEnabled ? apiInfo.cls : 'status-offline'}`;
  }
  const urlInp = $('#telogins-api-url');
  if (urlInp && document.activeElement !== urlInp) {
    urlInp.value = data.endpoint || '';
    urlInp.placeholder = data.suggestedUrl || 'https://toolsenabled.ai/api/v1/teci';
  }
  const keyStatus = $('#telogins-key-status');
  const clearBtn = $('#btn-clear-teci-key');
  if (keyStatus) {
    if (!data.teciApiEnabled) {
      keyStatus.textContent = data.keyConfigured
        ? `Opt-in OFF · key stored (${data.keyMasked || 'teci_••••'}) · zero ToolsEnabled phone-home`
        : 'Opt-in OFF · zero ToolsEnabled phone-home (Direct CLIs)';
    } else {
      const isHostedUrl = /toolsenabled\.ai/i.test(String(data.endpoint || data.suggestedUrl || ''));
      keyStatus.textContent = data.keyConfigured
        ? `Opt-in ON · API key saved (${data.keyMasked || 'teci_••••'}) · ${data.storageMode}`
        : (isHostedUrl
            ? 'Opt-in ON (0n — key required) · generate a free key at toolsenabled.ai/account/#teci-api'
            : 'Opt-in ON · custom/local TECI endpoint');
    }
  }
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', !data.keyConfigured);
  }
  const epEl = $('#telogins-endpoint-meta');
  if (epEl) {
    epEl.textContent = data.teciApiEnabled && data.endpoint
      ? String(data.endpoint).replace(/^https?:\/\//, '')
      : 'not active';
  }

  // Render Any API Key / Custom CLI Registry inside TELogins Modal
  const tabApiBtn = $('#custom-tab-api');
  const tabCliBtn = $('#custom-tab-cli');
  const apiForm = $('#custom-api-form');
  const cliForm = $('#custom-cli-form');
  if (tabApiBtn && tabCliBtn) {
    tabApiBtn.classList.toggle('active', customProviderTab === 'api');
    tabApiBtn.setAttribute('aria-selected', String(customProviderTab === 'api'));
    tabCliBtn.classList.toggle('active', customProviderTab === 'cli');
    tabCliBtn.setAttribute('aria-selected', String(customProviderTab === 'cli'));
  }
  if (apiForm) apiForm.classList.toggle('hidden', customProviderTab !== 'api');
  if (cliForm) cliForm.classList.toggle('hidden', customProviderTab !== 'cli');

  const customList = data.customProviders || getCustomProviders();
  const extraStrip = $('#extra-clis-strip');
  if (extraStrip) {
    const extraClis = (data.detectedExtraClis || []).filter((ec) => ec && (ec.installed !== false) && !customList.some((cp) => cp.kind === 'custom-cli' && cp.command === (ec.bin || ec.command || ec.name)));
    if (extraClis.length) {
      extraStrip.classList.remove('hidden');
      extraStrip.innerHTML = `<span class="telogins-sub" style="margin:0">Detected on PATH:</span>` + extraClis.map((ec) => {
        const bin = ec.bin || ec.command || ec.name || '';
        const lbl = ec.label || bin;
        return `<button type="button" class="extra-cli-chip" data-activate-extra-cli="${esc(bin)}" data-extra-label="${esc(lbl)}" title="1-click activate ${esc(bin)} as Custom CLI">+ Activate ${esc(bin)}${ec.version ? ` (${esc(ec.version)})` : ''}</button>`;
      }).join('');
      extraStrip.querySelectorAll('[data-activate-extra-cli]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const cmd = btn.dataset.activateExtraCli;
          const label = btn.dataset.extraLabel || cmd;
          try {
            const res = await api('/api/telogins', 'POST', {
              action: 'add_custom_provider',
              kind: 'custom-cli',
              label,
              command: cmd,
              argsTemplate: ['{prompt}'],
              enabled: true,
            });
            teloginsData = normalizeTeloginsPayload(res);
            renderTeloginsModal();
            renderTopBar();
            showToast(`Activated ${label} CLI`);
          } catch (err) {
            showToast(`Could not activate ${cmd}: ${err.message}`);
          }
        });
      });
    } else {
      extraStrip.classList.add('hidden');
      extraStrip.innerHTML = '';
    }
  }

  const cpListEl = $('#custom-providers-list');
  if (cpListEl) {
    if (customList.length) {
      cpListEl.classList.remove('hidden');
      cpListEl.innerHTML = customList.map((cp, idx) => {
        const isCli = cp.kind === 'custom-cli';
        const subMeta = isCli
          ? `${cp.command || ''} ${Array.isArray(cp.argsTemplate) ? cp.argsTemplate.join(' ') : (cp.argsTemplate || '')}`.trim()
          : `${cp.model || ''} · ${String(cp.baseUrl || '').replace(/^https?:\/\//, '')}${cp.hasApiKey ? ` · ${cp.apiKeyMasked || 'key saved'}` : ' · no key'}`;
        return `
          <div class="telogins-row ${cp.enabled === false ? 'is-disabled' : ''}" data-cp-id="${esc(cp.id)}">
            <span class="telogins-rank">+${idx + 1}</span>
            <div class="telogins-info">
              <div class="telogins-name-row">
                <span class="prov-pill prov-custom">${isCli ? 'CLI' : 'API'}</span>
                <span class="telogins-cli-name">${esc(cp.label || cp.id)}</span>
                <span class="cp-kind-tag">${isCli ? 'Custom CLI' : esc((cp.protocol || 'openai').toUpperCase())}</span>
              </div>
              <div class="telogins-sub mono-code">${esc(subMeta)}</div>
            </div>
            <div class="telogins-controls">
              <label class="switch-wrap" title="${cp.enabled === false ? 'Enable custom provider' : 'Disable custom provider'}">
                <input type="checkbox" data-cp-toggle="${esc(cp.id)}" ${cp.enabled === false ? '' : 'checked'} aria-label="Toggle ${esc(cp.label || cp.id)}">
                <span class="switch-track"></span>
              </label>
              <button type="button" class="cp-remove-btn" data-cp-remove="${esc(cp.id)}" title="Remove ${esc(cp.label || cp.id)}" aria-label="Remove ${esc(cp.label || cp.id)}">✕</button>
            </div>
          </div>
        `;
      }).join('');
      cpListEl.querySelectorAll('[data-cp-toggle]').forEach((inp) => {
        inp.addEventListener('change', async () => {
          const id = inp.dataset.cpToggle;
          const enabled = inp.checked;
          try {
            const res = await api('/api/telogins', 'POST', { action: 'toggle_custom_provider', id, enabled });
            teloginsData = normalizeTeloginsPayload(res);
            renderTeloginsModal();
            renderTopBar();
          } catch (err) {
            showToast(`Custom provider toggle: ${err.message}`);
          }
        });
      });
      cpListEl.querySelectorAll('[data-cp-remove]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.cpRemove;
          try {
            const res = await api('/api/telogins', 'POST', { action: 'remove_custom_provider', id });
            teloginsData = normalizeTeloginsPayload(res);
            renderTeloginsModal();
            renderTopBar();
            showToast('Removed custom provider');
          } catch (err) {
            showToast(`Could not remove provider: ${err.message}`);
          }
        });
      });
    } else {
      cpListEl.classList.add('hidden');
      cpListEl.innerHTML = '';
    }
  }

  // Opt-In TEHarness Connect ($8/mo managed encrypted relay / self-hosted free) section
  const conn = data.connect || {};
  const connToggle = $('#connect-optin-toggle');
  if (connToggle) connToggle.checked = Boolean(conn.enabled);
  const connBadge = $('#connect-badge');
  if (connBadge) {
    connBadge.textContent = conn.enabled
      ? (conn.mode === 'managed' ? 'Configured ($8/mo · 6 max)' : 'Configured (Self-Hosted)')
      : 'Off';
    connBadge.className = `api-status-badge ${conn.enabled ? 'status-local' : 'status-offline'}`;
  }
  const connModeSel = $('#connect-mode-select');
  if (connModeSel && document.activeElement !== connModeSel) {
    connModeSel.value = conn.mode === 'managed' ? 'managed' : 'self-hosted';
  }
  const connUrlInp = $('#connect-relay-url');
  if (connUrlInp && document.activeElement !== connUrlInp) {
    connUrlInp.value = conn.relayUrl || '';
  }
}

// ---------------------------------------------------------------------------
// Modals, Shortcuts, Resizer, Keyboard Palette & Live SSE
// ---------------------------------------------------------------------------
function dialogControls(dialog) {
  return [...dialog.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled, a[href], [tabindex]')]
    .filter((el) => el.tabIndex >= 0 && el.getClientRects().length);
}

function containTab(event, panel) {
  if (event.key !== 'Tab') return;
  const controls = dialogControls(panel);
  const first = controls[0];
  const last = controls.at(-1);
  if (!panel.contains(document.activeElement) ||
      (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

function openCompactRail(target) {
  const rail = $('#left-rail');
  rail.classList.add('mobile-open');
  $('#btn-toggle-rail').setAttribute('aria-expanded', 'true');
  const selected = rail.querySelector('.lead-item.active');
  (target || (selected?.getClientRects().length ? selected : $('#lead-search'))).focus();
}

function closeCompactRail(target = $('#btn-toggle-rail')) {
  const rail = $('#left-rail');
  if (!rail.classList.contains('mobile-open')) return;
  rail.classList.remove('mobile-open');
  $('#btn-toggle-rail').setAttribute('aria-expanded', 'false');
  target?.focus();
}

function cliLimitsScopeText(workspace, computer) {
  if (workspace && computer) return `Applies to the ${workspace.name} workspace on ${computer.name}`;
  if (workspace) return `Applies to the ${workspace.name} workspace on every computer`;
  if (computer) return `Applies to ${computer.name} in every workspace`;
  return 'Hub defaults for every workspace and computer';
}

let refreshCliLimitEffects = null;

async function openCliLimits() {
  closeAllModals();
  showDialog('cli-limits');
  await loadCliLimits();
}

// Loads the limits for the scope selected in System -> Launch capacity. The dialog's own Workspace and Computer pickers
// change that same selection, so the section behind the dialog always shows the scope being edited.
async function loadCliLimits(focusAfterLoad) {
  const form = $('#cli-limits-form');
  const status = $('#cli-limits-status');
  const path = launchScopePath();
  const launchNow = currentLaunchCapacity();
  const { workspace, computer } = launchNow;
  const scoped = Boolean(workspace || computer);
  const pickers = { workspace: $('#cli-limits-workspace'), computer: $('#cli-limits-computer') };
  $('#cli-limits-scope').textContent = cliLimitsScopeText(workspace, computer);
  $('#cli-limits-inherit').hidden = !scoped;
  $('#cli-clis-help').textContent = scoped ? 'Counts CLIs running in this scope. The hub cap still applies.' : 'Counts CLIs running across the hub.';
  const effects = {
    maxCpuPercent: $('#cli-cpu-effect'), maxConcurrentClis: $('#cli-clis-effect'),
    maxLoadPerCore: $('#cli-load-effect'), remoteFallbackSec: $('#cli-fallback-effect'),
  };
  refreshCliLimitEffects = null;
  const inputs = [...form.querySelectorAll('input')];
  const button = form.querySelector('button[type="submit"]');
  const setDisabled = disabled => {
    for (const control of [...inputs, ...Object.values(pickers), button]) control.disabled = disabled;
  };
  const request = Symbol();
  form.loadRequest = request;
  const current = () => shownDialog?.id === 'cli-limits' && form.loadRequest === request;
  setDisabled(true);
  form.reset();
  for (const line of Object.values(effects)) { line.textContent = ''; delete line.dataset.warn; }
  pickers.workspace.innerHTML = [{ id: '', name: 'All workspaces' }, ...launchNow.workspaces]
    .map(ws => `<option value="${esc(ws.id)}">${esc(ws.name)}</option>`).join('');
  pickers.computer.innerHTML = [{ id: '', name: 'All computers' }, ...launchNow.computers]
    .map(comp => `<option value="${esc(comp.id)}">${esc(comp.name)}${comp.status === 'offline' ? ' (offline)' : ''}</option>`).join('');
  pickers.workspace.value = launchWorkspaceId;
  pickers.computer.value = launchComputerId;
  status.textContent = 'Loading limits…';
  $('#cli-limits-close').onclick = () => hideDialog('cli-limits');
  $('#cli-limits-cancel').onclick = () => hideDialog('cli-limits');
  let settings = null;
  const dirty = () => settings && inputs.some(input => input.value !== String(settings[input.name] ?? ''));
  for (const [kind, picker] of Object.entries(pickers)) {
    picker.onchange = () => {
      if (dirty()) {
        picker.value = kind === 'workspace' ? launchWorkspaceId : launchComputerId;
        status.textContent = 'Save or cancel before changing scope.';
        return;
      }
      if (kind === 'workspace') launchWorkspaceId = picker.value;
      else launchComputerId = picker.value;
      renderDoctorView(true);
      dialogOpener = $('#btn-cli-limits') || dialogOpener;
      void loadCliLimits(picker);
    };
  }
  try {
    const profile = await api(path, 'GET');
    if (!current()) return;
    settings = scoped ? profile.overrides : profile.limits;
    for (const input of inputs) {
      input.required = !scoped;
      input.value = settings[input.name] ?? '';
      const inherited = profile.inherited[input.name];
      input.placeholder = scoped ? (inherited == null ? 'No extra cap' : `Default ${inherited}`) : '';
    }
    setDisabled(false);
    // What each typed value would do with the current readings; blank in a scope means its inherited value.
    const refresh = () => {
      if (!current()) return;
      const launch = currentLaunchCapacity();
      const scope = { workspaceId: launchWorkspaceId, computerId: launchComputerId };
      for (const input of inputs) {
        const blank = input.value === '';
        const value = blank ? (scoped ? profile.inherited[input.name] ?? null : NaN) : input.valueAsNumber;
        const effect = input.name === 'maxConcurrentClis'
          ? launchClisEffect({ used: launch.used, hubLimit: launch.caps[0]?.limit, scoped }, value)
          : input.name === 'remoteFallbackSec' ? launchFallbackEffect(value)
            : launchLimitEffect(launch, scope, input.name, value);
        effects[input.name].textContent = effect.text;
        effects[input.name].toggleAttribute('data-warn', effect.warn);
      }
    };
    refreshCliLimitEffects = refresh;
    form.oninput = refresh;
    refresh();
    if (focusAfterLoad) focusAfterLoad.focus();
    else {
      inputs[0].focus();
      inputs[0].select();
    }
    status.textContent = '';
    form.onsubmit = async event => {
      event.preventDefault();
      if (button.disabled) return;
      const changes = {};
      for (const input of inputs) {
        const value = scoped && input.value === '' ? null : input.valueAsNumber;
        if (value !== null && !(value > 0)) { status.textContent = 'Enter a positive value.'; input.focus(); return; }
        if (value !== (settings[input.name] ?? null)) changes[input.name] = value;
      }
      setDisabled(true);
      try {
        if (Object.keys(changes).length) await api(path, 'POST', changes);
        if (current()) { hideDialog('cli-limits'); showToast('Launch limits saved'); }
      } catch (err) {
        if (current()) { status.textContent = err.message; setDisabled(false); }
      }
    };
  } catch (err) {
    if (current()) status.textContent = err.message;
  }
}

function showDialog(id) {
  shownDialog = document.getElementById(id);
  if (!shownDialog) return;
  dialogOpener = document.activeElement;
  resolveDialogRailOpener = rememberLeadListControl(dialogOpener);
  shownDialog.classList.remove('hidden');
  $('#studio').inert = true;
  dialogControls(shownDialog)[0]?.focus({ preventScroll: true });
}

function hideDialog(id) {
  if (!shownDialog || shownDialog.id !== id) return;
  if (id === 'native-workspaces') { closeFiles?.(); closeFiles = null; }
  if (id === 'vault-backdrop') vaultPanel?.reset();
  shownDialog.classList.add('hidden');
  shownDialog = null;
  $('#studio').inert = false;
  let opener = dialogOpener;
  if (!opener?.isConnected && resolveDialogRailOpener) opener = resolveDialogRailOpener();
  resolveDialogRailOpener = null;
  if (!opener || opener === document.body || !opener.getClientRects().length) {
    opener = compactViewport.matches && opener?.closest('#left-rail') ? $('#btn-toggle-rail')
      : (activeView === 'chat' ? $('#main-input') : $('.tab-btn.active'));
  }
  dialogOpener = null;
  if (opener && typeof opener.focus === 'function') {
    try { opener.focus({ preventScroll: true }); } catch {}
  }
}

function closeAllModals() {
  if (shownDialog) hideDialog(shownDialog.id);
  $('#toast')?.classList.add('hidden');
}

function openShortcutsModal() {
  closeAllModals();
  showDialog('shortcuts-backdrop');
}

function populateWorkspaceModelSelect(providerId, selectedModel = null) {
  const sel = $('#ws-default-model');
  if (!sel) return;
  const models = getProviderModels(providerId || 'antigravity');
  sel.innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
  if (selectedModel && models.some((m) => m.id === selectedModel)) {
    sel.value = selectedModel;
  } else if (models.length) {
    sel.value = models[0].id;
  }
}

let workspaceAttachments;
function launchComputers(lead, extraConnectDevices = null) {
  const mergedConnect = extraConnectDevices && extraConnectDevices.length
    ? [...(connectedDevicesCache || []), ...extraConnectDevices]
    : (connectedDevicesCache || []);
  return workerDispatchComputers(
    state?.workspaces || [],
    lead,
    computerInventory(state?.computers),
    state?.fleet?.computers || [],
    mergedConnect
  );
}

function openWorkspaceModal(wsId = null, fallbackPath = null, fallbackComp = null, tesiWorkspace = null) {
  closeAllModals();
  const ws = tesiWorkspace || workspaceForLead(state?.workspaces || [], { workspaceId: wsId, workspace: fallbackPath, computerId: fallbackComp });
  $('#ws-id').value = ws?.id || 'ws-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  $('#ws-name').value = ws?.name || (fallbackPath ? workspaceBaseName(fallbackPath) : '');
  const managed = ws?.managedBy === 'tesi';
  $('#workspace-form').dataset.tesiId = managed ? ws.id : '';
  const chooseType = !ws && !fallbackPath && Boolean(tesiHomeUrl);
  $('#ws-create-options').classList.toggle('hidden', !chooseType);
  $('#workspace-form').classList.toggle('hidden', chooseType);
  if (chooseType) {
    $('#ws-create-tesi').href = tesiHomeUrl;
    $('#ws-create-local').onclick = () => {
      $('#ws-create-options').classList.add('hidden');
      $('#workspace-form').classList.remove('hidden');
      $('#workspace-modal-title').textContent = 'New Local Workspace';
      $('#ws-name').focus();
    };
  }
  $('#workspace-modal-title').textContent = managed ? ws.name : (ws ? `Edit Workspace — ${ws.name}` : 'New Workspace');
  $('#ws-managed').classList.toggle('hidden', !managed);
  const connected = $('#ws-connected-devices');
  connected.classList.toggle('hidden', !managed);
  connected.replaceChildren();
  if (managed) {
    connected.textContent = 'Checking connected computers…';
    api('/api/workspace-files/computers?workspaceId=' + encodeURIComponent(ws.id)).then(data => {
      if ($('#workspace-form')?.dataset.tesiId !== ws.id) return;
      const rows = data.devices.map(device => {
        const row = document.createElement('div');
        row.textContent = device.name + ' · ' + (device.status === 'unknown' ? 'Status unavailable' : device.status) +
          (device.workAllowed ? ' · Workers allowed' : ' · No workers');
        return row;
      });
      connected.replaceChildren(...rows);
      if (!rows.length) connected.textContent = 'No computers attached';
    }).catch(() => {
      if ($('#workspace-form')?.dataset.tesiId === ws.id) connected.textContent = 'Could not verify connected computers';
    });
  }
  const tesiLink = $('#ws-open-tesi');
  tesiLink.removeAttribute('href');
  if (tesiWorkspaceUrl(ws)) tesiLink.href = tesiWorkspaceUrl(ws);
  tesiLink.classList.toggle('hidden', !tesiLink.hasAttribute('href'));
  for (const id of ['ws-name', 'ws-computer', 'ws-default-provider', 'ws-folder-mode', 'ws-default-model', 'ws-policy-preset', 'ws-knowledge-mode', 'ws-vault-scope', 'ws-isolation-mode', 'ws-computer-card-isolation', 'ws-folder-access', 'ws-cross-computer-access', 'ws-board-sharing', 'ws-passkey-sharing']) {
    const el = $('#' + id);
    if (!el) continue;
    el.disabled = managed;
    el.closest('label')?.classList.toggle('hidden', managed);
  }
  const presetSelect = $('#ws-policy-preset');
  const isoSelect = $('#ws-isolation-mode');
  const kbSelect = $('#ws-knowledge-mode');
  const vaultSelect = $('#ws-vault-scope');
  const syncProjWrap = $('#ws-sync-projects-wrap');
  const syncProjInput = $('#ws-knowledge-sync-projects');
  const cardIsoSelect = $('#ws-computer-card-isolation');
  const folderAccessSelect = $('#ws-folder-access');
  const crossCompSelect = $('#ws-cross-computer-access');
  const boardSharingSelect = $('#ws-board-sharing');
  const wsPkSelect = $('#ws-passkey-sharing');
  const protectedScopesHint = $('#ws-protected-scopes-hint');
  if (protectedScopesHint) protectedScopesHint.hidden = true;
  if (syncProjWrap) syncProjWrap.classList.add('hidden');
  if (!managed && isoSelect && kbSelect && vaultSelect) {
    const pol = ws?.policy || {};
    isoSelect.value = ws?.isolationMode || 'standard';
    let knowledgeMode = ws ? (pol.knowledgeMode || ws.knowledgeMode || (ws.isolatedKnowledge ? 'isolated' : 'host')) : 'isolated';
    const rawVault = pol.vaultScope || ws?.vaultScope || (ws?.isolatedVault ? 'workspace' : 'shared');
    const savedVaultScope = rawVault === 'off' ? 'off' : (rawVault === 'workspace' ? 'workspace' : 'user');
    let vaultScope = savedVaultScope;
    vaultSelect.dataset.savedScope = savedVaultScope;
    if (syncProjInput) {
      const projs = Array.isArray(pol.knowledgeSyncProjects ?? ws?.knowledgeSyncProjects)
        ? (pol.knowledgeSyncProjects ?? ws?.knowledgeSyncProjects) : [];
      syncProjInput.value = projs.join(', ');
    }
    if (cardIsoSelect) cardIsoSelect.value = pol.computerCardIsolation || ws?.computerCardIsolation || 'auto';
    if (folderAccessSelect) folderAccessSelect.value = pol.folderAccess || ws?.folderAccess || (ws?.folderScope === 'restricted' ? 'workspace' : 'open');
    if (crossCompSelect) crossCompSelect.value = pol.crossComputerAccess || ws?.crossComputerAccess || 'workspace';
    if (boardSharingSelect) boardSharingSelect.value = pol.boardSharing || ws?.boardSharing || 'shared';
    if (wsPkSelect) wsPkSelect.value = pol.passkeySharing || ws?.passkeySharing || 'inherit';

    const updateSyncWrap = () => {
      if (syncProjWrap) syncProjWrap.classList.toggle('hidden', managed || kbSelect.value !== 'synced');
    };
    const syncPresetIndicator = () => {
      if (!presetSelect) return;
      if (kbSelect.value === 'host' && vaultSelect.value === 'user' && folderAccessSelect?.value === 'open'
          && crossCompSelect?.value === 'shared' && boardSharingSelect?.value === 'shared'
          && (cardIsoSelect?.value || 'auto') === 'auto' && (wsPkSelect?.value || 'inherit') === 'inherit') {
        presetSelect.value = 'easy-access';
      } else if (kbSelect.value === 'synced' && vaultSelect.value === 'user' && folderAccessSelect?.value === 'workspace'
          && crossCompSelect?.value === 'workspace' && boardSharingSelect?.value === 'shared'
          && (cardIsoSelect?.value || 'auto') === 'auto' && (wsPkSelect?.value || 'inherit') === 'inherit') {
        presetSelect.value = 'balanced';
      } else if (kbSelect.value === 'isolated' && vaultSelect.value === 'workspace' && folderAccessSelect?.value === 'workspace'
          && crossCompSelect?.value === 'workspace' && boardSharingSelect?.value === 'workspace'
          && cardIsoSelect?.value === 'microvm' && wsPkSelect?.value === 'off') {
        presetSelect.value = 'strict';
      } else {
        presetSelect.value = 'custom';
      }
    };

    kbSelect.onchange = () => { knowledgeMode = kbSelect.value; updateSyncWrap(); syncPresetIndicator(); };
    vaultSelect.onchange = () => { vaultScope = vaultSelect.value; syncPresetIndicator(); };
    for (const s of [cardIsoSelect, folderAccessSelect, crossCompSelect, boardSharingSelect, wsPkSelect]) {
      if (s) s.onchange = syncPresetIndicator;
    }
    if (presetSelect) {
      presetSelect.onchange = () => {
        if (workspaceConnectorScopesLocked(ws, isoSelect.value)) return;
        if (presetSelect.value === 'easy-access') {
          knowledgeMode = 'host'; kbSelect.value = 'host';
          vaultScope = 'user'; vaultSelect.value = 'user';
          if (cardIsoSelect) cardIsoSelect.value = 'auto';
          if (folderAccessSelect) folderAccessSelect.value = 'open';
          if (crossCompSelect) crossCompSelect.value = 'shared';
          if (boardSharingSelect) boardSharingSelect.value = 'shared';
          if (wsPkSelect) wsPkSelect.value = 'inherit';
        } else if (presetSelect.value === 'balanced') {
          knowledgeMode = 'synced'; kbSelect.value = 'synced';
          vaultScope = 'user'; vaultSelect.value = 'user';
          if (cardIsoSelect) cardIsoSelect.value = 'auto';
          if (folderAccessSelect) folderAccessSelect.value = 'workspace';
          if (crossCompSelect) crossCompSelect.value = 'workspace';
          if (boardSharingSelect) boardSharingSelect.value = 'shared';
          if (wsPkSelect) wsPkSelect.value = 'inherit';
        } else if (presetSelect.value === 'strict') {
          knowledgeMode = 'isolated'; kbSelect.value = 'isolated';
          vaultScope = 'workspace'; vaultSelect.value = 'workspace';
          if (cardIsoSelect) cardIsoSelect.value = 'microvm';
          if (folderAccessSelect) folderAccessSelect.value = 'workspace';
          if (crossCompSelect) crossCompSelect.value = 'workspace';
          if (boardSharingSelect) boardSharingSelect.value = 'workspace';
          if (wsPkSelect) wsPkSelect.value = 'off';
        }
        updateSyncWrap();
      };
    }
    isoSelect.onchange = () => {
      const locked = workspaceConnectorScopesLocked(ws, isoSelect.value);
      kbSelect.disabled = locked;
      kbSelect.value = locked ? 'isolated' : knowledgeMode;
      vaultSelect.disabled = locked;
      vaultSelect.value = locked ? 'workspace' : vaultScope;
      if (presetSelect) presetSelect.disabled = locked;
      if (folderAccessSelect) { folderAccessSelect.disabled = locked; if (locked) folderAccessSelect.value = 'workspace'; }
      if (crossCompSelect) { crossCompSelect.disabled = locked; if (locked) crossCompSelect.value = 'workspace'; }
      if (boardSharingSelect) { boardSharingSelect.disabled = locked; if (locked) boardSharingSelect.value = 'workspace'; }
      if (protectedScopesHint) protectedScopesHint.hidden = !locked;
      updateSyncWrap();
      syncPresetIndicator();
    };
    isoSelect.onchange();
  }
  $('#ws-allowed-computers').parentElement.classList.toggle('hidden', managed);
  $('#btn-save-workspace').classList.toggle('hidden', managed);
  const folders = workspaceFolders(ws);
  const foldersSelect = $('#ws-folders');
  foldersSelect.replaceChildren(...folders.map((f, i) => new Option((f.name || f.path) + ' · ' + (ws?.computers?.find(c => c.computerId === f.computerId)?.name || computerDisplayNameFor(f.computerId)), String(i))));
  foldersSelect.closest('label').classList.toggle('hidden', !folders.length);
  const lead = activeLead();
  const currentFolder = folders.findIndex(f => f.path === lead?.workspace && f.computerId === lead?.computerId);
  foldersSelect.selectedIndex = currentFolder < 0 ? 0 : currentFolder;
  const people = workspacePeople(ws);
  $('#ws-members').textContent = people.length ? 'Workspace access: ' + people.join(', ') : '';
  $('#ws-members').hidden = !people.length;
  const mode = $('#ws-folder-mode');
  mode.querySelector('option[value="keep"]')?.remove();
  mode.prepend(new Option(ws ? 'Keep current folders' : 'Add folders later', 'keep'));
  mode.value = ws || !fallbackPath ? 'keep' : 'existing';
  const pathInput = $('#ws-path');
  pathInput.value = ws ? '' : fallbackPath || '';
  const updateFolderMode = () => {
    const adding = mode.value !== 'keep';
    pathInput.disabled = !adding;
    pathInput.required = adding;
    pathInput.closest('label').classList.toggle('hidden', !adding);
  };
  mode.onchange = updateFolderMode;
  updateFolderMode();
  let devices = [];
  let primary = ws ? ws.computerId || '' : fallbackComp || 'local';
  const attached = new Map(workspaceMembers(ws || {computerId: primary}).map(m => [m.computerId, m.allowWorkers !== false]));
  workspaceAttachments = attached;
  const compSel = $('#ws-computer');
  const grid = $('#ws-allowed-computers');
  const renderComputers = () => {
    const hosts = computerInventory(state?.computers, devices, ws);
    const savedPrimary = primary && !hosts.some(c => c.id === primary)
      ? `<option value="${esc(primary)}" hidden>Current workspace computer</option>` : '';
    compSel.innerHTML = savedPrimary + (primary ? '' : '<option value="">No primary computer</option>') + hosts.map(c => `<option value="${esc(c.id)}">${esc(c.name || c.id)}</option>`).join('');
    compSel.value = primary;
    grid.innerHTML = hosts.map(c => {
      const isAttached = attached.has(c.id);
      const wsAllow = Boolean(attached.get(c.id));
      const hostViewerOnly = c.allowWorkers === false || c.workAllowed === false;
      const roleHint = hostViewerOnly
        ? ' · Viewer only on computer'
        : (isAttached && !wsAllow ? ' (Viewer only)' : '');
      return `<div class="ws-computer-row">
      <label><input type="checkbox" data-attach value="${esc(c.id)}" ${isAttached ? 'checked' : ''}> ${esc(c.name || c.id)} ${c.status ? '· ' + esc(c.status) : ''}${hostViewerOnly ? '<span class="field-hint"> · Viewer only</span>' : ''}</label>
      <label><input type="checkbox" data-workers value="${esc(c.id)}" aria-label="Allow workers on ${esc(c.name || c.id)}" ${wsAllow ? 'checked' : ''} ${isAttached ? '' : 'disabled'}> Allow workers${roleHint && !hostViewerOnly ? `<span class="field-hint">${esc(roleHint)}</span>` : ''}</label>
    </div>`;
    }).join('');
  };
  compSel.onchange = () => {
    primary = compSel.value;
    if (primary && !attached.has(primary)) attached.set(primary, true);
    renderComputers();
  };
  grid.onchange = ({target}) => {
    if (target.hasAttribute('data-workers')) attached.set(target.value, target.checked);
    else if (target.checked) attached.set(target.value, true);
    else attached.delete(target.value);
    if (!attached.has(primary)) primary = attached.keys().next().value || '';
    renderComputers();
  };
  renderComputers();
  const inventoryPath = ws ? '/api/connected-computers?workspaceId=' + encodeURIComponent(ws.id) : '/api/connected-computers';
  if (!managed) api(inventoryPath).then(data => {
    if (workspaceAttachments !== attached) return;
    if (!Array.isArray(data.devices)) throw new Error('Missing connected computers');
    devices = data.devices;
    renderComputers();
  }).catch(() => showToast('Could not refresh connected computers'));
  const switchBtn = $('#ws-switch');
  const updateSwitch = () => {
    const folder = folders[foldersSelect.selectedIndex];
    switchBtn.hidden = managed || !ws || !lead || (lead.workspaceId === ws.id &&
      (!folder || (folder.path === lead.workspace && folder.computerId === lead.computerId)));
    switchBtn.classList.toggle('hidden', switchBtn.hidden);
  };
  foldersSelect.onchange = updateSwitch;
  updateSwitch();
  switchBtn.onclick = async () => {
    try {
      const lead = activeLead();
      const computerId = workspaceSwitchComputer(ws, lead, computerInventory(state.computers), state?.fleet?.computers || [], connectedDevicesCache || []);
      if (!computerId) return showToast('No worker computers available');
      const folder = folders[foldersSelect.selectedIndex];
      if (folder && folder.computerId !== computerId) return showToast('Select a folder on the lead computer');
      await api(`/api/leads/${lead.id}`, 'PATCH', {workspaceId: ws.id, computerId, ...(folder && {workspace: folder.path})});
      $('#workspace-backdrop').classList.add('hidden');
    } catch (err) { showToast(err.message); }
  };

  const orderedPids = getOrderedProviderIds();
  const defProv = ws?.defaultProvider || activeLead()?.provider || orderedPids[0] || 'antigravity';
  const provSel = $('#ws-default-provider');
  if (provSel) {
    provSel.innerHTML = orderedPids.map((pid) => `<option value="${esc(pid)}">${esc(getProviderDisplayMeta(pid).name)}</option>`).join('');
    provSel.value = orderedPids.includes(defProv) ? defProv : (orderedPids[0] || 'antigravity');
  }
  populateWorkspaceModelSelect(provSel?.value || 'antigravity', ws?.defaultModel || null);

  const rmBtn = $('#btn-remove-workspace');
  const rmHint = $('#ws-remove-hint');
  if (rmBtn) {
    rmBtn.classList.toggle('hidden', !ws?.id || managed);
    rmBtn.dataset.wsId = ws?.id || '';
  }
  if (rmHint) {
    rmHint.classList.toggle('hidden', Boolean(ws?.id) || !fallbackPath);
  }

  showDialog('workspace-backdrop');
  (chooseType ? $('#ws-create-tesi') : managed ? foldersSelect : $('#ws-name')).focus();
}

function parseIsolationSlashArgs(rawArgs = '') {
  const knowledgeModes = ['host', 'isolated'];
  const tevaultModes = ['host', 'isolated'];
  const teloginsModes = ['all', 'workspace'];
  const encryptionModes = ['standard', 'encrypted-folder', 'microvm-luks2'];
  const passkeyModes = ['inherit', 'on', 'off'];
  const accountRe = /^[A-Za-z0-9._:@/-]{1,120}$/;
  const text = String(rawArgs || '').trim();
  if (!text) return { ok: true, action: 'open', workspaceId: null, patch: {} };
  if (/^(status|show|info)$/i.test(text)) return { ok: true, action: 'status', workspaceId: null, patch: {} };
  const tokens = text.split(/\s+/).filter(Boolean);
  const patch = {};
  let workspaceId = null;
  const usage = 'Usage: /isolation [status | knowledge=host|isolated tevault=host|isolated telogins=all|workspace encryption=standard|encrypted-folder|microvm-luks2 passkey=inherit|on|off accounts=id1,id2]';
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq <= 0) return { ok: false, error: usage };
    const k = tok.slice(0, eq).trim().toLowerCase();
    const v = tok.slice(eq + 1).trim();
    const lv = v.toLowerCase();
    if (k === 'workspace' || k === 'ws') {
      if (!v) return { ok: false, error: usage };
      workspaceId = v;
    } else if (k === 'knowledge' || k === 'k' || k === 'knowledgemode') {
      if (!knowledgeModes.includes(lv)) return { ok: false, error: `knowledge must be host or isolated. ${usage}` };
      patch.knowledgeMode = lv;
    } else if (k === 'tevault' || k === 'vault' || k === 'v' || k === 'tevaultmode') {
      if (!tevaultModes.includes(lv)) return { ok: false, error: `tevault must be host or isolated. ${usage}` };
      patch.tevaultMode = lv;
    } else if (k === 'telogins' || k === 'logins' || k === 'l' || k === 'teloginsmode') {
      if (!teloginsModes.includes(lv)) return { ok: false, error: `telogins must be all or workspace. ${usage}` };
      patch.teloginsMode = lv;
    } else if (k === 'encryption' || k === 'enc' || k === 'e' || k === 'tier' || k === 'sandbox' || k === 'isolation' || k === 'encryptionmode' || k === 'isolationmode') {
      const mapped = lv === 'fenced' || lv === 'folder' ? 'encrypted-folder' : (lv === 'microvm' || lv === 'luks2' ? 'microvm-luks2' : lv);
      if (!encryptionModes.includes(mapped)) return { ok: false, error: `encryption must be standard, encrypted-folder, or microvm-luks2. ${usage}` };
      patch.encryptionMode = mapped;
    } else if (k === 'passkey' || k === 'passkeys' || k === 'passkeysharing') {
      if (!passkeyModes.includes(lv)) return { ok: false, error: `passkey must be inherit, on, or off. ${usage}` };
      patch.passkeySharing = lv;
    } else if (k === 'accounts' || k === 'seats' || k === 'teloginsaccounts') {
      const list = lv === 'none' || lv === 'clear' || !v ? [] : v.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.some((id) => !accountRe.test(id))) return { ok: false, error: 'Invalid account ID in accounts= list.' };
      patch.teloginsAccounts = list;
    } else {
      return { ok: false, error: `Unknown /isolation key "${k}". ${usage}` };
    }
  }
  if (!Object.keys(patch).length) return { ok: true, action: 'open', workspaceId, patch: {} };
  return { ok: true, action: 'patch', workspaceId, patch };
}

function formatIsolationSummaryText(wsName, iso) {
  const i = iso || {};
  const enc = i.encryptionMode === 'microvm-luks2' ? 'MicroVM+LUKS2' : (i.encryptionMode === 'encrypted-folder' ? 'Fenced Folder' : 'Standard');
  const tl = i.teloginsMode === 'workspace' ? `workspace(${Array.isArray(i.teloginsAccounts) ? i.teloginsAccounts.length : 0})` : 'all';
  return `${wsName || 'Workspace'} · Knowledge:${i.knowledgeMode || 'host'} · TEVault:${i.tevaultMode || 'host'} · TELogins:${tl} · Enc:${enc}`;
}

function renderIsolationAccountRows(accounts, selectedSet) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!list.length) return '<span class="field-hint">No CLI subscriptions configured in TELogins yet.</span>';
  return list.map((acc) => {
    const checked = selectedSet && selectedSet.has(acc.id) ? ' checked' : '';
    const label = esc(acc.label || acc.id);
    const meta = esc(`${acc.provider || ''} · ${acc.computerId || 'local'}`);
    const val = esc(acc.id);
    return `<label class="ws-check-row"><input type="checkbox" class="iso-account-cb" value="${val}"${checked}><span>${label}</span><small class="field-hint">${meta}</small></label>`;
  }).join('');
}

function resolveWebIsolationWorkspace(explicitWsId = null) {
  const list = Array.isArray(state?.workspaces) ? state.workspaces : [];
  if (!list.length) return null;
  if (explicitWsId) {
    const q = String(explicitWsId).trim().toLowerCase();
    return list.find((w) => String(w.id || '').toLowerCase() === q)
      || list.find((w) => String(w.name || '').toLowerCase() === q)
      || null;
  }
  const lead = activeLead();
  const leadWs = lead ? workspaceForLead(lead, list) : null;
  return leadWs || list.find((w) => w.id === state?.defaultWorkspaceId) || list[0] || null;
}

async function loadIsolationModalForWorkspace(wsId) {
  const data = await api(`/api/workspaces/${encodeURIComponent(wsId)}/isolation`);
  const iso = data.isolation || {};
  const encTiers = ['standard', 'encrypted-folder', 'microvm-luks2'];
  const minRank = Math.max(0, encTiers.indexOf(iso.encryptionMode || 'standard'));
  const wsSel = $('#iso-workspace');
  if (wsSel) wsSel.value = wsId;
  const sysHint = $('#iso-systems-hint');
  if (sysHint) {
    const compText = (data.computers || []).map((c) => c.name || c.id).join(', ');
    sysHint.textContent = compText ? `Systems in workspace: ${compText}` : 'Systems in workspace: This computer';
  }
  const kEl = $('#iso-knowledge-mode');
  if (kEl) { kEl.value = iso.knowledgeMode || 'host'; kEl.disabled = Boolean(iso.locked?.knowledge); }
  const vEl = $('#iso-tevault-mode');
  if (vEl) { vEl.value = iso.tevaultMode || 'host'; vEl.disabled = Boolean(iso.locked?.tevault); }
  const lEl = $('#iso-telogins-mode');
  if (lEl) lEl.value = iso.teloginsMode || 'all';
  const pEl = $('#iso-passkey-sharing');
  if (pEl) pEl.value = iso.passkeySharing || 'inherit';
  const eEl = $('#iso-encryption-mode');
  if (eEl) {
    eEl.value = iso.encryptionMode || 'standard';
    for (const opt of Array.from(eEl.options)) {
      const idx = encTiers.indexOf(opt.value);
      opt.disabled = idx >= 0 && idx < minRank;
    }
  }
  const accWrap = $('#iso-accounts-wrap');
  const accList = $('#iso-accounts-list');
  const selectedSet = new Set(iso.teloginsAccounts || []);
  if (accList) accList.innerHTML = renderIsolationAccountRows(data.availableAccounts || [], selectedSet);
  if (accWrap) accWrap.classList.toggle('hidden', (iso.teloginsMode || 'all') !== 'workspace');
}

async function openIsolationModal(explicitWsId = null) {
  const workspaces = Array.isArray(state?.workspaces) ? state.workspaces : [];
  const ws = resolveWebIsolationWorkspace(explicitWsId);
  if (!ws) return showToast(explicitWsId ? `Workspace "${explicitWsId}" not found` : 'No workspace found — create one first.');
  const wsSel = $('#iso-workspace');
  if (wsSel) {
    wsSel.innerHTML = workspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.name || w.id)}</option>`).join('');
    wsSel.value = ws.id;
  }
  showDialog('isolation-backdrop');
  try {
    await loadIsolationModalForWorkspace(ws.id);
  } catch (err) {
    showToast(`Could not load workspace isolation: ${err.message}`);
  }
}

async function handleIsolationSlash(argText) {
  const parsed = parseIsolationSlashArgs(argText);
  if (!parsed.ok) return showToast(parsed.error);
  const ws = resolveWebIsolationWorkspace(parsed.workspaceId);
  if (!ws) return showToast(parsed.workspaceId ? `Workspace "${parsed.workspaceId}" not found` : 'No workspace found — create one first.');
  if (parsed.action === 'open') {
    await openIsolationModal(ws.id);
    return;
  }
  if (parsed.action === 'status') {
    try {
      const data = await api(`/api/workspaces/${encodeURIComponent(ws.id)}/isolation`);
      showToast(formatIsolationSummaryText(data.workspaceName || ws.name, data.isolation));
    } catch (err) {
      showToast(err.message);
    }
    return;
  }
  try {
    const res = await api(`/api/workspaces/${encodeURIComponent(ws.id)}/isolation`, 'PATCH', parsed.patch);
    if (res?.state) applyState(res.state);
    showToast(`Updated: ${formatIsolationSummaryText(res?.workspaceName || ws.name, res?.isolation)}`);
  } catch (err) {
    showToast(err.message);
  }
}

function syncSettingsExecButtons() {
  const isLive = settingsExecModeDraft === 'live-cli';
  const prevBtn = $('#set-exec-preview');
  const liveBtn = $('#set-exec-live');
  if (prevBtn) {
    prevBtn.classList.toggle('active', !isLive);
    prevBtn.setAttribute('aria-selected', String(!isLive));
  }
  if (liveBtn) {
    liveBtn.classList.toggle('active', isLive);
    liveBtn.setAttribute('aria-selected', String(isLive));
  }
}

function renderSettingsComputersList() {
  const listEl = $('#settings-computers-list');
  if (!listEl) return;
  const loadError = $('#ssh-hosts-load-error');
  loadError.textContent = state?.computersLoadError || '';
  loadError.classList.toggle('hidden', !loadError.textContent);
  const comps = Array.isArray(state?.computers) && state.computers.length
    ? state.computers
    : [{ id: 'local', name: 'This computer', status: 'online', host: 'localhost', clis: [] }];
  listEl.innerHTML = comps.map((c, idx) => {
    const isLocal = c.id === 'local';
    const isOnline = isLocal || c.probe?.reachable === true;
    const isOffline = !isLocal && c.probe?.reachable === false;
    const cliText = Array.isArray(c.clis) && c.clis.length ? ` · CLIs: ${c.clis.join(', ')}` : '';
    const hostMeta = isLocal ? 'local machine' : (c.sshTarget || `${c.user ? `${c.user}@` : ''}${c.host || c.id}`);
    const allowWorkers = c.allowWorkers !== false;
    return `
      <div class="telogins-row" data-comp-id="${esc(c.id)}">
        <span class="telogins-rank">#${idx + 1}</span>
        <div class="telogins-info">
          <div class="telogins-name-row">
            <span class="telogins-cli-name">${esc(c.name || c.id)}</span>
            <span class="cli-status-pill ${isOnline ? 'cli-detected' : isOffline ? 'cli-missing' : ''}">${isOnline ? '● Online' : isOffline ? '○ Offline' : 'Not checked'}</span>
          </div>
          <div class="telogins-sub mono-code">${esc(hostMeta)}${esc(cliText)}</div>
        </div>
        <div class="telogins-controls">
          <button type="button" class="role-toggle-btn ${allowWorkers ? 'is-work' : 'is-viewer'}" data-toggle-comp-workers="${esc(c.id)}" aria-pressed="${allowWorkers}" title="${allowWorkers ? 'Work computer (workers allowed) — click to switch to Viewer only' : 'Viewer only (no workers) — click to enable Work computer'}">${allowWorkers ? 'Work computer' : 'Viewer only'}</button>
          ${isLocal ? '<span class="cp-kind-tag">Primary</span>' : `<button type="button" class="cp-remove-btn" data-remove-comp="${esc(c.id)}" title="Remove computer" aria-label="Remove ${esc(c.name || c.id)}">✕</button>`}
        </div>
      </div>
    `;
  }).join('');
  listEl.querySelectorAll('[data-toggle-comp-workers]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.toggleCompWorkers;
      const comp = comps.find((c) => c.id === cid);
      const nextAllow = !(comp?.allowWorkers !== false);
      btn.disabled = true;
      try {
        const res = await api('/api/computers', 'POST', { action: 'set-allow-workers', id: cid, allowWorkers: nextAllow });
        if (res?.state) applyIncomingState(res.state);
        renderSettingsComputersList();
        void refreshPairedComputers();
        showToast(`${comp?.name || cid} → ${nextAllow ? 'Work computer (workers allowed)' : 'Viewer only (no workers)'}`);
      } catch (err) {
        btn.disabled = false;
        showToast(`Could not update computer role: ${err.message}`);
      }
    });
  });
  listEl.querySelectorAll('[data-remove-comp]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.removeComp;
      try {
        await api('/api/computers', 'POST', { action: 'remove', id: cid });
        renderSettingsComputersList();
        showToast(`Removed computer ${cid}`);
      } catch (err) {
        showToast(`Could not remove computer: ${err.message}`);
      }
    });
  });
}

// "Connect this computer": the same device-code claim `teharness connect` makes, started by the hub.
let connectThisTimer = null;
function renderConnectThisComputer(pairing) {
  const panel = $('#connect-this-code');
  if (!panel) return;
  if (!pairing) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  $('#connect-this-code-value').textContent = String(pairing.code || '').replace(/^(.{4})(.{4})$/, '$1-$2');
  const link = $('#connect-this-code-link');
  link.href = /^https?:\/\//.test(pairing.approveUrl || '') ? pairing.approveUrl : 'https://toolsenabled.ai/connect/';
  const minutes = Math.max(0, Math.round((Number(pairing.expiresAtMs) - Date.now()) / 60000));
  const labels = {
    waiting: `Waiting for approval… (expires in ${minutes} min)`,
    connected: 'Connected. Turn on TEHarness Connect in Accounts to reach your other computers.',
    declined: 'The request was declined.',
    expired: 'The code expired. Press Connect this computer again.',
    failed: 'Could not finish connecting. Press Connect this computer again.',
  };
  $('#connect-this-code-state').textContent = labels[pairing.state] || pairing.state || '';
  $('#connect-this-computer').disabled = pairing.state === 'waiting';
  clearTimeout(connectThisTimer);
  if (pairing.state === 'waiting') {
    connectThisTimer = setTimeout(async () => {
      try { renderConnectThisComputer((await api('/api/connect/this-computer')).pairing); }
      catch { $('#connect-this-code-state').textContent = 'Could not check the request. Retrying…'; renderConnectThisComputer(pairing); }
    }, 2000);
  } else if (pairing.state === 'connected') {
    void refreshPairedComputers();
  }
}

async function connectThisComputer() {
  const button = $('#connect-this-computer');
  button.disabled = true;
  try {
    const result = await api('/api/connect/this-computer', 'POST', {});
    renderConnectThisComputer(result.pairing);
  } catch (err) {
    button.disabled = false;
    $('#paired-feedback').textContent = err.code === 'already_connected'
      ? 'This computer is already connected.' : `Could not start connecting: ${err.message}`;
  }
}

let passkeySharingRequest = null;
let passkeySharingReqSeq = 0;

function renderPasskeySharingCardData(pkRaw) {
  const list = $('#passkey-targets-list');
  const toggleBtn = $('#passkey-master-toggle');
  const scopeSelect = $('#passkey-scope-select');
  const srcSelect = $('#passkey-source-select');
  const feedback = $('#passkey-sharing-feedback');
  if (!list || !toggleBtn || !srcSelect) return;
  const pk = pkRaw || state?.passkeySharing || { enabled: false, scopeMode: 'computers', sourceComputerId: 'auto', targetComputerIds: ['local'], targetWorkspaceIds: [], devices: [], workspaces: [] };
  const scopeMode = pk.scopeMode === 'workspaces' ? 'workspaces' : 'computers';
  toggleBtn.className = `role-toggle-btn ${pk.enabled ? 'is-work' : 'is-viewer'}`;
  toggleBtn.setAttribute('aria-pressed', String(Boolean(pk.enabled)));
  toggleBtn.textContent = pk.enabled ? 'Passkey On' : 'Passkey Off';
  toggleBtn.disabled = false;
  if (scopeSelect) scopeSelect.value = scopeMode;

  const devs = Array.isArray(pk.devices) ? pk.devices : [];
  const wsList = Array.isArray(pk.workspaces) ? pk.workspaces : [];
  const passkeyRows = Array.isArray(pk.rows) ? pk.rows : [];
  const srcOptions = [{ id: 'auto', label: 'Auto (connected view computer)' }];
  for (const d of devs) {
    if (d.canBeSource || d.id === pk.sourceComputerId) {
      srcOptions.push({ id: d.id, label: `${d.name} (${d.transport || 'remote'})` });
    }
  }
  srcSelect.innerHTML = srcOptions.map((o) =>
    `<option value="${esc(o.id)}"${o.id === (pk.sourceComputerId || 'auto') ? ' selected' : ''}>${esc(o.label)}</option>`
  ).join('');

  if (feedback) {
    const targetSummary = scopeMode === 'workspaces'
      ? `${wsList.filter((w) => w.effectiveAllowed).length} workspace(s) enabled`
      : `${(pk.targetComputerIds || []).length} target computer(s) enabled`;
    if (pk.touchRequired) {
      feedback.textContent = pk.touchLine || 'Touch your security key on the view computer to continue.';
    } else if (!pk.enabled) {
      feedback.textContent = `Passkey sharing is off. Turn it on and choose which ${scopeMode === 'workspaces' ? 'workspaces' : 'computers'} receive your key.`;
    } else if (pk.resolvedSource) {
      feedback.textContent = `Source: ${pk.resolvedSource.name} (${pk.resolvedSource.keyPresent ? 'security key ready' : 'waiting for key'}) · ${targetSummary}.`;
    } else {
      feedback.textContent = 'Passkey sharing is on. Connect your view computer with --share-passkey or pick an SSH view computer.';
    }
  }

  if (scopeMode === 'workspaces') {
    const workspaceRows = passkeyRows.length ? passkeyRows.map((row) => ({
      ...row,
      id: row.workspaceId,
      targetEnabled: Boolean(row.workspaceTargetEnabled),
      effectiveAllowed: Boolean(row.workspaceEffectiveAllowed),
      attachedComputerNames: [],
      displayLabel: row.label || row.name,
    })) : wsList;
    const rows = workspaceRows.map((ws) => {
      const row = document.createElement('div');
      row.className = 'telogins-row';
      row.dataset.passkeyWorkspaceId = ws.workspaceId || ws.id;
      const info = document.createElement('div');
      info.className = 'telogins-info';
      const title = document.createElement('strong');
      title.textContent = ws.displayLabel || ws.name;
      const desc = document.createElement('div');
      desc.className = 'teci-key-desc';
      const compNames = Array.isArray(ws.attachedComputerNames) && ws.attachedComputerNames.length
        ? `Computers: ${ws.attachedComputerNames.join(', ')}`
        : 'Local workspace';
      const stateTxt = ws.policy === 'off'
        ? 'Blocked by workspace policy (change in Workspace settings)'
        : (ws.effectiveAllowed
          ? 'Receiving passkey (isolated from disabled workspaces)'
          : (ws.targetEnabled ? 'Selected (hub passkey sharing off)' : 'Isolated from hardware passkey'));
      desc.textContent = `${compNames} · ${stateTxt}`;
      info.append(title, desc);
      const controls = document.createElement('div');
      controls.className = 'telogins-controls';
      const btn = document.createElement('button');
      btn.type = 'button';
      if (ws.policy === 'off') {
        btn.className = 'role-toggle-btn is-viewer';
        btn.disabled = true;
        btn.textContent = 'Blocked (Workspace)';
      } else {
        btn.className = `role-toggle-btn ${ws.targetEnabled ? 'is-work' : 'is-viewer'}`;
        btn.dataset.togglePasskeyWorkspace = ws.workspaceId || ws.id;
        btn.setAttribute('aria-pressed', String(Boolean(ws.targetEnabled)));
        btn.textContent = ws.targetEnabled ? 'Passkey On' : 'Passkey Off';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const upd = await api('/api/passkey-sharing', 'POST', {
              action: 'toggle-workspace',
              workspaceId: ws.workspaceId || ws.id,
              enabled: !ws.targetEnabled,
            });
            passkeySharingReqSeq += 1;
            if (upd?.state) applyIncomingState(upd.state);
            if (upd?.passkeySharing) renderPasskeySharingCardData(upd.passkeySharing);
            else void refreshPasskeySharingCard({ force: true });
            showToast(`Workspace "${ws.name}" passkey → ${!ws.targetEnabled ? 'ON' : 'OFF'}`);
          } catch (err) {
            btn.disabled = false;
            showToast(`Could not update workspace passkey: ${err.message}`);
          }
        });
      }
      controls.append(btn);
      row.append(info, controls);
      return row;
    });
    list.replaceChildren(...rows);
    return;
  }

  const deviceRows = passkeyRows.length ? passkeyRows.map((row) => ({
    ...row,
    displayLabel: row.label || row.name,
  })) : devs;
  const rows = deviceRows.map((dev) => {
    const row = document.createElement('div');
    row.className = 'telogins-row';
    row.dataset.passkeyDeviceId = dev.rowId || dev.id;
    const info = document.createElement('div');
    info.className = 'telogins-info';
    const title = document.createElement('strong');
    title.textContent = dev.displayLabel || dev.name;
    const desc = document.createElement('div');
    desc.className = 'teci-key-desc';
    const stateTxt = dev.isSource
      ? 'Active passkey source (view computer)'
      : (dev.targetEnabled
        ? (dev.relayConnected ? 'Receiving passkey (relay live)' : `Target enabled${dev.enabledViaWorkspace ? ' via workspace' : ''} (${dev.relayMode || 'waiting'})`)
        : 'Passkey disabled on this computer');
    desc.textContent = [dev.transport || 'local', stateTxt].filter(Boolean).join(' · ');
    info.append(title, desc);
    const controls = document.createElement('div');
    controls.className = 'telogins-controls';
    const btn = document.createElement('button');
    btn.type = 'button';
    if (dev.isSource) {
      btn.className = 'role-toggle-btn is-work';
      btn.disabled = true;
      btn.textContent = 'View source';
    } else {
      btn.className = `role-toggle-btn ${dev.targetEnabled ? 'is-work' : 'is-viewer'}`;
      btn.dataset.togglePasskeyTarget = dev.computerId || dev.id;
      btn.setAttribute('aria-pressed', String(Boolean(dev.targetEnabled)));
      btn.textContent = dev.targetEnabled ? 'Passkey On' : 'Passkey Off';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const upd = await api('/api/passkey-sharing', 'POST', {
            action: 'toggle-target',
            computerId: dev.computerId || dev.id,
            enabled: !dev.targetEnabled,
          });
          passkeySharingReqSeq += 1;
          if (upd?.state) applyIncomingState(upd.state);
          if (upd?.passkeySharing) renderPasskeySharingCardData(upd.passkeySharing);
          else void refreshPasskeySharingCard({ force: true });
          showToast(`${dev.name} passkey → ${!dev.targetEnabled ? 'ON' : 'OFF'}`);
        } catch (err) {
          btn.disabled = false;
          showToast(`Could not update passkey target: ${err.message}`);
        }
      });
    }
    controls.append(btn);
    row.append(info, controls);
    return row;
  });
  list.replaceChildren(...rows);
}

function refreshPasskeySharingCard({ force = false } = {}) {
  const list = $('#passkey-targets-list');
  const toggleBtn = $('#passkey-master-toggle');
  const srcSelect = $('#passkey-source-select');
  const feedback = $('#passkey-sharing-feedback');
  if (!list || !toggleBtn || !srcSelect) return Promise.resolve();
  if (passkeySharingRequest && !force) return passkeySharingRequest;
  const seq = ++passkeySharingReqSeq;
  const req = api('/api/passkey-sharing').then((res) => {
    if (seq !== passkeySharingReqSeq) return;
    renderPasskeySharingCardData(res?.passkeySharing || null);
  }).catch((err) => {
    if (seq === passkeySharingReqSeq && feedback) feedback.textContent = `Could not check passkey sharing: ${err.message}`;
  }).finally(() => {
    if (passkeySharingRequest === req) passkeySharingRequest = null;
  });
  passkeySharingRequest = req;
  return req;
}

let pairedRequest;
function refreshPairedComputers() {
  const list = $('#settings-paired-list');
  if (!list || pairedRequest) return pairedRequest;
  const feedback = $('#paired-feedback');
  const refresh = $('#refresh-paired');
  refresh.disabled = true;
  feedback.textContent = 'Checking connections…';
  pairedRequest = api('/api/connected-computers').then(result => {
    if (!Array.isArray(result.devices)) throw new Error('Invalid device list');
    replaceConnectedDevices(result.devices);
    connectedDevicesError = null;
    connectedDevicesFetchedAt = Date.now();
    if (activeView === 'doctor') renderDoctorView(true);
    const rows = result.devices.map(device => {
      const row = document.createElement('div');
      row.className = 'telogins-row';
      row.dataset.pairedId = device.id;
      const info = document.createElement('div');
      info.className = 'telogins-info';
      const name = document.createElement('strong');
      name.textContent = device.name;
      const detail = document.createElement('div');
      detail.className = 'teci-key-desc';
      const fleetComps = Array.isArray(state?.fleet?.computers) ? state.fleet.computers : [];
      const fleetMatch = fleetComps.find((fc) =>
        (device.id === 'local' && (fc.transport === 'local' || fc.computerId === state?.fleet?.localComputerId))
        || fc.connectedPairId === device.id
      );
      const policyAllow = fleetMatch?.policyAllowWorkers !== undefined
        ? fleetMatch.policyAllowWorkers !== false
        : (device.allowWorkers !== undefined ? device.allowWorkers !== false : device.workAllowed !== false);
      const effectiveAllow = device.workAllowed === true;
      const access = !policyAllow ? 'Viewer only' :
        effectiveAllow ? 'Work allowed' :
          device.status === 'connected' ? 'Workers allowed (device work off)' : 'Workers allowed';
      detail.textContent = [device.status || 'Status unknown', device.transport, access].filter(Boolean).join(' · ');
      info.append(name, detail);
      const controls = document.createElement('div');
      controls.className = 'telogins-controls';
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `role-toggle-btn ${!policyAllow ? 'is-viewer' : (effectiveAllow ? 'is-work' : 'is-warn')}`;
      toggleBtn.dataset.togglePairedWorkers = device.id;
      toggleBtn.setAttribute('aria-pressed', String(policyAllow));
      toggleBtn.title = policyAllow
        ? 'Workers allowed on this computer — click to switch to Viewer only (no workers)'
        : 'Viewer only (no workers) — click to switch to Work computer (workers allowed)';
      toggleBtn.textContent = !policyAllow ? 'Viewer only' : (effectiveAllow ? 'Work computer' : 'Work allowed (device off)');
      toggleBtn.addEventListener('click', async () => {
        const nextAllow = !policyAllow;
        toggleBtn.disabled = true;
        toggleBtn.textContent = 'Saving…';
        try {
          const res = await api('/api/computers', 'POST', {
            action: 'set-allow-workers',
            id: device.id,
            ...(device.id.startsWith('pair-') ? { pairId: device.id } : {}),
            allowWorkers: nextAllow,
          });
          if (res?.state) applyIncomingState(res.state);
          renderSettingsComputersList();
          const role = res?.policyAllowWorkers === false ? 'Viewer only (no workers)'
            : (res?.effectiveAllowWorkers === false ? 'Work computer (device work off)' : 'Work computer (workers allowed)');
          showToast(`${device.name} → ${role}`);
          pairedRequest = null;
          void refreshPairedComputers();
        } catch (err) {
          toggleBtn.disabled = false;
          toggleBtn.textContent = !policyAllow ? 'Viewer only' : (effectiveAllow ? 'Work computer' : 'Work allowed (device off)');
          showToast(`Could not update ${device.name}: ${err.message}`);
        }
      });
      controls.append(toggleBtn);
      row.append(info, controls);
      return row;
    });
    list.replaceChildren(...rows);
    const pairingLabels = {
      unpaired: 'This computer is ready to enroll.',
      connected: 'This computer is paired.',
      paused: 'Sharing is paused.',
      offline: 'The connector is offline.',
      revoked: 'The device grant has been revoked.',
      'other-origin': 'This computer uses another Connect service.',
      unavailable: 'Could not check local pairing.'
    };
    const connectButton = $('#connect-this-computer');
    if (connectButton) connectButton.hidden = ['connected', 'paused', 'offline'].includes(result.localPairing?.status);
    const accountHelp = [pairingLabels[result.localPairing?.status], 'Sign in to Connect to see all computers on your account.'];
    feedback.textContent = result.warning || (result.configured ? '' : accountHelp.filter(Boolean).join(' '));
  }).catch(() => {
    list.replaceChildren();
    feedback.textContent = 'Could not refresh connected computers. Try Refresh again.';
  }).finally(() => {
    refresh.disabled = false;
    pairedRequest = null;
  });
  return pairedRequest;
}

// Turn time limit: 0 / "unlimited" = no limit; otherwise seconds. The server parses "90m", "2h", "1d" too.
function formatTurnLimitValue(sec) {
  const n = Math.round(Number(sec));
  if (!Number.isFinite(n) || n <= 0) return 'unlimited';
  const units = [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]];
  let rest = n;
  let out = '';
  for (const [u, size] of units) {
    const q = Math.floor(rest / size);
    if (q) { out += `${q}${u}`; rest -= q * size; }
  }
  return out;
}
function turnLimitPresetFor(text) {
  const raw = String(text ?? '').trim().toLowerCase();
  if (['unlimited', 'none', 'off', 'never', '0', '∞'].includes(raw)) return 'unlimited';
  const presets = { '5m': '300', '15m': '900', '30m': '1800', '1h': '3600', '2h': '7200', '6h': '21600', '12h': '43200', '1d': '86400', '24h': '86400' };
  if (presets[raw]) return presets[raw];
  return ['300', '900', '1800', '3600', '7200', '21600', '43200', '86400'].includes(raw) ? raw : 'custom';
}
function continuationsPresetFor(text) {
  const raw = String(text ?? '').trim().toLowerCase();
  if (['unlimited', 'none', 'off', '∞'].includes(raw)) return 'unlimited';
  return ['0', '1', '2', '3', '5', '10'].includes(raw) ? raw : 'custom';
}

function showSshHostSettings(show) {
  $('#settings-main-panel').classList.toggle('hidden', show);
  $('#settings-ssh-hosts').classList.toggle('hidden', !show);
  $('#settings-modal-title').textContent = show ? 'SSH worker hosts' : 'Settings & Connected Computers';
}

let syncOpenSettingsModalFields = null;
async function openSettingsModal() {
  closeAllModals();
  showSshHostSettings(false);
  const edited = new Set();
  settingsEdits = edited;
  settingsExecModeDraft = state?.execMode === 'live-cli' ? 'live-cli' : 'preview';
  syncSettingsExecButtons();
  const applySettingsFields = (s = {}) => {
    if (s.execMode && !edited.has('execMode')) {
      settingsExecModeDraft = s.execMode === 'live-cli' ? 'live-cli' : 'preview';
      syncSettingsExecButtons();
    }
    const timeoutInp = $('#set-turn-timeout');
    if (timeoutInp && !edited.has(timeoutInp.id) && !edited.has('set-turn-timeout-preset')) {
      timeoutInp.value = formatTurnLimitValue(s.turnTimeoutSec ?? state?.turnTimeoutSec ?? 1800);
      const preset = $('#set-turn-timeout-preset');
      if (preset) preset.value = turnLimitPresetFor(Number(s.turnTimeoutSec ?? state?.turnTimeoutSec ?? 1800) || 'unlimited');
    }
    const contInp = $('#set-turn-continuations');
    if (contInp && !edited.has(contInp.id) && !edited.has('set-turn-continuations-preset')) {
      const cont = s.maxTurnTimeoutContinuations ?? state?.doctor?.policy?.maxTurnTimeoutContinuations ?? 2;
      contInp.value = String(cont);
      const preset = $('#set-turn-continuations-preset');
      if (preset) preset.value = continuationsPresetFor(cont);
    }
    const permSel = $('#set-act-permission');
    if (permSel && !edited.has(permSel.id)) permSel.value = s.actPermission || state?.actPermission || 'accept-edits';
    const polSel = $('#set-offload-policy');
    if (polSel && !edited.has(polSel.id)) {
      const polVal = s.offloadPolicy?.mode || s.offloadMode || (typeof s.offloadPolicy === 'string' ? s.offloadPolicy : null) || state?.offloadPolicy?.mode || 'auto';
      if ([...polSel.options].some((o) => o.value === polVal)) polSel.value = polVal;
    }
    const teciNodesInp = $('#set-teci-nodes');
    if (teciNodesInp && !edited.has(teciNodesInp.id)) {
      const savedN = Number(s.teciNodesSaved ?? state?.teciNodesSaved ?? 8);
      teciNodesInp.value = String(Number.isSafeInteger(savedN) && savedN >= 1 && savedN <= 256 ? savedN : 8);
    }
    const fl = s.fleetLimits || state?.fleetLimits || DEFAULT_PARALLELISM_CAPS;
    const setFleetField = (id, val, fallback) => {
      const el = $(id);
      if (el && !edited.has(el.id)) el.value = val === null || val === undefined ? fallback : String(val);
    };
    setFleetField('#set-fleet-normal', fl.normal, 'f(x)');
    setFleetField('#set-fleet-extra', fl.extra, 'f(x)');
    setFleetField('#set-fleet-max', fl.max, 'f(x)');
    const computeSel = $('#set-auto-compute');
    if (computeSel && !edited.has(computeSel.id)) {
      computeSel.value = (s.automaticComputeManagement ?? state?.automaticComputeManagement) === false ? 'off' : 'on';
    }
    const mvmSel = $('#set-microvm-mode');
    if (mvmSel && !edited.has(mvmSel.id)) {
      const on = typeof s.microVmMode === 'boolean' ? s.microVmMode : Boolean(state?.microVmMode);
      mvmSel.value = on ? 'on' : 'off';
    }
  };
  syncOpenSettingsModalFields = applySettingsFields;
  applySettingsFields(state || {});
  renderSettingsComputersList();
  showDialog('settings-backdrop');
  void refreshPairedComputers();
  void refreshPasskeySharingCard({ force: true });
  api('/api/workspaces/isolation-host', 'GET').then((info) => {
    const hint = $('#set-microvm-hint');
    if (!hint || !info?.host || shownDialog?.id !== 'settings-backdrop') return;
    const h = info.host;
    const parts = [];
    if (h.readyForMicroVmLuks2) {
      parts.push(`KVM + LUKS2 ready (${h.hypervisor || 'kvm'})`);
    } else if (h.hasMicroVmPrerequisites && !h.guestImageReady) {
      parts.push('KVM present — build guest image with "teharness microvm build-image"');
    } else {
      parts.push('no /dev/kvm on this host (Fenced Folders recommended; files are not encrypted on disk without MicroVM)');
    }
    if (h.readyForBwrapPortalFence) parts.push('bwrap OS fence ready');
    const running = Array.isArray(info.runningVms) ? info.runningVms.length : 0;
    if (running > 0) parts.push(`${running} MicroVM${running === 1 ? '' : 's'} running`);
    hint.textContent = `This host: ${parts.join(' · ')}.`;
  }).catch(() => {});
  try {
    const res = await api('/api/settings', 'GET');
    if (settingsEdits === edited && shownDialog?.id === 'settings-backdrop') applySettingsFields(res?.settings || res || {});
  } catch {}
}

function openFeedbackModal(prefillMessage = '') {
  closeAllModals();
  const msgInp = $('#feedback-message');
  const emailInp = $('#feedback-email');
  if (msgInp) msgInp.value = prefillMessage || '';
  if (emailInp) emailInp.value = '';
  showDialog('feedback-backdrop');
  msgInp?.focus();
}

function populateSpawnEffortOptions(efforts, defaultEffort = null) {
  const wrap = $('#spawn-effort-wrap');
  const sel = $('#spawn-effort');
  if (!sel) return;
  const list = Array.isArray(efforts) ? efforts : ['low', 'medium', 'high', 'xhigh'];
  if (!list.length) {
    if (wrap) wrap.classList.add('hidden');
    sel.innerHTML = '';
    sel.value = '';
    return;
  }
  if (wrap) wrap.classList.remove('hidden');
  const labelMap = Object.fromEntries(EFFORT_LEVELS);
  const prev = sel.value || defaultEffort || 'high';
  sel.innerHTML = list.map((k) => `<option value="${esc(k)}">${esc(labelMap[k] || k)}</option>`).join('');
  sel.value = list.includes(prev) ? prev : (defaultEffort && list.includes(defaultEffort) ? defaultEffort : (list.includes('high') ? 'high' : list[0]));
}

function populateSpawnAccountOptions(providerId, computerId = 'local') {
  const wrap = $('#spawn-account-wrap');
  const sel = $('#spawn-account');
  if (!sel) return;
  const scope = JSON.stringify([computerId, providerId]);
  const previous = sel.dataset.accountScope === scope ? sel.value : '';
  sel.dataset.accountScope = scope;
  const computer = launchComputers({workspaceId: $('#spawn-form')?.dataset.workspaceId}).find(c => c.id === computerId);
  const accounts = spawnAccountChoices(state?.telogins?.accounts, computer, providerId, $('#spawn-model')?.value);
  const auto = computerId === 'auto' ? 'Default sign-in on selected computer' : computerId !== 'local' && !accounts.length
    ? `Default sign-in on ${computer?.name || computerId}` : 'Automatic (failover)';
  sel.replaceChildren(new Option(auto, ''), ...accounts.map(a => new Option(a.label || a.name || a.id, a.id)));
  if (previous && !accounts.some(a => a.id === previous)) {
    sel.add(new Option('Selected subscription unavailable', previous));
  }
  sel.value = previous;
  wrap?.classList.toggle('hidden', ['custom', 'teci', 'te'].includes(providerId));
}

function populateSpawnModelOptions(providerId, customProviderId = null) {
  const sel = $('#spawn-model');
  if (!sel) return;
  const models = getProviderModels(providerId, customProviderId);
  sel.innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
  if (models.length) {
    sel.value = models[0].id;
    populateSpawnEffortOptions(models[0].efforts, models[0].defaultEffort);
  } else {
    populateSpawnEffortOptions([]);
  }
  populateSpawnAccountOptions(providerId, $('#spawn-computer')?.value || 'local');
}

function renderSpawnVendorGrid() {
  const grid = $('#spawn-provider-grid');
  if (!grid) return;
  const compId = $('#spawn-computer')?.value || 'local';
  const wsId = $('#spawn-ws-select')?.value || $('#spawn-form')?.dataset.workspaceId || undefined;
  const hosts = launchComputers({ workspaceId: wsId });
  const comp = hosts.find((c) => c.id === compId)
    || (state?.computers || []).find((c) => c.id === compId);
  const isRemote = Boolean(compId && compId !== 'local');
  const isConnect = Boolean(comp?.isConnectComputer || String(compId || '').startsWith('pair-'));
  const orderedIds = getOrderedProviderIds();
  const orderRank = (pid) => {
    const i = orderedIds.indexOf(pid);
    return i >= 0 ? i : 999;
  };
  const { allBuiltin, builtin } = computerProviders(comp, isRemote, isConnect);
  if (compId === 'auto') {
    const offered = hosts.flatMap(c => computerProviders(c, c.id !== 'local', c.isConnectComputer || c.id.startsWith('pair-')).builtin);
    builtin.splice(0, builtin.length, ...new Map(offered.map(p => [p.id, p])).values());
  }
  allBuiltin.sort((a, b) => orderRank(a.id) - orderRank(b.id));
  builtin.sort((a, b) => orderRank(a.id) - orderRank(b.id));
  const effectiveBuiltin = builtin.length ? builtin : allBuiltin;
  const customEnabled = (isRemote && !(compId === 'auto' && hosts.some(c => c.id === 'local'))) ? [] : getCustomProviders().filter((cp) => cp.enabled !== false);

  const teChoices = getTeChoices(isRemote);
  const teItems = teChoices.length ? [{ key: 'builtin::te', provider: 'te', customId: null, short: 'TE', label: state?.te?.label || 'TE', provCls: 'teci' }] : [];
  const items = [
    ...effectiveBuiltin.filter((p) => p.id !== 'teci').map((p) => ({ key: `builtin::${p.id}`, provider: p.id, customId: null, short: p.short, label: p.name.split(' ')[0], provCls: p.id })),
    ...teItems,
    ...customEnabled.map((cp) => ({ key: `custom::${cp.id}`, provider: 'custom', customId: cp.id, short: cp.kind === 'custom-cli' ? 'CLI' : 'API', label: cp.label, provCls: 'custom' })),
  ];

  const curKey = selectedSpawnProvider === 'custom' && selectedSpawnCustomId
    ? `custom::${selectedSpawnCustomId}`
    : `builtin::${selectedSpawnProvider}`;
  if (!items.some((it) => it.key === curKey) && items.length) {
    selectedSpawnProvider = items[0].provider;
    selectedSpawnCustomId = items[0].customId;
  }
  const activeKey = selectedSpawnProvider === 'custom' && selectedSpawnCustomId
    ? `custom::${selectedSpawnCustomId}`
    : `builtin::${selectedSpawnProvider}`;

  grid.innerHTML = items.map((it) => `
    <button type="button" class="prov-choice ${it.key === activeKey ? 'selected' : ''}" data-prov="${esc(it.provider)}" data-custom-id="${esc(it.customId || '')}">
      <div class="prov-pill prov-${esc(it.provCls)}" style="margin-bottom:4px">${esc(it.short)}</div>
      <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">${esc(it.label)}</div>
    </button>
  `).join('');

  grid.querySelectorAll('.prov-choice').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedSpawnProvider = btn.dataset.prov;
      selectedSpawnCustomId = btn.dataset.customId || null;
      grid.querySelectorAll('.prov-choice').forEach((b) => {
        const match = b.dataset.prov === selectedSpawnProvider && (b.dataset.customId || '') === (selectedSpawnCustomId || '');
        b.classList.toggle('selected', match);
      });
      populateSpawnModelOptions(selectedSpawnProvider, selectedSpawnCustomId);
    });
  });
  populateSpawnModelOptions(selectedSpawnProvider, selectedSpawnCustomId);
}

function openSpawnModal(defaultPinSide = false, defaultWorkspace = null, defaultComputerId = null, workspaceId = activeLead()?.workspaceId || state?.defaultWorkspaceId) {
  delete $('#spawn-account')?.dataset.accountScope;
  closeAllModals();
  const topVendor = getOrderedProviderIds()[0];
  if (topVendor) {
    selectedSpawnProvider = topVendor;
    selectedSpawnCustomId = null;
  }
  const compSel = $('#spawn-computer');
  const wsSel = $('#spawn-ws-select');
  // Workspaces a new lead can join here; a workspace TECI manages opens in TECI instead.
  const wsChoices = (state?.workspaces || []).filter(w => w?.id && w.managedBy !== 'tesi');
  if (wsChoices.length && !wsChoices.some(w => w.id === workspaceId)) workspaceId = wsChoices[0].id;
  wsSel.innerHTML = wsChoices.map(w => `<option value="${esc(w.id)}">${esc(w.name || w.id)}</option>`).join('');
  wsSel.value = workspaceId || '';
  $('#spawn-ws-wrap').classList.toggle('hidden', !wsChoices.length);
  const scope = {workspaceId, workspace: defaultWorkspace, computerId: defaultComputerId};
  $('#spawn-form').dataset.workspaceId = workspaceId || '';
  const wsInp = $('#spawn-workspace');
  wsInp.value = defaultWorkspace ?? activeLead()?.workspace ?? '';
  const note = $('#spawn-ws-note');
  const devices = new Map();
  const currentHosts = () => launchComputers(scope, [...devices.values()]);
  // Workspace computers that cannot currently host a new lead (Viewer only, Offline, Paused), under the Computer field.
  const drawNote = () => {
    const fleet = state?.fleet?.computers || [];
    const hosts = currentHosts();
    const others = workspaceOtherComputers(workspaceForLead(state?.workspaces || [], scope), hosts, id => {
      const peer = fleet.find(c => c?.connectedPairId === id || c?.computerId === id);
      const computer = (state?.computers || []).find(c => c.id === id);
      const cached = (connectedDevicesCache || []).find(d => d?.id === id);
      return {...computer, ...peer, ...cached, name: computer?.name || peer?.label || cached?.name, ...devices.get(id)};
    });
    const empty = !hosts.length;
    note.textContent = [empty ? 'No computer in this workspace can run a new lead.' : '',
      others.map(c => c.label).join(' · ')].filter(Boolean).join(' ');
    note.classList.toggle('hidden', !note.textContent);
  };
  let userPickedComputer = Boolean(defaultComputerId);
  const drawHosts = (newWorkspace = false) => {
    const previous = compSel.value;
    const comps = managedComputerChoices(state, currentHosts());
    const rawPreferred = userPickedComputer
      ? (compSel.value || defaultComputerId || workspaceForLead(state.workspaces || [], scope)?.computerId)
      : (workspaceForLead(state.workspaces || [], scope)?.computerId || comps[0]?.id);
    const preferred = userPickedComputer
      ? rawPreferred
      : defaultLeadComputerId(state, scope.workspaceId, comps, rawPreferred);
    compSel.innerHTML = comps.length ? comps.map(c => `<option value="${esc(c.id)}">${esc(c.name || c.id)}</option>`).join('') : '<option value="">No direct lead host</option>';
    compSel.value = comps.find(c => c.id === preferred)?.id || comps[0]?.id || '';
    $('#spawn-form button[type="submit"]').disabled = !comps.length;
    updateFolderChoices(wsInp, scope, compSel.value, newWorkspace || previous !== compSel.value);
    drawNote();
    if (previous !== compSel.value) renderSpawnVendorGrid();
  };
  const loadDevices = () => {
    if (!scope.workspaceId) return;
    const asked = scope.workspaceId;
    api('/api/connected-computers?workspaceId=' + encodeURIComponent(asked), 'GET').then(data => {
      const list = Array.isArray(data?.devices) ? data.devices : [];
      for (const device of list) if (device?.id) devices.set(device.id, device);
      mergeConnectedDevices(list);
      if (scope.workspaceId === asked) drawHosts(false);
    }).catch(() => {});
  };
  compSel.onchange = () => {
    userPickedComputer = true;
    updateFolderChoices(wsInp, scope, compSel.value, true);
    renderSpawnVendorGrid();
  };
  wsSel.onchange = () => {
    userPickedComputer = false;
    scope.workspaceId = wsSel.value || undefined;
    scope.workspace = null;
    $('#spawn-form').dataset.workspaceId = wsSel.value;
    drawHosts(true);
    loadDevices();
  };
  compSel.innerHTML = '';
  drawHosts();
  loadDevices();
  renderSpawnVendorGrid();
  const usedNames = new Set((state?.leads || []).map(lead => lead.name.toLowerCase()));
  let n = (state?.leads?.length || 0) + 1;
  while (usedNames.has('agent' + n)) n++;
  const nameInput = $('#spawn-name');
  nameInput.defaultValue = 'Agent' + n;
  nameInput.value = nameInput.defaultValue;
  const modeSel = $('#spawn-mode');
  if (modeSel) modeSel.value = 'ACT';
  $('#spawn-branch').value = '';
  $('#spawn-pin-side').checked = defaultPinSide;
  showDialog('modal-backdrop');
  nameInput.focus();
  nameInput.select();
  if (!teloginsData?.accounts?.length) {
    api('/api/telogins', 'GET').then((res) => {
      teloginsData = normalizeTeloginsPayload(res);
      populateSpawnAccountOptions(selectedSpawnProvider, $('#spawn-computer')?.value || 'local');
    }).catch(() => {});
  }
}

function setLeadEffort(lead, level) {
  if (!lead) return;
  const allowed = getLeadEfforts(lead);
  const mInfo = resolveLeadModel(lead);
  if (!allowed.length) {
    showToast(`${mInfo.label} does not support adjustable effort`);
    return;
  }
  const norm = String(level || '').toLowerCase();
  if (!allowed.includes(norm)) {
    showToast(`${mInfo.label} supports effort: ${allowed.join(', ')}`);
    return;
  }
  if (typeof setComposerSettings === 'function') setComposerSettings(lead, { effort: norm });
  else lead.effort = norm;
  const lbl = (EFFORT_LEVELS.find(([k]) => k === norm)?.[1]) || norm;
  showToast(`Effort → ${lbl}`);
}

let pendingTeciNodesWeb = null;

function isTeciApiActiveWeb(st = state) {
  if (typeof st?.teciApiActive === 'boolean') return st.teciApiActive;
  const polMode = st?.offloadPolicy?.mode || 'auto';
  const enabled = Boolean(st?.teciApiEnabled ?? st?.apiClient?.teciApiEnabled ?? st?.telogins?.teciApi?.enabled);
  return enabled && !['frontier-only', 'local-only', 'teci-local'].includes(polMode);
}

function activeReachWorkerWeb(lead) {
  return (lead?.workers || []).find((w) => w && (w.reachRouted === true || w.reach === true) && (w.status === 'running' || w.status === 'waiting-for-resources')) || null;
}

function savedTeciNodesWeb(st = state) {
  const raw = Number(st?.teciNodesSaved ?? st?.teciNodes ?? 8);
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 256 ? raw : 8;
}

function displayedTeciNodesWeb(st = state) {
  if (!isTeciApiActiveWeb(st)) return 0;
  if (pendingTeciNodesWeb) return pendingTeciNodesWeb.size;
  const eff = Number(st?.teciNodes ?? st?.teciNodesSaved ?? 8);
  return Number.isFinite(eff) && eff >= 0 ? Math.round(eff) : 8;
}

async function saveTeciNodesWeb(pending) {
  try {
    let sent;
    do {
      sent = pending.size;
      try {
        await api('/api/settings', 'POST', { teciNodes: sent });
      } catch (err) {
        if (pending.size === sent) throw err;
      }
    } while (pending.size !== sent);
    showToast(`TECI max → ${sent}n global (TECI nodes only)`);
  } catch (err) {
    showToast(`Could not save TECI max nodes: ${err.message}`);
  } finally {
    if (pendingTeciNodesWeb === pending) pendingTeciNodesWeb = null;
    renderTopbar();
    if (currentView === 'offload') renderOffloadView(true);
  }
}

function stepTeciNodesWeb(delta = 1, wrap = false) {
  if (!isTeciApiActiveWeb()) {
    showToast(`TECI max is 0n (TECI API OFF · saved ${savedTeciNodesWeb()}n — enable TECI API in Offload)`);
    return;
  }
  const current = displayedTeciNodesWeb() || savedTeciNodesWeb();
  const next = delta < 0 ? Math.max(1, Math.floor(current / 2))
    : (wrap && current >= 256 ? 1 : Math.min(256, current * 2));
  if (current === next) return;
  if (pendingTeciNodesWeb) {
    pendingTeciNodesWeb.size = next;
    renderTopbar();
    if (currentView === 'offload') renderOffloadView(true);
    return;
  }
  const update = { size: next };
  pendingTeciNodesWeb = update;
  renderTopbar();
  if (currentView === 'offload') renderOffloadView(true);
  void saveTeciNodesWeb(update);
}

function setTeciNodesSelectionWeb(rawValue) {
  const clean = String(rawValue || '').trim().toLowerCase();
  if (!clean) {
    showToast(isTeciApiActiveWeb()
      ? `TECI max: ${displayedTeciNodesWeb()}n global (TECI nodes only)`
      : `TECI max: 0n (TECI API OFF · saved ${savedTeciNodesWeb()}n)`);
    return;
  }
  if (clean === 'on' || clean === 'off') {
    const on = clean === 'on';
    api('/api/settings', 'POST', { offloadMode: on ? 'auto' : 'frontier-only', teciApiEnabled: on })
      .then(() => showToast(on ? `TECI API ON · ${savedTeciNodesWeb()}n global` : 'TECI API OFF · 0n'))
      .catch((err) => showToast(err.message));
    return;
  }
  const m = /^(\d+)n?$/.exec(clean);
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > 256) {
    showToast('Usage: /teci [1n..256n|on|off]');
    return;
  }
  if (isTeciApiActiveWeb()) {
    if (pendingTeciNodesWeb) {
      pendingTeciNodesWeb.size = n;
      renderTopbar();
      return;
    }
    const update = { size: n };
    pendingTeciNodesWeb = update;
    renderTopbar();
    void saveTeciNodesWeb(update);
  } else {
    api('/api/settings', 'POST', { teciNodes: n })
      .then(() => showToast(`Saved TECI max ${n}n (0n while TECI API is OFF)`))
      .catch((err) => showToast(err.message));
  }
}

function setFleetSelection(value) {
  const norm = String(value || '').trim().toLowerCase();
  const aliased = PARALLELISM_ALIASES[norm] || null;
  const defMatch = /^default(?:\s+(.+))?$/i.exec(norm);
  const lead = activeLead();
  if (defMatch) {
    const defArg = (defMatch[1] || '').trim().toLowerCase();
    if (!defArg) {
      if (!lead) {
        showToast('Usage: /fleet default [off|native|standard|efficient-fast|max-ship|twin|12f]');
        return;
      }
      (typeof patchLeadSettings === 'function'
        ? patchLeadSettings(lead.id, 'parallelism', { fleetModePinned: false }, { fleetModePinned: false })
        : api(`/api/leads/${lead.id}`, 'PATCH', { fleetModePinned: false }))
        .then(() => showToast(`${lead.name} · Fleet → Hub default`))
        .catch(err => showToast(err.message));
      return;
    }
    const defAliased = PARALLELISM_ALIASES[defArg] || null;
    const defNum = /^\d+f$/.test(defArg) ? Number(defArg.slice(0, -1)) : null;
    const defValidCount = Number.isSafeInteger(defNum) && defNum > 0;
    if (!defAliased && !defValidCount) {
      showToast('Usage: /fleet default [off|native|standard|efficient-fast|max-ship|twin|12f]');
      return;
    }
    const curDef = resolveParallelismId(state?.fleetMode || 'normal');
    const defMode = defValidCount ? (curDef === 'off' || curDef === 'native' ? 'normal' : curDef) : defAliased;
    const defLabel = (PARALLELISM_LEVELS.find(([id]) => id === defMode)?.[1]) || defMode;
    api('/api/settings', 'POST', { fleetMode: defMode, fleetCustomLimit: defValidCount ? defNum : null })
      .then(() => showToast(defValidCount
        ? `Default Fleet → ${defLabel} · ${defNum}f cap`
        : `Default Fleet → ${defLabel} (new leads)`))
      .catch(err => showToast(err.message));
    return;
  }
  const numbered = /^\d+f$/.test(norm) ? Number(norm.slice(0, -1)) : null;
  const validCount = Number.isSafeInteger(numbered) && numbered > 0;
  if (!aliased && !validCount) {
    showToast('Usage: /fleet [off|native|standard|efficient-fast|max-ship|twin|12f|default <mode>]');
    return;
  }
  const cur = getLeadFleetMode(lead);
  const mode = validCount ? (cur === 'off' || cur === 'native' ? 'normal' : cur) : aliased;
  const modeLabel = (PARALLELISM_LEVELS.find(([id]) => id === mode)?.[1]) || mode;
  if (!lead) {
    api('/api/settings', 'POST', { fleetMode: mode, fleetCustomLimit: validCount ? numbered : null })
      .then(() => showToast(validCount
        ? `Default Fleet → ${modeLabel} · ${numbered}f cap`
        : `Default Fleet → ${modeLabel}`))
      .catch(err => showToast(err.message));
    return;
  }
  (typeof patchLeadSettings === 'function'
    ? patchLeadSettings(lead.id, 'parallelism', { parallelism: mode, fleetCustomLimit: validCount ? numbered : null }, { parallelism: mode, fleetMode: mode, fleetCustomLimit: validCount ? numbered : null, fleetModePinned: true })
    : api(`/api/leads/${lead.id}`, 'PATCH', { parallelism: mode, fleetCustomLimit: validCount ? numbered : null }))
    .then(() => showToast(validCount
      ? `${lead.name} · Fleet → ${modeLabel} · ${numbered}f cap`
      : `${lead.name} · Fleet → ${modeLabel}${mode === 'max' ? ' · frenzy mode (high usage)' : ''}`))
    .catch(err => showToast(err.message));
}

function stepFleetSelection(delta = 1) {
  const current = getLeadFleetMode(activeLead());
  const index = PARALLELISM_IDS.indexOf(current);
  const next = (index + delta + PARALLELISM_IDS.length) % PARALLELISM_IDS.length;
  setFleetSelection(PARALLELISM_IDS[next]);
}

function tryHandleSpeedTierCommand(lead, text) {
  const match = text.match(/^\/(fast|ultrafast)(?:\s+(.+))?$/is);
  if (!match) return false;
  if (!lead) {
    showToast('No active lead selected');
    return true;
  }
  const tier = match[1].toLowerCase();
  const model = resolveLeadModel(lead);
  if ((tier === 'ultrafast' && lead.provider !== 'codex') || !model.speeds?.includes(tier)) {
    showToast(`${model.label} does not support ${SPEED_TIER_LABELS[tier]}`);
    return true;
  }
  const curTier = messageSettings(lead).speedTier;
  const option = (match[2] || '').toLowerCase();
  if (!option) {
    setLeadSpeedTier(lead, curTier === tier ? 'standard' : tier);
  } else if (option === 'on' || option === tier) {
    setLeadSpeedTier(lead, tier);
  } else if (option === 'off') {
    if (curTier === tier) setLeadSpeedTier(lead, 'standard');
  } else if (['standard', 'std', 'normal'].includes(option)) {
    setLeadSpeedTier(lead, 'standard');
  } else {
    showToast(`Use /${tier} [on|off]${tier === 'fast' ? ' · /ultrafast selects Ultrafast' : ''}`);
  }
  return true;
}

function setLeadSpeedTier(lead, tier) {
  if (!lead) return;
  const mInfo = resolveLeadModel(lead);
  const supported = Array.isArray(mInfo.speeds) ? mInfo.speeds : [];
  if (!supported.length) {
    showToast(`${mInfo.label} does not support a faster provider tier`);
    return;
  }
  const allowed = ['standard', ...supported];
  const norm = String(tier || '').toLowerCase();
  if (!allowed.includes(norm)) {
    showToast(`${mInfo.label} supports: ${allowed.join(', ')}`);
    return;
  }
  if (typeof setComposerSettings === 'function') setComposerSettings(lead, { speedTier: norm });
  else lead.speedTier = norm;
  const lbl = SPEED_TIER_LABELS[norm] || norm;
  showToast(`Provider tier → ${lbl}`);
}

async function copyLastAssistantReply() {
  const lead = activeLead();
  if (!lead) {
    showToast('No active lead selected');
    return false;
  }
  const { messages: msgs } = chatHistory(lead);
  const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.text || '').trim());
  if (!lastAsst) {
    showToast('No assistant reply to copy yet');
    return false;
  }
  const ok = await copyTextToClipboard(String(lastAsst.text || ''));
  showToast(ok ? 'Copied last assistant reply to clipboard' : 'Copy failed — select text manually');
  return ok;
}

async function fetchNativeCommands() {
  try {
    const data = await api('/api/native-commands');
    if (data && typeof data.providers === 'object') {
      nativeCommandsByProvider = data.providers;
      if (slashOpen) updateSlashPopover();
    }
  } catch {}
}

function submitNativeSlashCommand(passThroughText) {
  const lead = activeLead();
  if (!lead || !NATIVE_CLI_PROVIDER_BADGES[lead.provider]) {
    showToast('Select a native CLI lead (Antigravity, Claude, Codex, or Grok) to run native commands');
    return true;
  }
  const input = $('#main-input');
  if (input && input.value.trim() !== passThroughText) {
    input.value = passThroughText;
    recordDraft(input);
  }
  userSentTurn = true;
  return sendDraft(input, `/api/leads/${lead.id}/message`, {
    text: passThroughText,
    mode: lead.mode,
    effort: lead.effort,
    parallelism: lead.parallelism || 'auto',
    speedTier: lead.speedTier || 'standard',
    allowAutoRoute: false,
    nativeSlash: true,
  }, [lead.id]);
}

// Owner 2026-12-05: /sign-in (and /reset-password) from the picker sends at once; the hub
// answers with a TEVault, Computer or site card instead of a usage hint.
function sendSignInCommand(command) {
  const input = $('#main-input');
  if (!input) return;
  input.value = command;
  recordDraft(input);
  return submitSignIn(input, activeLead());
}

// /sign-in and /reset-password are sent at once (the hub answers with a card); only
// /form-completion needs the request typed after it.
function showSignInUsage(input, command = '/form-completion') {
  input.value = command + ' ';
  recordDraft(input);
  input.focus();
  showToast('Use /form-completion <your request> — prepares the form (via /sign-in if needed) in a Computer card ready for review & submit.');
}

function sendLeadMessage(input, lead, fields = {}) {
  const effectiveLead = typeof leadWithPendingSettings === 'function' ? leadWithPendingSettings(lead) : lead;
  const streamingId = chatHistory(effectiveLead).messages.findLast((m) => m.streaming)?.id;
  const msgCfg = typeof messageSettings === 'function'
    ? messageSettings(effectiveLead)
    : { mode: effectiveLead.mode, effort: effectiveLead.effort, speedTier: effectiveLead.speedTier || 'standard' };
  return sendDraft(input, `/api/leads/${effectiveLead.id}/message`, {
    ...msgCfg,
    parallelism: effectiveLead.parallelism || 'auto',
    ...(enterBusyMode === 'queue' ? { busyAction: 'queue' } : { busyAction: 'steer' }),
    ...(enterBusyMode !== 'queue' && streamingId ? { expectedReplyId: streamingId } : {}),
    allowAutoRoute: Boolean(state?.autoManageLeads),
    ...fields,
  }, [effectiveLead.id]);
}

async function submitSignIn(input, lead) {
  if (!lead) return showToast('No lead selected');
  if (input === $('#main-input')) userSentTurn = true;
  return sendLeadMessage(input, lead, { text: input.value, allowAutoRoute: false });
}

function resolveGuiNativeCommand(rawProvider, cmdName) {
  const provider = (rawProvider === 'gemini' || rawProvider === 'agy') ? 'antigravity' : rawProvider;
  if (!provider || !NATIVE_CLI_PROVIDER_BADGES[provider]) return null;
  const list = Array.isArray(nativeCommandsByProvider?.[provider]) ? nativeCommandsByProvider[provider] : [];
  const low = String(cmdName || '').toLowerCase();
  const exact = list.find((c) => String(c?.cmd || '').toLowerCase() === low);
  if (exact) return exact;
  const compact = low.replace(/[-_]/g, '');
  const fuzzy = list.filter((c) => !c?.teharnessOwned && String(c?.cmd || '').toLowerCase().replace(/[-_]/g, '') === compact);
  return fuzzy.length === 1 ? fuzzy[0] : null;
}

function findOtherGuiProvidersForCmd(cmdName, rawExcludeProvider) {
  const excludeProvider = (rawExcludeProvider === 'gemini' || rawExcludeProvider === 'agy') ? 'antigravity' : rawExcludeProvider;
  const low = String(cmdName || '').toLowerCase();
  const compact = low.replace(/[-_]/g, '');
  const out = [];
  for (const [prov, list] of Object.entries(nativeCommandsByProvider || {})) {
    if (prov === excludeProvider || !Array.isArray(list)) continue;
    const hit = list.find((c) => {
      const cLow = String(c?.cmd || '').toLowerCase();
      return cLow === low || cLow.replace(/[-_]/g, '') === compact;
    });
    if (hit) out.push({ provider: prov, cmd: hit.cmd });
  }
  return out;
}

function hasActiveTextSelection(target) {
  const el = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    ? target
    : (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
      ? document.activeElement : null);
  if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number' && el.selectionStart !== el.selectionEnd) {
    return true;
  }
  const sel = window.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

function quitAppWindow() {
  try {
    const handler = window.webkit?.messageHandlers?.teharnessQuit;
    if (handler && typeof handler.postMessage === 'function') {
      handler.postMessage('quit');
      return;
    }
  } catch {}
  try { window.close(); } catch {}
  showToast('Close this tab or press Ctrl+Q / Ctrl+W to exit');
}

function getSlashCommands() {
  const base = [
    { cmd: '/help', desc: 'Show slash commands & keyboard shortcuts reference', badge: '?', fn: () => { openShortcutsModal(); showToast('Slash: /help /quit /resume /sign-in /form-completion /reset-password /native /copy /board /use /model /fork /effort /size /fast /ultrafast /tx /side /mode /spawn /stop /doctor /settings /theme /workspaces /feedback'); } },
    { cmd: '/sign-in', desc: 'Sign in: TEHarness opens a TEVault or Computer card (add a site or request)', badge: 'Chat', fn: () => sendSignInCommand('/sign-in') },
    { cmd: '/form-completion', desc: 'Prepare form with auto login in a Computer card ready for review & submit', badge: 'Form', fn: () => showSignInUsage($('#main-input'), '/form-completion') },
    { cmd: '/reset-password', desc: 'Start standalone password recovery: /reset-password [recovery URL] [as <account>]', badge: 'Chat', fn: () => sendSignInCommand('/reset-password') },
    { cmd: '/resume', desc: 'Resume a closed chat (/resume [query] or /resume --side [query])', badge: 'Chat', fn: () => { void openResumeModal(); } },
    { cmd: '/goal', desc: 'Autonomous goal: /goal [#t] <objective> | status | pause | resume | clear', badge: 'Goal', fillText: '/goal ', fn: () => { const inp = $('#main-input'); if (inp) { inp.value = '/goal '; recordDraft(inp); inp.focus(); } } },
    { cmd: '/loop', desc: 'Recurring cron loop: /loop [#m] [#t] <prompt> | status | pause | resume | stop', badge: 'Loop', fillText: '/loop ', fn: () => { const inp = $('#main-input'); if (inp) { inp.value = '/loop '; recordDraft(inp); inp.focus(); } } },
    { cmd: '/scheduler', desc: 'Demand-scheduled continuation: /scheduler [#m] [#t] <objective> | status | pause | resume | wake | stop', badge: 'Schedule', fillText: '/scheduler ', fn: () => { const inp = $('#main-input'); if (inp) { inp.value = '/scheduler '; recordDraft(inp); inp.focus(); } } },
    { cmd: '/native', desc: 'Pass any /command verbatim to the active provider CLI (e.g. /native /swarm ...)', badge: 'CLI', fillText: '/native /', fn: () => { const inp = $('#main-input'); if (inp) { inp.value = '/native /'; recordDraft(inp); inp.focus(); } } },
    { cmd: '/copy', desc: 'Copy the latest assistant reply from the active lead', badge: 'Copy', fn: () => { void copyLastAssistantReply(); } },
    { cmd: '/board', desc: 'Open Shared Board or post a note (/board <message>)', badge: 'Board', fn: () => { sideSubTab = 'board'; setSideOpen(true); renderSideDock(); $('#board-input')?.focus(); } },
    { cmd: '/use', desc: 'Switch provider/model mid-chat (e.g. /use claude or /use codex gpt-6.2-sol)', badge: 'Alt+M', fn: () => { const s = $('#ctrl-model'); if (s) { s.focus(); showToast('Select a vendor/model or run /use <provider> [model]'); } } },
    { cmd: '/model', desc: 'Switch active lead model (/model sonnet or /model <provider>:<model>)', badge: 'Alt+M', fn: () => { const s = $('#ctrl-model'); if (s) { s.focus(); showToast('Select a model in the composer dropdown'); } } },
    { cmd: '/fork', desc: 'Fork conversation into independent branch (/fork [name] or /fork --side [name])', badge: 'Alt+F', fn: () => forkLead(activeLead()) },
    { cmd: '/effort', desc: 'Set reasoning effort within the active model\'s offered levels', badge: 'Effort', fn: () => { const lead = activeLead(); if (!lead) return; const allowed = getLeadEfforts(lead); if (!allowed.length) { showToast(`${resolveLeadModel(lead).label} does not support adjustable effort`); return; } const idx = Math.max(0, allowed.indexOf(lead.effort)); setLeadEffort(lead, allowed[(idx + 1) % allowed.length]); } },
    { cmd: '/fleet', desc: 'Set active lead Fleet mode, cap (/fleet 12f), or default (/fleet default max)', badge: 'Fleet', fn: () => stepFleetSelection() },
    { cmd: '/parallel', desc: 'Alias for /fleet', badge: 'Fleet', fn: () => tryHandleSlashSubmit('/fleet') },
    { cmd: '/size', desc: 'Alias for /fleet', fn: () => stepFleetSelection() },
    { cmd: '/fast', desc: 'Toggle Fast on supported models', badge: 'Tier', fn: () => tryHandleSpeedTierCommand(activeLead(), '/fast') },
    { cmd: '/ultrafast', desc: 'Toggle Ultrafast on supported Codex models', badge: 'Tier', fn: () => tryHandleSpeedTierCommand(activeLead(), '/ultrafast') },
    { cmd: '/tx', desc: 'Configure t(x) preset (saver / auto / frontier) or open Offload tab', badge: 't(x)', fn: () => switchView('offload') },
    { cmd: '/teci', desc: 'Set global max TECI nodes (/teci [1n..256n|on|off])', badge: 'n', fn: () => switchView('offload') },
    { cmd: '/side', desc: 'Toggle Side Chat pane (/side [on|off])', badge: 'Alt+S', fn: toggleSidePane },
    { cmd: '/settings', desc: 'Open Settings & Connected Computers', badge: 'Alt+,', fn: openSettingsModal },
    { cmd: '/theme', desc: 'Switch Dark / Light theme — or /theme dark | /theme light', badge: 'Alt+T', fn: toggleTheme },
    { cmd: '/workspaces', desc: 'Add or configure a Unified Workspace & allowed worker computers', badge: '+ WS', fn: () => openWorkspaceModal(null) },
    { cmd: '/isolation', desc: 'Configure workspace Knowledge, TEVault, TELogins & local encryption', badge: 'Iso', fn: () => openIsolationModal(null) },
    { cmd: '/rename', desc: 'Rename the current lead', badge: 'Lead', fn: openLeadRename },
    { cmd: '/feedback', desc: 'Send anonymous feedback to support@toolsenabled.ai (zero email required)', badge: 'D85', fn: () => openFeedbackModal() },
    { cmd: '/spawn', desc: 'Spawn a new direct lead (/spawn [name] or open modal)', badge: 'Lead', fn: () => openSpawnModal(false) },
    { cmd: '/vault', desc: 'Open saved accounts in TEVault', badge: '', fn: () => vaultPanel?.open() },
    { cmd: '/accounts', desc: 'Local TELogins BYO CLIs & TECI Free-Tier API Key', badge: 'Alt+A', fn: openTeloginsModal },
    { cmd: '/add-cli', args: '[all|codex|claude|gemini|grok]', desc: 'Search & add installed vendor CLIs (Codex, Claude, Gemini/AGY, Grok)', badge: 'CLI', fn: () => { void openAddCliModal('all'); } },
    { cmd: '/stop', desc: 'Interrupt active running turn on this lead', badge: 'Stop', fn: () => interruptLead(activeLead()?.id) },
    { cmd: '/close', desc: 'Close active lead (protected when only 1 lead remains)', badge: 'Lead', fn: () => deleteLead(activeLead()?.id) },
    { cmd: '/mode', desc: `Execution Mode (/mode [live|preview] — currently ${state?.execMode === 'live-cli' ? 'Live CLI' : 'Preview'})`, badge: 'Alt+E', fn: () => setExecMode(state?.execMode === 'live-cli' ? 'preview' : 'live-cli') },
    { cmd: '/pr', desc: 'Open Diffs & stage verified PR for active branch', badge: 'Git', fn: () => switchView('diffs') },
    { cmd: '/routing', desc: 'Open Routing, Local t(x) Hysteresis & Opt-In TECI API', badge: 'Alt+4', fn: () => switchView('offload') },
    { cmd: '/offload', desc: 'Open TECI t(x) Activation Service & Offload LCB', badge: 'Alt+4', fn: () => switchView('offload') },
    { cmd: '/doctor', desc: 'Open System Doctor or run /doctor [wake|diagnose|clear]', badge: 'Alt+5', fn: () => switchView('doctor') },
    { cmd: '/diffs', desc: 'Open Git Worktree Unified / Split Diffs Explorer', badge: 'Alt+3', fn: () => switchView('diffs') },
    { cmd: '/workers', desc: 'Open Fleet V6 Workers DAG & Live Log Inspector', badge: 'Alt+2', fn: () => switchView('workers') },
    { cmd: '/shortcuts', desc: 'Show Keyboard Shortcuts Reference', badge: '?', fn: openShortcutsModal },
    { cmd: '/quit', desc: 'Exit the TEHarness window', badge: 'Quit', fn: quitAppWindow },
  ];
  const rawProv = activeLead()?.provider;
  const prov = (rawProv === 'gemini' || rawProv === 'agy') ? 'antigravity' : rawProv;
  const provBadge = NATIVE_CLI_PROVIDER_BADGES[rawProv] || NATIVE_CLI_PROVIDER_BADGES[prov];
  const nativeRaw = provBadge && Array.isArray(nativeCommandsByProvider?.[prov]) ? nativeCommandsByProvider[prov] : [];
  if (!nativeRaw.length) return base;
  const owned = new Set(base.map((c) => c.cmd.toLowerCase()));
  const nativeItems = nativeRaw
    .filter((c) => c?.cmd && !c.teharnessOwned && !owned.has(String(c.cmd).toLowerCase()))
    .map((c) => ({
      cmd: c.cmd,
      args: c.args || '',
      desc: c.desc || `Native ${NATIVE_CLI_PROVIDER_LABELS[prov] || prov} command`,
      badge: provBadge,
      native: true,
      needsArg: Boolean(c.needsArg),
      fn: () => {
        if (c.needsArg) {
          const inp = $('#main-input');
          if (inp) {
            inp.value = `${c.cmd} `;
            recordDraft(inp);
            inp.focus();
          }
          return;
        }
        void submitNativeSlashCommand(c.cmd);
      },
    }));
  return [...base, ...nativeItems];
}

function closeSlashPopover() {
  if (!slashOpen && !slashMatches.length) return;
  slashOpen = false;
  slashMatches = [];
  slashIdx = 0;
  $('#slash-popover')?.classList.add('hidden');
}

let slashPopoverWired = false;
function renderSlashPopover() {
  const pop = $('#slash-popover');
  if (!pop) return;
  if (!slashPopoverWired) {
    slashPopoverWired = true;
    pop.addEventListener('mousedown', (e) => {
      const btn = e.target?.closest?.('[data-slash-idx]');
      if (!btn) return;
      e.preventDefault();
      executeSlashSelection(Number(btn.dataset.slashIdx));
    });
  }
  if (!slashOpen || !slashMatches.length) {
    pop.classList.add('hidden');
    return;
  }
  pop.classList.remove('hidden');
  const prov = activeLead()?.provider;
  const provLabel = NATIVE_CLI_PROVIDER_LABELS[prov];
  pop.innerHTML = `
    <div class="slash-pop-head">
      <span>SLASH COMMANDS${provLabel ? ` · +${esc(provLabel)}` : ''}</span>
      <span>↑/↓ navigate · Tab complete · Enter run · Esc close</span>
    </div>
    <div class="slash-list">
      ${slashMatches.map((c, idx) => `
        <button type="button" class="slash-item ${idx === slashIdx ? 'is-selected' : ''}" role="option" aria-selected="${idx === slashIdx}" data-slash-idx="${idx}">
          <span class="slash-item-left">
            <span class="slash-cmd">${esc(c.cmd)}</span>
            <span class="slash-desc">${esc(c.desc)}</span>
          </span>
          <span class="slash-badge ${c.native ? 'is-native' : ''}">${esc(c.badge)}</span>
        </button>
      `).join('')}
    </div>
  `;
}

function updateSlashPopover() {
  const inp = $('#main-input');
  if (!inp) return;
  const val = inp.value;
  if (!val.startsWith('/') || val.includes('\n') || /\s/.test(val)) {
    closeSlashPopover();
    return;
  }
  const query = val.toLowerCase();
  const queryCompact = query.replace(/[-_]/g, '');
  const cmds = getSlashCommands();
  const exact = cmds.filter((c) => c.cmd.toLowerCase() === query);
  const prefix = cmds.filter((c) => c.cmd.toLowerCase() !== query && c.cmd.toLowerCase().startsWith(query));
  const fuzzy = query.length > 1
    ? cmds.filter((c) => {
        const low = c.cmd.toLowerCase();
        return !low.startsWith(query) && (low.replace(/[-_]/g, '').startsWith(queryCompact) || low.includes(query.slice(1)));
      })
    : [];
  const seen = new Set([...exact, ...prefix, ...fuzzy]);
  const descriptions = query.length > 1
    ? cmds.filter((c) => !seen.has(c) && c.desc.toLowerCase().includes(query.slice(1)))
    : [];
  slashMatches = [...exact, ...prefix, ...fuzzy, ...descriptions];
  if (!slashMatches.length) {
    closeSlashPopover();
    return;
  }
  slashOpen = true;
  slashIdx = 0;
  renderSlashPopover();
}

function executeSlashSelection(idx, autocompleteOnly = false) {
  const item = slashMatches[idx];
  if (!item) return;
  const inp = $('#main-input');
  if (autocompleteOnly || item.fillText) {
    closeSlashPopover();
    if (inp) {
      inp.value = item.fillText || `${item.cmd} `;
      recordDraft(inp);
      inp.focus();
    }
    return;
  }
  if (inp && !item.native) {
    inp.value = '';
    recordDraft(inp);
  }
  closeSlashPopover();
  item.fn();
  if (item.cmd === '/broadcast' && inp) inp.focus();
}

function cycleActiveLead(delta = 1) {
  const ordered = workspaceGroups(state?.workspaces || [], state?.leads || [], false, workspaceBaseName).flatMap((g) => g.leads);
  const leads = ordered.length ? ordered : (state?.leads || []);
  if (leads.length < 2) return;
  const curId = activeLead()?.id;
  const idx = Math.max(0, leads.findIndex((l) => l.id === curId));
  const next = leads[(idx + delta + leads.length) % leads.length];
  if (next?.id) switchActiveLeadOptimistic(next.id);
}

function openLeadRename() {
  const lead = activeLead();
  if (!lead) return;
  const dialog = $('#rename-lead-dialog');
  dialog.dataset.leadId = lead.id;
  $('#rename-lead-input').value = lead.name;
  dialog.showModal();
  $('#rename-lead-input').select();
}

function tryHandleSlashSubmit(text) {
  // A copied terminal caret (U+258F) or zero-width glyph at the end, or right after the
  // command, must never hide the command (2026-12-05); the hub strips it again.
  text = String(text).replace(/[\u2580-\u259F\u200B-\u200D\u2060\uFEFF]+(?=\s*$)/u, '')
    .replace(/^(\/\/?[A-Za-z][\w:.-]*)[\u2580-\u259F\u200B-\u200D\u2060\uFEFF]+/u, '$1');
  if (!text.startsWith('/')) return false;
  const parts = text.split(/\s+/);
  const cmdName = parts[0].toLowerCase();
  const argText = text.slice(parts[0].length).trim();
  // File paths like `/home/user/foo.txt` (slash after the leading command segment, excluding `//cmd`) are normal prompts.
  if (!cmdName.startsWith('//') && cmdName.indexOf('/', 1) !== -1) return false;
  if (cmdName === '/sign-in' || cmdName === '/reset-password' || cmdName === '/form-completion') return submitSignIn($('#main-input'), activeLead());
  if (cmdName === '/native') {
    if (!argText) {
      const inp = $('#main-input');
      if (inp) { inp.value = '/native /'; recordDraft(inp); inp.focus(); }
      showToast('Usage: /native /<command> [args] — pass verbatim to active provider CLI');
      return true;
    }
    const passText = argText.startsWith('/') ? argText : `/${argText}`;
    return submitNativeSlashCommand(passText);
  }
  if (cmdName.startsWith('//') && cmdName.length > 2) {
    return submitNativeSlashCommand(text.slice(1));
  }
  if (cmdName === '/goal' || cmdName === '/loop' || cmdName === '/scheduler' || cmdName === '/sheduler') {
    const lead = activeLead();
    if (!lead) {
      showToast('No active lead selected');
      return true;
    }
    const endpoint = cmdName === '/goal'
      ? `/api/leads/${lead.id}/goal`
      : (cmdName === '/loop' ? `/api/leads/${lead.id}/loop` : `/api/leads/${lead.id}/scheduler`);
    const input = $('#main-input');
    return api(endpoint, 'POST', { command: text, mode: lead.mode, effort: lead.effort })
      .then((res) => {
        if (input && input.value.trim() === text) {
          input.value = '';
          recordDraft(input);
        }
        if (res?.message) showToast(res.message);
        if (res?.state) applyState(res.state);
      })
      .catch((err) => showToast(err.message));
  }
  if (cmdName === '/vault') {
    const match = argText.match(/^save\s+(.+)$/i);
    if (match) vaultPanel?.openSave(match[1].trim());
    else vaultPanel?.open();
    return true;
  }
  if (cmdName === '/isolation') {
    void handleIsolationSlash(argText);
    return true;
  }
  if (cmdName === '/rename') {
    const lead = activeLead();
    if (lead && argText) api(`/api/leads/${lead.id}`, 'PATCH', { name: argText }).catch(err => showToast(err.message));
    else openLeadRename();
    return true;
  }
  if (cmdName === '/resume') {
    void handleResumeSlash(argText);
    return true;
  }
  if (cmdName === '/add-cli') {
    const cleanArg = argText.trim().toLowerCase();
    if (cleanArg === 'all') {
      void openAddCliModal('all', { autoAddAll: true });
    } else if (!cleanArg || ['codex', 'claude', 'gemini', 'agy', 'antigravity', 'grok', 'openai', 'anthropic', 'google', 'xai'].includes(cleanArg)) {
      void openAddCliModal(cleanArg || 'all', { autoAddAll: false });
    } else {
      showToast('Use /add-cli [all|codex|claude|gemini|grok] to discover & add installed CLIs');
    }
    return true;
  }
  if (cmdName === '/setup' || cmdName === '/start') {
    showToast('1) /add-cli all · 2) /accounts (free key: toolsenabled.ai/account/#teci-api) · 3) type a prompt or /spawn');
    return true;
  }
  if (cmdName === '/use' || cmdName === '/model') {
    const lead = activeLead();
    if (argText && lead) {
      const aliasMap = {
        agy: 'antigravity', gemini: 'antigravity', gem: 'antigravity', google: 'antigravity', antigravity: 'antigravity',
        claude: 'claude', cld: 'claude', anthropic: 'claude',
        codex: 'codex', cdx: 'codex', openai: 'codex',
        grok: 'grok', grk: 'grok', xai: 'grok',
        teci: 'teci',
      };
      let prov = null;
      let modelArg = argText;
      const colonIdx = argText.indexOf(':');
      if (colonIdx > 0) {
        const rawProv = argText.slice(0, colonIdx).trim().toLowerCase();
        prov = aliasMap[rawProv] || rawProv;
        modelArg = argText.slice(colonIdx + 1).trim();
      } else {
        const toks = argText.split(/\s+/);
        const firstLow = toks[0].toLowerCase();
        if (aliasMap[firstLow]) {
          prov = aliasMap[firstLow];
          modelArg = toks.slice(1).join(' ').trim();
        }
      }
      let targetProv = prov || lead.provider || 'antigravity';
      let models = getProviderModels(targetProv);
      const lowM = modelArg.toLowerCase();
      let inferredEffort = null;
      const findWebModel = (p, pModels, qLow) => {
        const aliasedLow = (MODEL_ALIASES[qLow] || qLow).toLowerCase();
        const direct = pModels.find((m) => m.id.toLowerCase() === aliasedLow || m.id.toLowerCase() === qLow || m.short.toLowerCase() === qLow || m.id.toLowerCase().includes(aliasedLow) || m.label.toLowerCase().includes(qLow));
        if (direct) return { hit: direct, effort: null };
        if (p === 'antigravity') {
          const parsedAgy = parseAgyEffortSuffixWeb(qLow);
          if (parsedAgy) {
            const baseCanon = (MODEL_ALIASES[parsedAgy.base] || parsedAgy.base).toLowerCase();
            const agyHit = pModels.find((m) => m.id.toLowerCase() === baseCanon || m.id.toLowerCase() === parsedAgy.base.toLowerCase());
            if (agyHit) {
              const okEff = !Array.isArray(agyHit.efforts) || !agyHit.efforts.length || agyHit.efforts.includes(parsedAgy.effort);
              return { hit: agyHit, effort: okEff ? parsedAgy.effort : null };
            }
          }
        }
        return null;
      };
      let matched = null;
      if (!lowM) {
        matched = models[0];
      } else {
        const found = findWebModel(targetProv, models, lowM);
        if (found) {
          matched = found.hit;
          inferredEffort = found.effort;
        }
      }
      if (!matched && !prov && lowM) {
        for (const p of getOrderedProviderIds()) {
          const pModels = getProviderModels(p);
          const found = findWebModel(p, pModels, lowM);
          if (found) {
            targetProv = p;
            models = pModels;
            matched = found.hit;
            inferredEffort = found.effort;
            break;
          }
        }
      }
      const chosenModel = matched?.id || modelArg || models[0]?.id;
      if (chosenModel) {
        switchLeadModelOrProvider(lead.id, `${targetProv}::${chosenModel}`, inferredEffort);
        return true;
      }
    }
    const sel = $('#ctrl-model');
    if (sel) sel.focus();
    showToast('Select a vendor or model in the composer dropdown');
    return true;
  }
  if (cmdName === '/effort') {
    const lead = leadWithPendingSettings(activeLead());
    if (!lead) return true;
    const allowed = getLeadEfforts(lead);
    if (!allowed.length) {
      showToast(`${resolveLeadModel(lead).label} does not support adjustable effort`);
      return true;
    }
    if (argText) {
      setLeadEffort(lead, argText);
    } else {
      const idx = Math.max(0, allowed.indexOf(messageSettings(lead).effort));
      setLeadEffort(lead, allowed[(idx + 1) % allowed.length]);
    }
    return true;
  }
  if (cmdName === '/teci') {
    setTeciNodesSelectionWeb(argText);
    return true;
  }
  if (cmdName === '/fleet' || cmdName === '/size' || cmdName === '/parallel') {
    if (argText) setFleetSelection(argText);
    else stepFleetSelection();
    return true;
  }
  if (cmdName === '/fast' || cmdName === '/ultrafast') {
    return tryHandleSpeedTierCommand(activeLead(), text);
  }
  if (cmdName === '/tx') {
    const low = argText.toLowerCase();
    if (['saver', 'auto', 'frontier'].includes(low)) {
      api('/api/tx', 'POST', { preset: low, manualOverrideEnabled: false })
        .then(() => showToast(`t(x) preset → ${low}`))
        .catch((err) => showToast(err.message));
    } else {
      switchView('offload');
    }
    return true;
  }
  if (cmdName === '/feedback') {
    if (argText) {
      api('/api/feedback', 'POST', { message: argText, category: 'ux', surface: 'gui' })
        .then(() => showToast('Feedback saved locally for support@toolsenabled.ai'))
        .catch((err) => showToast(`Feedback failed: ${err.message}`));
    } else {
      openFeedbackModal();
    }
    return true;
  }
  if (cmdName === '/fork') {
    let rest = argText;
    let pinToSide = false;
    if (/^(?:--side|-s)(?:\s+|$)/i.test(rest)) {
      pinToSide = true;
      rest = rest.replace(/^(?:--side|-s)\s*/i, '').trim();
    }
    forkLead(activeLead(), { name: rest || null, pinToSide });
    return true;
  }
  if (cmdName === '/theme') {
    const low = argText.toLowerCase();
    if (low === 'dark' || low === 'light') {
      setTheme(low, true);
    } else if (!low) {
      toggleTheme(true);
    } else {
      showToast('Usage: /theme [dark|light]');
    }
    return true;
  }
  if (cmdName === '/copy') {
    void copyLastAssistantReply();
    return true;
  }
  if (cmdName === '/board') {
    sideSubTab = 'board';
    setSideOpen(true);
    renderSideDock();
    if (argText) {
      return sendDraft($('#main-input'), '/api/board', { text: argText, tag: 'SYNC', author: activeLead()?.name || 'User' })
        .then(sent => { if (sent) showToast('Posted note to Shared Board'); });
    } else {
      $('#board-input')?.focus();
    }
    return true;
  }
  if (cmdName === '/spawn') {
    if (argText) {
      const lead = activeLead();
      const prevActiveId = lead?.id || null;
      const autoCompute = state?.automaticComputeManagement !== false;
      const spawnCompId = autoCompute
        ? 'auto'
        : preferredLaunchComputerId(state, lead?.workspaceId, launchComputers(lead), lead?.computerId || 'local');
      const spilledComp = Boolean(spawnCompId && spawnCompId !== (lead?.computerId || 'local'));
      const rawProv = lead?.provider || 'antigravity';
      const keepProv = !spilledComp || (
        !['ollama', 'teci'].includes(rawProv)
        && (spawnCompId === 'auto' || !spawnCompId.startsWith('pair-') || ['claude', 'codex', 'grok', 'antigravity'].includes(rawProv))
      );
      api('/api/leads', 'POST', {
        name: argText,
        ...(keepProv ? { provider: rawProv } : {}),
        mode: lead?.mode || 'ACT',
        workspaceId: lead?.workspaceId || undefined,
        workspace: spilledComp ? undefined : (lead?.workspace || undefined),
        computerId: spawnCompId || undefined,
        pinToSide: false,
      })
        .then((res) => {
          focusSpawnedLead(res, { pinToSide: false, prevActiveId });
          showToast(`Spawned "${res?.lead?.name || argText}"`);
        })
        .catch((err) => showToast(`Spawn failed: ${err.message}`));
    } else {
      openSpawnModal(false);
    }
    return true;
  }
  if (cmdName === '/mode') {
    const low = argText.toLowerCase();
    if (!low) {
      setExecMode(state?.execMode === 'live-cli' ? 'preview' : 'live-cli');
    } else if (low === 'live' || low === 'live-cli' || low === 'cli') {
      setExecMode('live-cli');
    } else if (low === 'preview' || low === 'demo') {
      setExecMode('preview');
    } else {
      showToast('Usage: /mode [live|preview]');
    }
    return true;
  }
  if (cmdName === '/side') {
    const low = argText.toLowerCase();
    if (!low) {
      toggleSidePane();
    } else if (low === 'on' || low === 'open' || low === 'show') {
      setSideOpen(true);
    } else if (low === 'off' || low === 'close' || low === 'hide') {
      setSideOpen(false);
    } else {
      showToast('Usage: /side [on|off]');
    }
    return true;
  }
  if (cmdName === '/doctor') {
    const low = argText.toLowerCase();
    if (low === 'wake') {
      api('/api/doctor/wake', 'POST', { reason: 'Slash /doctor wake' })
        .then(() => { showToast('Doctor wake executed'); if (activeView === 'doctor') renderDoctorView(true); })
        .catch((err) => showToast(err.message));
    } else if (low === 'diagnose' || low === 'diag' || low === 'check') {
      api('/api/doctor/diagnose', 'POST', { reason: 'Slash /doctor diagnose' })
        .then(() => { showToast('Doctor diagnostic pass completed'); if (activeView === 'doctor') renderDoctorView(true); })
        .catch((err) => showToast(err.message));
    } else if (low === 'clear' || low === 'cooldowns' || low === 'clear-cooldowns') {
      api('/api/doctor/clear-cooldowns', 'POST', {})
        .then(() => { showToast('Cleared provider failover cooldowns'); if (activeView === 'doctor') renderDoctorView(true); })
        .catch((err) => showToast(err.message));
    } else {
      switchView('doctor');
    }
    return true;
  }
  if (cmdName === '/workspace') {
    openWorkspaceModal(null);
    return true;
  }
  if (cmdName === '/quit') {
    quitAppWindow();
    return true;
  }
  const found = getSlashCommands().find((c) => !c.native && c.cmd === cmdName);
  if (found) {
    found.fn();
    return true;
  }
  const lead = activeLead();
  if (lead && NATIVE_CLI_PROVIDER_BADGES[lead.provider]) {
    const matched = resolveGuiNativeCommand(lead.provider, cmdName);
    if (matched) {
      const passText = argText ? `${matched.cmd} ${argText}` : matched.cmd;
      return submitNativeSlashCommand(passText);
    }
    const others = findOtherGuiProvidersForCmd(cmdName, lead.provider);
    if (others.length > 0) {
      const names = others.map((o) => NATIVE_CLI_PROVIDER_LABELS[o.provider] || o.provider).join(' / ');
      showToast(`${cmdName} is native to ${names} (active: ${NATIVE_CLI_PROVIDER_LABELS[lead.provider]}). Use /use ${others[0].provider} or /native ${cmdName}`);
      return true;
    }
    // Pass custom user skills/commands straight through to the active CLI provider!
    return submitNativeSlashCommand(text);
  }
  showToast(`Unknown command ${cmdName} · type /help`);
  return true;
}

function fmtRelativeAge(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 14) return `${days}d ago`;
  const d = new Date(ms);
  return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}`;
}

function filterResumeChats(list, query) {
  const items = Array.isArray(list) ? list : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return items;
  const tokens = q.split(/\s+/).filter(Boolean);
  return items.filter((c) => {
    const hay = [
      c.id, c.title, c.name, c.provider, c.providerLabel, c.customProviderLabel,
      c.model, c.modelLabel, c.modelShort, c.effort,
      c.workspaceId, c.workspaceName, c.workspace, c.branch,
      c.computerId, c.computerName, c.preview, c.lastUserPreview,
    ].filter(Boolean).join(' ').toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

async function fetchResumeChats() {
  resumeLoading = true;
  resumeError = null;
  if (shownDialog?.id === 'resume-backdrop') renderResumeModalList();
  try {
    const data = await api('/api/archived-leads');
    resumeChats = Array.isArray(data?.chats) ? data.chats : [];
    resumeLoading = false;
    if (shownDialog?.id === 'resume-backdrop') renderResumeModalList();
    return resumeChats;
  } catch (err) {
    resumeLoading = false;
    resumeError = err.message || 'Could not load closed chats';
    if (shownDialog?.id === 'resume-backdrop') renderResumeModalList();
    return [];
  }
}

async function resumeArchivedChat(chat, { pinToSide = false } = {}) {
  if (!chat?.id) return null;
  try {
    const res = await api(`/api/archived-leads/${chat.id}/resume`, 'POST', {
      pinToSide: Boolean(pinToSide),
    });
    hideDialog('resume-backdrop');
    resumeChats = resumeChats.filter((c) => c.id !== chat.id);
    if (res?.state) applyIncomingState(res.state);
    if (pinToSide) {
      sideExplicitlyCleared = false;
      setSideOpen(true);
      renderSideDock(true);
    } else {
      selectedDiffIdx = 0;
      selectedWorkerKey = null;
      switchView('chat');
      $('#main-input')?.focus();
    }
    const resumed = res?.lead;
    const title = resumed?.name || chat.title || chat.name || chat.id;
    const modelStr = resumed?.modelShort || resumed?.modelLabel || chat.modelShort || chat.modelLabel || chat.model || '';
    const wsStr = chat.workspaceName || chat.workspace || 'Workspace';
    const compStr = resumed?.computerName || chat.computerName || 'This computer';
    showToast(`Resumed "${title}"${pinToSide ? ' in Side Chat' : ''} · ${modelStr} · ${wsStr} (${compStr})`);
    return resumed || null;
  } catch (err) {
    showToast(`Resume failed: ${err.message}`);
    return null;
  }
}

function renderResumeModalList() {
  const listEl = $('#resume-list');
  const countEl = $('#resume-count');
  if (!listEl) return;
  const query = $('#resume-search')?.value || '';
  const filtered = filterResumeChats(resumeChats, query);
  if (resumeIdx >= filtered.length) resumeIdx = Math.max(0, filtered.length - 1);

  if (countEl) {
    if (resumeLoading && !resumeChats.length) countEl.textContent = 'Loading closed chats…';
    else if (query.trim()) countEl.textContent = `${filtered.length} of ${resumeChats.length} closed chat${resumeChats.length === 1 ? '' : 's'} matched · Enter resume · Shift+Enter Side`;
    else countEl.textContent = `${resumeChats.length} closed chat${resumeChats.length === 1 ? '' : 's'} · Enter resume · Shift+Enter Side`;
  }

  if (resumeLoading && !resumeChats.length) {
    listEl.innerHTML = '<div class="resume-empty" role="status">Loading closed chats…</div>';
    return;
  }
  if (resumeError && !resumeChats.length) {
    listEl.innerHTML = `<div class="resume-empty" role="status">${esc(resumeError)}</div>`;
    return;
  }
  if (!resumeChats.length) {
    listEl.innerHTML = '<div class="resume-empty" role="status">No closed chats saved yet. Closing a lead (/close) saves its title, model, workspace, computer, and full history here.</div>';
    return;
  }
  if (!filtered.length) {
    listEl.innerHTML = `<div class="resume-empty" role="status">No closed chats matching “${esc(query.trim())}”.</div>`;
    return;
  }

  listEl.innerHTML = filtered.map((c, idx) => {
    const provMeta = getProviderDisplayMeta(c.provider);
    const provShort = c.provider === 'custom'
      ? String(c.customProviderLabel || 'API').slice(0, 4).toUpperCase()
      : (provMeta?.short || String(c.provider || 'AGY').slice(0, 3).toUpperCase());
    const modelText = [c.modelLabel || c.modelShort || c.model || provMeta?.name || c.provider, c.effort].filter(Boolean).join(' · ');
    const wsName = c.workspaceName || 'Default workspace';
    const compName = c.computerName || 'This computer';
    const folder = c.workspace ? `<span class="resume-folder mono-code">${esc(c.workspace)}</span>` : '';
    const age = fmtRelativeAge(c.closedAt || c.lastMessageAt || c.updatedAt);
    const sessionTag = c.hasNativeSession ? '<span class="resume-session-pill">Native session</span>' : '';
    const previewHtml = c.preview ? `<div class="resume-preview">${esc(c.preview)}</div>` : '';
    return `
      <div class="resume-item ${idx === resumeIdx ? 'is-selected' : ''}" role="option" aria-selected="${idx === resumeIdx}" data-resume-idx="${idx}" tabindex="-1">
        <div class="resume-item-main">
          <div class="resume-item-head">
            <span class="resume-title">${esc(c.title || c.name || c.id)}</span>
            <span class="resume-model-group">
              <span class="prov-pill prov-${esc(c.provider || 'antigravity')}">${esc(provShort)}</span>
              <span class="resume-model">${esc(modelText)}</span>
            </span>
          </div>
          <div class="resume-record-row">
            <span class="resume-where"><strong>${esc(wsName)}</strong> · ${esc(compName)}${folder ? ` · ${folder}` : ''}</span>
            <span class="resume-meta">${Number(c.messageCount || 0)} msgs${age ? ` · ${esc(age)}` : ''} ${sessionTag}</span>
          </div>
          ${previewHtml}
        </div>
        <div class="resume-actions">
          <button type="button" class="btn-primary resume-btn-open" data-resume-open="${idx}">Resume</button>
          <button type="button" class="btn-ghost resume-btn-side" data-resume-side="${idx}" title="Resume pinned in Side Chat (Shift+Enter)">Side</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-resume-idx]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const idx = Number(row.dataset.resumeIdx);
      resumeIdx = idx;
      void resumeArchivedChat(filtered[idx], { pinToSide: e.shiftKey });
    });
  });
  listEl.querySelectorAll('[data-resume-open]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.resumeOpen);
      void resumeArchivedChat(filtered[idx], { pinToSide: false });
    });
  });
  listEl.querySelectorAll('[data-resume-side]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.resumeSide);
      void resumeArchivedChat(filtered[idx], { pinToSide: true });
    });
  });
  const selectedEl = listEl.querySelector('.resume-item.is-selected');
  if (selectedEl && typeof selectedEl.scrollIntoView === 'function') {
    selectedEl.scrollIntoView({ block: 'nearest' });
  }
}

let addCliState = { vendor: 'all', loading: false, adding: false, candidates: [], note: '' };

function renderGettingStartedCardHtml({ noLeads = true, leadName = '' } = {}) {
  const heading = noLeads
    ? 'Getting Started'
    : `Getting Started${leadName ? ` · ${esc(leadName)}` : ''}`;
  return `
    <div class="empty-stage-card getting-started-card" role="region" aria-label="Getting Started">
      <h2 class="empty-stage-title">${heading}</h2>
      <ol class="getting-started-steps">
        <li><strong>Add installed CLIs:</strong> run <code>/add-cli all</code> (or <code>/add-cli codex|claude|gemini|grok</code>)</li>
        <li><strong>Add free ToolsEnabled API key (TECI + TE Orch):</strong> open <code>/accounts</code> (<code>Alt+A</code>) → <a href="https://toolsenabled.ai/account/#teci-api" target="_blank" rel="noopener noreferrer">toolsenabled.ai/account/#teci-api</a></li>
        <li><strong>Spawn your first lead:</strong> type a prompt below or <code>/spawn</code> (<code>teharness --update</code> anytime to update)</li>
      </ol>
      <div class="empty-stage-actions">
        <button type="button" class="btn-primary" data-open-add-cli="all">Add Installed CLIs (/add-cli all)</button>
        <button type="button" class="btn-ghost" data-open-telogins="1">Configure TELogins (/accounts)</button>
        ${noLeads ? '<button type="button" class="btn-ghost" data-spawn-first-lead>+ Spawn First Lead</button>' : ''}
      </div>
    </div>
  `;
}

function renderAddCliModalList() {
  const listEl = $('#add-cli-list');
  const countEl = $('#add-cli-count');
  const statusEl = $('#add-cli-status');
  const addAllBtn = $('#add-cli-add-all');
  if (!listEl) return;
  const items = Array.isArray(addCliState.candidates) ? addCliState.candidates : [];
  if (statusEl) statusEl.textContent = addCliState.note || '';
  if (countEl) countEl.textContent = addCliState.loading ? 'Scanning…' : `${items.length} discovered`;
  if (addAllBtn) addAllBtn.disabled = Boolean(addCliState.loading || addCliState.adding || items.length === 0);
  if (addCliState.loading) {
    listEl.innerHTML = '<div class="meta-quiet" style="padding:12px">Scanning PATH, Desktop Apps, Homebrew, nvm, Bun &amp; Volta…</div>';
    return;
  }
  if (!items.length) {
    listEl.innerHTML = `<div class="meta-quiet" style="padding:12px">${esc(addCliState.note || 'No matching CLIs discovered on this computer.')}</div>`;
    return;
  }
  listEl.innerHTML = items.map((c, idx) => `
    <div class="resume-item add-cli-item" data-add-cli-idx="${idx}" role="option">
      <div class="resume-item-head">
        <strong>${esc(c.bin || c.vendor)}</strong>
        <span class="badge">${esc(c.source || 'PATH')}</span>
        <span class="meta-quiet">${esc(c.provider || c.vendor)}</span>
        <button type="button" class="${c.alreadyAdded ? 'btn-ghost' : 'btn-primary'}" data-add-cli-btn="${idx}" ${addCliState.adding ? 'disabled' : ''}>${c.alreadyAdded ? '✓ Added' : '+ Add'}</button>
      </div>
      <div class="meta-quiet add-cli-path"><code>${esc(c.path || '')}</code></div>
    </div>
  `).join('');
  listEl.querySelectorAll('[data-add-cli-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-add-cli-btn'));
      if (Number.isInteger(idx) && items[idx]) void addSingleDiscoveredCli(items[idx]);
    });
  });
}

async function addSingleDiscoveredCli(item) {
  if (!item || addCliState.adding) return;
  addCliState.adding = true;
  renderAddCliModalList();
  try {
    const res = await api('/api/telogins/add-cli', 'POST', {
      vendor: item.vendor,
      provider: item.provider,
      bin: item.bin,
      path: item.path,
      source: item.source,
    });
    if (res?.state) applyState(res.state);
    const addedSet = new Set((res?.added || []).map((a) => a.path));
    addCliState.candidates = (addCliState.candidates || []).map((c) => (
      addedSet.has(c.path) ? { ...c, alreadyAdded: true } : c
    ));
    addCliState.note = `Added ${item.bin} (${item.source}): ${item.path}`;
    showToast(addCliState.note);
  } catch (err) {
    addCliState.note = `Add failed: ${err.message}`;
    showToast(addCliState.note);
  } finally {
    addCliState.adding = false;
    renderAddCliModalList();
  }
}

async function addAllDiscoveredClis(vendor = 'all') {
  if (addCliState.adding) return;
  addCliState.adding = true;
  renderAddCliModalList();
  try {
    const res = await api('/api/telogins/add-cli', 'POST', { addAll: true, vendor });
    if (res?.state) applyState(res.state);
    const added = Array.isArray(res?.added) ? res.added : [];
    const addedSet = new Set(added.map((a) => a.path));
    addCliState.candidates = (addCliState.candidates || []).map((c) => (
      addedSet.has(c.path) ? { ...c, alreadyAdded: true } : c
    ));
    if (added.length > 0) {
      const summary = added.map((a) => `${a.bin} (${a.path})`).join(', ');
      addCliState.note = `Added ${added.length} CLI${added.length === 1 ? '' : 's'}: ${summary}`;
      showToast(addCliState.note);
    } else {
      addCliState.note = 'No installed vendor CLIs found to add.';
      showToast(addCliState.note);
    }
  } catch (err) {
    addCliState.note = `Add all failed: ${err.message}`;
    showToast(addCliState.note);
  } finally {
    addCliState.adding = false;
    renderAddCliModalList();
  }
}

async function openAddCliModal(vendor = 'all', { autoAddAll = false } = {}) {
  closeAllModals();
  const norm = String(vendor || 'all').trim().toLowerCase() || 'all';
  const selectVal = ['codex', 'claude', 'gemini', 'grok'].includes(norm)
    ? norm
    : ((norm === 'agy' || norm === 'antigravity') ? 'gemini' : 'all');
  addCliState = { vendor: norm, loading: true, adding: false, candidates: [], note: '' };
  const sel = $('#add-cli-vendor');
  if (sel) sel.value = selectVal;
  showDialog('add-cli-backdrop');
  renderAddCliModalList();
  try {
    const data = await api(`/api/telogins/discover-clis?vendor=${encodeURIComponent(norm)}`);
    addCliState.loading = false;
    addCliState.candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    if (autoAddAll && addCliState.candidates.length > 0) {
      await addAllDiscoveredClis(norm);
      return;
    }
    if (!addCliState.candidates.length) {
      addCliState.note = norm === 'all'
        ? 'No vendor CLIs found on PATH or desktop app folders.'
        : `No ${norm} CLI found on PATH or desktop app folders.`;
    }
    renderAddCliModalList();
  } catch (err) {
    addCliState.loading = false;
    addCliState.note = `Discovery failed: ${err.message}`;
    renderAddCliModalList();
  }
}

async function openResumeModal(initialQuery = '') {
  closeAllModals();
  resumeIdx = 0;
  const inp = $('#resume-search');
  if (inp) inp.value = String(initialQuery || '');
  showDialog('resume-backdrop');
  renderResumeModalList();
  inp?.focus();
  await fetchResumeChats();
}

async function handleResumeSlash(argText = '') {
  let rest = String(argText || '').trim();
  let pinToSide = false;
  if (/^(?:--side|-s)(?:\s+|$)/i.test(rest)) {
    pinToSide = true;
    rest = rest.replace(/^(?:--side|-s)\s*/i, '').trim();
  }
  if (!rest) {
    await openResumeModal('');
    return;
  }
  const chats = await fetchResumeChats();
  const qLow = rest.toLowerCase();
  const exact = chats.find((c) => String(c.id || '').toLowerCase() === qLow || String(c.title || c.name || '').toLowerCase() === qLow);
  if (exact) {
    await resumeArchivedChat(exact, { pinToSide });
    return;
  }
  const matches = filterResumeChats(chats, rest);
  if (matches.length === 1) {
    await resumeArchivedChat(matches[0], { pinToSide });
    return;
  }
  if (matches.length > 1) {
    await openResumeModal(rest);
    showToast(`${matches.length} closed chats match "${rest}" — select one`);
    return;
  }
  const activeMatches = (state?.leads || []).filter((l) =>
    String(l.id || '').toLowerCase() === qLow || String(l.name || '').toLowerCase().includes(qLow)
  );
  if (activeMatches.length === 1) {
    switchActiveLeadOptimistic(activeMatches[0].id);
    showToast(`Switched to active chat "${activeMatches[0].name}"`);
    return;
  }
  await openResumeModal(rest);
  showToast(`No closed chat matching "${rest}"`);
}

function openPalette() {
  closeAllModals();
  const commands = [
    { label: 'Resume Old Chat (/resume)', hint: '/resume', fn: () => { void openResumeModal(); } },
    { label: 'TEVault · Saved accounts', hint: '/vault', fn: () => vaultPanel?.open() },
    { label: 'Accounts, Local TELogins & Add Any API Key / Custom CLI', hint: 'Alt+A', fn: openTeloginsModal },
    { label: 'Settings & Connected Computers', hint: 'Alt+,', fn: openSettingsModal },
    { label: 'Add Unified Workspace & Allowed Worker Computers', hint: '+ WS', fn: () => openWorkspaceModal(null) },
    { label: 'Copy Last Assistant Reply (/copy)', hint: '/copy', fn: () => { void copyLastAssistantReply(); } },
    { label: 'Open Shared Board (/board)', hint: '/board', fn: () => { sideSubTab = 'board'; setSideOpen(true); renderSideDock(); $('#board-input')?.focus(); } },
    { label: 'Send Anonymous Feedback (support@toolsenabled.ai)', hint: '/feedback', fn: () => openFeedbackModal() },
    { label: 'Add Any API Key or Custom CLI Provider', hint: 'Alt+A', fn: openTeloginsModal },
    { label: `Execution Mode: Switch to ${state?.execMode === 'live-cli' ? 'Preview' : 'Live CLI'}`, hint: 'Alt+E', fn: () => setExecMode(state?.execMode === 'live-cli' ? 'preview' : 'live-cli') },
    { label: 'Spawn New Direct Lead (Computer · Vendor · Model · Effort)', hint: 'Lead', fn: () => openSpawnModal(false) },
    { label: 'Fork Active Lead (/fork)', hint: 'Alt+F', fn: () => forkLead(activeLead()) },
    { label: 'Fork Active Lead into Side Chat (/fork --side)', hint: 'Shift+Fork', fn: () => forkLead(activeLead(), { pinToSide: true }) },
    { label: 'Switch Vendor or Model Mid-Chat (/use · /model)', hint: 'Alt+M', fn: () => { const s = $('#ctrl-model'); if (s) s.focus(); } },
    { label: 'Next Active Lead', hint: 'Alt+]', fn: () => cycleActiveLead(1) },
    { label: 'Previous Active Lead', hint: 'Alt+[', fn: () => cycleActiveLead(-1) },
    { label: 'Open Autonomous System Doctor (/doctor)', hint: 'Alt+5', fn: () => switchView('doctor') },
    { label: 'Doctor: Clear Provider Failover Cooldowns', hint: 'Doctor', fn: () => api('/api/doctor/clear-cooldowns', 'POST', {}).then(() => showToast('Cleared provider failover cooldowns')).catch((e) => showToast(e.message)) },
    { label: 'Interrupt Running Lead Turn (/stop)', hint: 'Stop', fn: () => interruptLead(activeLead()?.id) },
    { label: 'Close Active Lead (/close)', hint: 'Lead', fn: () => deleteLead(activeLead()?.id) },
    { label: 't(x) Preset: Quota Saver (Stretch Subscriptions)', hint: 't(x)', fn: () => api('/api/tx', 'POST', { preset: 'saver', manualOverrideEnabled: false }) },
    { label: 't(x) Preset: Auto t(x) (Recommended)', hint: 't(x)', fn: () => api('/api/tx', 'POST', { preset: 'auto', manualOverrideEnabled: false }) },
    { label: 't(x) Preset: Max Frontier Quality', hint: 't(x)', fn: () => api('/api/tx', 'POST', { preset: 'frontier', manualOverrideEnabled: false }) },
    { label: 'Toggle Side Lead Chat Windows', hint: 'Alt+S', fn: toggleSidePane },
    { label: 'Open Offload & t(x) Wake Thresholds', hint: 'Alt+4', fn: () => switchView('offload') },
    { label: 'Open Fleet V6 Workers DAG', hint: 'Alt+2', fn: () => switchView('workers') },
    { label: 'Open Diffs & PR Explorer', hint: 'Alt+3', fn: () => switchView('diffs') },
    { label: 'Switch Obsidian Dark / Alabaster Light Theme', hint: 'Alt+T', fn: toggleTheme },
    { label: 'Keyboard Shortcuts Reference', hint: '?', fn: openShortcutsModal },
    { label: 'Exit TEHarness (/quit)', hint: 'Ctrl+Esc', fn: quitAppWindow },
  ];
  let filtered = commands;
  paletteIdx = 0;

  const renderList = () => {
    const list = $('#palette-list');
    if (!filtered.length) {
      list.innerHTML = '<div class="palette-empty" role="status">No matching commands</div>';
      return;
    }
    list.innerHTML = filtered.map((c, idx) => `<button type="button" class="palette-item ${idx === paletteIdx ? 'is-selected' : ''}" data-pidx="${idx}"><span>${esc(c.label)}</span><span style="color:var(--faint)">${esc(c.hint)}</span></button>`).join('');
    list.querySelectorAll('.palette-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        hideDialog('palette-backdrop');
        filtered[Number(btn.dataset.pidx)].fn();
      });
    });
  };
  const inp = $('#palette-input');
  inp.value = '';
  renderList();
  showDialog('palette-backdrop');
  inp.focus();
  inp.oninput = (e) => {
    const low = e.target.value.toLowerCase();
    filtered = commands.filter((c) => c.label.toLowerCase().includes(low) || c.hint.toLowerCase().includes(low));
    paletteIdx = 0;
    renderList();
  };
  inp.onkeydown = (e) => {
    if (isCompositionKey(e) || !filtered.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); paletteIdx = (paletteIdx + 1) % filtered.length; renderList(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); paletteIdx = (paletteIdx - 1 + filtered.length) % filtered.length; renderList(); }
    else if (e.key === 'Enter') { e.preventDefault(); hideDialog('palette-backdrop'); filtered[paletteIdx].fn(); }
  };
}

function switchView(view) {
  if (activeView === view && !(state && dirtyViews.has(view))) return;
  pauseCollectiveFieldForInteraction(300);
  activeView = view;
  if (!cachedTabBtns) cachedTabBtns = [...document.querySelectorAll('.tab-btn')];
  if (!cachedViewPanes) cachedViewPanes = [...document.querySelectorAll('.view-pane')];
  for (const b of cachedTabBtns) {
    const active = b.dataset.view === view;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  }
  for (const p of cachedViewPanes) {
    const active = p.id === `view-${view}`;
    p.classList.toggle('active', active);
    p.setAttribute('aria-hidden', String(!active));
    p.inert = !active;
  }
  if (state && dirtyViews.has(view)) {
    renderViewByName(view, false);
  }
}

function applyTheme(next) {
  document.documentElement.setAttribute('data-te-theme', next);
  const btn = $('#btn-theme');
  if (btn) btn.textContent = next === 'light' ? '☀' : '☾';
  try { localStorage.setItem(STORAGE_KEYS.theme, next); } catch {}
  collectiveField?.setMode('auto');
}

async function setTheme(mode, announce = false) {
  // Preview immediately and serialize writes so a slower first click cannot win.
  queuedTheme = { mode, announce };
  applyTheme(mode);
  if (savingTheme) return;
  savingTheme = true;
  try {
    while (queuedTheme) {
      const desired = queuedTheme;
      queuedTheme = null;
      try {
        await api('/api/settings', 'POST', { uiTheme: desired.mode });
        if (!queuedTheme && desired.announce) showToast(`Theme → ${desired.mode === 'light' ? 'Alabaster Light' : 'Obsidian Dark'}`);
      } catch (err) {
        if (!queuedTheme) showToast(`Theme save failed: ${err.message}`);
      }
    }
  } finally {
    savingTheme = false;
    if (state?.uiTheme) applyTheme(state.uiTheme);
  }
}

function toggleTheme(announce = false) {
  const cur = document.documentElement.getAttribute('data-te-theme');
  setTheme(cur === 'light' ? 'dark' : 'light', announce === true);
}

function applyClampedSideWidth() {
  const studio = $('#studio');
  if (!studio) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sideWidth);
    if (!raw) {
      studio.style.removeProperty('--side-w');
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 260) return;
    const maxSafe = Math.max(300, Math.min(580, window.innerWidth - 560));
    const clamped = Math.max(296, Math.min(maxSafe, Math.round(parsed)));
    studio.style.setProperty('--side-w', `${clamped}px`);
  } catch {}
}

function wireSideResizer() {
  const handle = $('#side-resizer');
  const studio = $('#studio');
  if (!handle || !studio) return;

  applyClampedSideWidth();
  window.addEventListener('resize', applyClampedSideWidth);

  let dragging = false;
  let lastWidth = null;
  handle.addEventListener('mousedown', (e) => {
    dragging = true;
    studio.classList.add('is-resizing');
    e.preventDefault();
  });
  handle.addEventListener('dblclick', () => {
    try { localStorage.removeItem(STORAGE_KEYS.sideWidth); } catch {}
    studio.style.removeProperty('--side-w');
    showToast('Reset Side Lead Chat width to default');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const maxSafe = Math.max(310, Math.min(580, window.innerWidth - 540));
    lastWidth = Math.max(296, Math.min(maxSafe, Math.round(window.innerWidth - e.clientX)));
    studio.style.setProperty('--side-w', `${lastWidth}px`);
  });
  window.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      studio.classList.remove('is-resizing');
      if (lastWidth != null) {
        try { localStorage.setItem(STORAGE_KEYS.sideWidth, String(lastWidth)); } catch {}
      }
    }
  });
}

function isCompositionKey(event) {
  // Some browsers mark the final IME confirmation as a process key after
  // compositionend, when isComposing has already been cleared.
  return event.isComposing || event.keyCode === 229;
}

function isEditableTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function submitSideComposer(e) {
  const form = e.target.closest('[data-side-form]');
  if (!form) return;
  e.preventDefault();
  const id = form.dataset.sideForm;
  const inp = form.querySelector('.side-win-input');
  if (getQueueEditState(id, true)) {
    void saveQueueEditForLead(id, inp, { isSide: true });
    return;
  }
  const rawSideLead = state?.leads?.find((l) => l.id === id);
  const sideLead = typeof leadWithPendingSettings === 'function' ? leadWithPendingSettings(rawSideLead) : rawSideLead;
  if (/^\/(?:sign-in|reset-password|form-completion)(?:[\s\u2580-\u259F\u200B-\u200D\u2060\uFEFF]|$)/i.test(inp.value.trimStart())) return submitSignIn(inp, sideLead);
  if (typeof tryHandleSpeedTierCommand === 'function' && tryHandleSpeedTierCommand(sideLead, inp.value.trim())) {
    inp.value = '';
    recordDraft(inp);
    return;
  }
  const sideStreamingId = sideLead ? chatHistory(sideLead).messages.findLast((m) => m.streaming)?.id : undefined;
  return sendDraft(inp, `/api/leads/${id}/message`, {
    ...(sideLead && typeof messageSettings === 'function' ? messageSettings(sideLead) : {}),
    parallelism: sideLead?.parallelism || 'auto',
    ...(enterBusyMode === 'queue' ? { busyAction: 'queue' } : { busyAction: 'steer' }),
    ...(enterBusyMode !== 'queue' && sideStreamingId ? { expectedReplyId: sideStreamingId } : {}),
    allowAutoRoute: Boolean(state?.autoManageLeads),
  }, [id]);
}

function submitMainComposer(e) {
  e.preventDefault();
  const lead = activeLead();
  const input = $('#main-input');
  if (mainQueueEdit) {
    void saveQueueEditForLead(mainQueueEdit.leadId, input);
    return;
  }
  const text = input.value.trim();
  if (!text) return;
  closeSlashPopover();
  const slash = tryHandleSlashSubmit(text);
  if (slash) {
    // Data submissions clear their own draft only after the hub acknowledges them.
    if (slash === true) {
      input.value = '';
      recordDraft(input);
    }
    return slash;
  }
  if (!lead) return;
  userSentTurn = true;
  if (isBroadcastComposer()) return runBroadcast(input);
  return sendLeadMessage(input, lead);
}

function wireEvents() {
  $('#btn-needs-close').addEventListener('click', () => {
    needsView.showDetail(null);
    if (!$('#btn-needs').hidden) $('#btn-needs').focus();
  });
  for (const decision of ['approve', 'deny']) {
    $(`#btn-needs-${decision}`).addEventListener('click', async () => {
      const item = needsView.focused;
      if (item?.kind !== 'approval') return;
      const buttons = [$('#btn-needs-approve'), $('#btn-needs-deny')];
      buttons.forEach(button => { button.disabled = true; });
      try {
        await api(needsApprovalEndpoint(item), 'POST', { decision });
      } catch (error) {
        showToast(error.message);
      } finally {
        buttons.forEach(button => { button.disabled = false; });
      }
    });
  }
  document.addEventListener('input', (event) => {
    if (!event.target.dataset?.draftKey) return;
    if (event.target.id === 'main-input' && mainQueueEdit) return;
    if (event.target.classList?.contains('side-win-input') && sideQueueEdits.has(event.target.dataset.leadId)) return;
    recordDraft(event.target);
  });
  bindDraft($('#board-input'), 'board');
  $('#board-form').addEventListener('submit', (event) => {
    event.preventDefault();
    sendDraft($('#board-input'), '/api/board', { tag: 'SYNC' });
  });
  const savedTheme = localStorage.getItem(STORAGE_KEYS.theme);
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-te-theme', savedTheme);
    $('#btn-theme').textContent = savedTheme === 'light' ? '☀' : '☾';
  }
  wireSideResizer();

  $('#btn-theme').addEventListener('click', toggleTheme);
  $('#btn-palette').addEventListener('click', openPalette);
  $('#btn-resume-chat')?.addEventListener('click', () => { void openResumeModal(); });
  $('#add-cli-close')?.addEventListener('click', () => hideDialog('add-cli-backdrop'));
  $('#add-cli-done')?.addEventListener('click', () => hideDialog('add-cli-backdrop'));
  $('#add-cli-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'add-cli-backdrop') hideDialog('add-cli-backdrop'); });
  $('#add-cli-vendor')?.addEventListener('change', (e) => { void openAddCliModal(e.target.value || 'all'); });
  $('#add-cli-refresh')?.addEventListener('click', () => { void openAddCliModal($('#add-cli-vendor')?.value || 'all'); });
  $('#add-cli-add-all')?.addEventListener('click', () => { void addAllDiscoveredClis($('#add-cli-vendor')?.value || 'all'); });
  document.addEventListener('click', (e) => {
    const addCliBtn = e.target.closest?.('[data-open-add-cli]');
    if (addCliBtn) {
      const v = addCliBtn.getAttribute('data-open-add-cli') || 'all';
      void openAddCliModal(v, { autoAddAll: v === 'all' });
    }
  });
  $('#resume-close')?.addEventListener('click', () => hideDialog('resume-backdrop'));
  $('#resume-done')?.addEventListener('click', () => hideDialog('resume-backdrop'));
  $('#resume-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'resume-backdrop') hideDialog('resume-backdrop'); });
  $('#resume-refresh')?.addEventListener('click', async () => {
    await fetchResumeChats();
    showToast('Refreshed closed chats');
  });
  $('#resume-search')?.addEventListener('input', () => {
    resumeIdx = 0;
    renderResumeModalList();
  });
  $('#resume-search')?.addEventListener('keydown', (e) => {
    if (isCompositionKey(e)) return;
    const filtered = filterResumeChats(resumeChats, $('#resume-search')?.value || '');
    if (!filtered.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      resumeIdx = (resumeIdx + 1) % filtered.length;
      renderResumeModalList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      resumeIdx = (resumeIdx - 1 + filtered.length) % filtered.length;
      renderResumeModalList();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filtered[resumeIdx];
      if (target) void resumeArchivedChat(target, { pinToSide: e.shiftKey });
    }
  });
  $('#btn-shortcuts').addEventListener('click', openShortcutsModal);
  $('#btn-settings')?.addEventListener('click', openSettingsModal);
  $('#btn-feedback')?.addEventListener('click', () => openFeedbackModal());
  mountVaultRequests();
  document.addEventListener('teharness:vault-form-closed', () => {
    if (deferredChatRender) renderChatView(false);
    if (deferredSideRender) renderSideDock(false);
  });
  vaultPanel = bindVault({
    workspace: () => activeLead()?.workspaceId || state?.defaultWorkspaceId,
    openDialog: () => { closeAllModals(); showDialog('vault-backdrop'); },
    closeDialog: () => hideDialog('vault-backdrop'),
  });
  const openLinkedVault = () => { if (location.hash === '#vault' || location.pathname === '/vault') vaultPanel?.open(); };
  window.addEventListener('hashchange', openLinkedVault);
  fleetPanel = bindFleetPanel({
    openDialog: () => { closeAllModals(); showDialog('fleet-backdrop'); },
    closeDialog: () => hideDialog('fleet-backdrop'),
    onChanged: (data, comp) => {
      if (data?.state) applyIncomingState(data.state);
      if (!$('#settings-backdrop')?.classList.contains('hidden')) {
        renderSettingsComputersList();
        void refreshPairedComputers();
      }
      const name = comp?.label || comp?.computerId || 'Computer';
      const role = data?.policyAllowWorkers === false ? 'Viewer only (no workers)'
        : (data?.effectiveAllowWorkers === false ? 'Work computer (device work off)' : 'Work computer (workers allowed)');
      showToast(`${name} → ${role}`);
    },
  });
  const openLinkedFleet = () => { if (location.hash === '#fleet') fleetPanel?.open(); };
  window.addEventListener('hashchange', openLinkedFleet);
  openLinkedFleet();
  $('#btn-telogins').addEventListener('click', openTeloginsModal);
  $('#exec-mode-pill')?.addEventListener('click', () => setExecMode(state?.execMode === 'live-cli' ? 'preview' : 'live-cli'));
  $('#btn-fork-lead')?.addEventListener('click', (e) => forkLead(activeLead(), { pinToSide: e.shiftKey }));
  document.querySelectorAll('[data-exec-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setExecMode(btn.dataset.execMode));
  });
  $('#btn-new-workspace')?.addEventListener('click', () => openWorkspaceModal(null));
  $('#btn-new-lead').addEventListener('click', () => openSpawnModal(false));
  $('#btn-quick-spawn-side').addEventListener('click', () => openSpawnModal(true));
  $('#btn-toggle-rail').addEventListener('click', () => {
    if ($('#left-rail').classList.contains('mobile-open')) closeCompactRail();
    else openCompactRail();
  });
  $('#btn-close-rail').addEventListener('click', () => closeCompactRail());
  // Close mobile drawer if user taps outside it on center stage
  $('#center-stage')?.addEventListener('click', (e) => {
    if (window.innerWidth <= 860 && $('#left-rail')?.classList.contains('mobile-open') && !e.target.closest('#btn-toggle-rail')) {
      closeCompactRail($('#left-rail').contains(document.activeElement) ? $('#btn-toggle-rail') : null);
    }
  });

  // Replacing a pressed node makes the browser discard its click, even when
  // the same lead is under the pointer on release. Keep the native target
  // until the click or drag-away finishes, then paint the newest snapshot.
  const finishLeadListPress = (press) => {
    if (!press || press !== leadListPress) return;
    leadListPress = null;
    if (press.needsRender) renderLeftRail();
  };
  window.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    if (e.target.closest?.('#leads-list')) {
      leadListPress = { id: e.pointerId, target: e.target, needsRender: Boolean(leadListPress?.needsRender) };
    } else {
      finishLeadListPress(leadListPress);
    }
  }, true);
  window.addEventListener('pointerup', (e) => {
    const press = leadListPress;
    if (press?.id === e.pointerId) setTimeout(() => finishLeadListPress(press), 0);
  }, true);
  window.addEventListener('pointercancel', (e) => {
    if (leadListPress?.id === e.pointerId) finishLeadListPress(leadListPress);
  }, true);
  window.addEventListener('blur', () => finishLeadListPress(leadListPress));

  // Delegated Left Leads Rail Events (ZERO listener re-attachment on switch!)
  $('#leads-list')?.addEventListener('click', (e) => {
    const spawnFirst = e.target.closest('[data-spawn-first-lead]');
    if (spawnFirst) {
      e.stopPropagation();
      openSpawnModal(false);
      return;
    }
    const clearFilter = e.target.closest('[data-clear-lead-search]');
    if (clearFilter) {
      e.stopPropagation();
      leadSearchQuery = '';
      const searchInp = $('#lead-search');
      if (searchInp) { searchInp.value = ''; searchInp.focus(); }
      $('#lead-search-clear')?.classList.add('hidden');
      renderLeftRail();
      return;
    }
    const wsToggle = e.target.closest('[data-toggle-ws]');
    if (wsToggle) {
      e.stopPropagation();
      const ws = wsToggle.dataset.toggleWs;
      if (collapsedWorkspaces.has(ws)) collapsedWorkspaces.delete(ws);
      else collapsedWorkspaces.add(ws);
      saveCollapsedWorkspaces();
      renderLeftRail();
      return;
    }
    const files = e.target.closest('[data-workspace-files]');
    if (files) {
      closeFiles = openWorkspacePicker(api, showDialog, hideDialog, files.dataset.workspaceFiles);
      return;
    }
    const info = e.target.closest('[data-tesi-workspace]');
    if (info) {
      const ws = tesiWorkspaces.find(row => row.id === info.dataset.tesiWorkspace);
      if (ws) openWorkspaceModal(null, null, null, ws);
      return;
    }
    const wsEdit = e.target.closest('[data-edit-ws]');
    if (wsEdit) {
      e.stopPropagation();
      openWorkspaceModal(wsEdit.dataset.editWs || null, wsEdit.dataset.editWsPath || null, wsEdit.dataset.editWsComp || null);
      return;
    }
    const wsSpawn = e.target.closest('[data-spawn-ws]');
    if (wsSpawn) {
      e.stopPropagation();
      openSpawnModal(false, null, null, wsSpawn.dataset.spawnWsId || null);
      return;
    }
    const quickStopBtn = e.target.closest('[data-quick-stop]');
    if (quickStopBtn) {
      e.stopPropagation();
      interruptLead(quickStopBtn.dataset.quickStop);
      return;
    }
    const delBtn = e.target.closest('[data-delete-lead]');
    if (delBtn) {
      e.stopPropagation();
      deleteLead(delBtn.dataset.deleteLead);
      return;
    }
    const pinBtn = e.target.closest('[data-pin-lead]');
    if (pinBtn) {
      e.stopPropagation();
      const id = pinBtn.dataset.pinLead;
      const currentlyPinned = sideLeads().some((l) => l.id === id);
      if (currentlyPinned) selectSideLeads([], 'Unpinned Side Chat');
      else selectSideLeads([id], 'Opened in Side Chat', true);
      return;
    }
    const leadNode = e.target.closest('.lead-item');
    if (leadNode) {
      switchActiveLeadOptimistic(leadNode.dataset.leadId);
      closeCompactRail();
    }
  });
  $('#leads-list')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const leadNode = e.target.closest('.lead-item');
    if (!leadNode) return;
    e.preventDefault();
    switchActiveLeadOptimistic(leadNode.dataset.leadId);
    closeCompactRail(activeView === 'chat' ? $('#main-input') : $('.tab-btn.active'));
  });

  // Preserve active text selection when clicking Copy buttons in Main Chat or Side Chat
  const preserveSelectionOnCopyMousedown = (e) => {
    if (e.target.closest('[data-copy-code], [data-copy-msg]')) e.preventDefault();
  };
  $('#chat-stream')?.addEventListener('mousedown', preserveSelectionOnCopyMousedown);
  $('#side-chats-stack')?.addEventListener('mousedown', preserveSelectionOnCopyMousedown);

  // Delegated Main Chat Stream Events (Load Earlier, Copy Code, Copy Reply, Toggle Steps, Starter Chips)
  $('#chat-stream')?.addEventListener('click', async (e) => {
    if (e.target.closest('[data-view-queue]')) {
      const leadId = $('#chat-queue').dataset.leadId;
      const dialog = $('#queue-detail');
      const list = $('#queue-detail-items');
      const status = $('#queue-detail-status');
      const request = Symbol();
      dialog.queueRequest = request;
      list.replaceChildren();
      status.textContent = 'Loading queued messages…';
      dialog.showModal();
      try {
        const { items } = await api(`/api/leads/${encodeURIComponent(leadId)}/queue`);
        if (!dialog.open || dialog.queueRequest !== request) return;
        list.replaceChildren(...items.map((item, index) => {
          const row = document.createElement('li');
          row.className = 'queue-detail-row';
          const textSpan = document.createElement('span');
          textSpan.className = 'queue-detail-text';
          textSpan.textContent = item.displayLabel || item.text;
          const actions = document.createElement('span');
          actions.className = 'chat-queue-actions';
          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'chat-queue-edit-btn';
          editBtn.textContent = 'Edit';
          editBtn.setAttribute('aria-label', `Edit queued message ${index + 1}`);
          editBtn.addEventListener('click', () => {
            dialog.close();
            void openQueueEditForLead(leadId, { queueId: item.id, inputEl: $('#main-input') });
          });
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'chat-queue-remove';
          rmBtn.textContent = 'Remove';
          rmBtn.setAttribute('aria-label', `Remove queued message ${index + 1}`);
          rmBtn.addEventListener('click', async () => {
            rmBtn.setAttribute('aria-disabled', 'true');
            try {
              await api(`/api/leads/${encodeURIComponent(leadId)}/queue/${encodeURIComponent(item.id)}`, 'DELETE');
              row.remove();
              showToast('Queued message removed');
            } catch (err) {
              rmBtn.removeAttribute('aria-disabled');
              showToast(`Could not remove queued message · ${err.message}`);
            }
          });
          actions.append(editBtn, rmBtn);
          row.append(textSpan, actions);
          return row;
        }));
        status.textContent = items.length ? 'Queue at the time you opened it · Edit or ↑ to modify' : 'No messages waiting';
      } catch (error) {
        if (dialog.open && dialog.queueRequest === request) status.textContent = error.message;
      }
      return;
    }
    const editQueued = e.target.closest('[data-edit-queue]');
    if (editQueued) {
      const { leadId } = editQueued.closest('#chat-queue').dataset;
      const { editQueue } = editQueued.dataset;
      void openQueueEditForLead(leadId, { queueId: editQueue, inputEl: $('#main-input') });
      return;
    }
    const removeQueued = e.target.closest('[data-remove-queue]');
    if (removeQueued) {
      if (removeQueued.getAttribute('aria-disabled') === 'true') return;
      const { leadId } = removeQueued.closest('#chat-queue').dataset;
      const { removeQueue } = removeQueued.dataset;
      removeQueued.setAttribute('aria-disabled', 'true');
      try {
        await api(`/api/leads/${encodeURIComponent(leadId)}/queue/${encodeURIComponent(removeQueue)}`, 'DELETE');
        showToast('Queued message removed');
      } catch (err) {
        const message = err.code === 'queue_item_not_found' ? 'That message has left the queue'
          : err.code === 'lead_unavailable' ? 'This lead is unavailable' : err.message;
        showToast(`Could not remove queued message · ${message}`);
      } finally {
        removeQueued.removeAttribute('aria-disabled');
      }
      return;
    }
    if (e.target.closest('[data-spawn-first-lead]')) {
      openSpawnModal(false);
      return;
    }
    if (e.target.closest('[data-open-telogins]')) {
      openTeloginsModal();
      return;
    }
    const loadEarlierBtn = e.target.closest('[data-load-earlier]');
    if (loadEarlierBtn) {
      const leadId = loadEarlierBtn.dataset.loadEarlier;
      const before = Number(loadEarlierBtn.dataset.before || 0);
      if (!leadId || !before || olderMessagesInflight.has(leadId)) return;
      const lead = state?.leads?.find(entry => entry.id === leadId);
      if (!lead) return;
      const history = chatHistory(lead);
      if (history.start !== before) { renderChatView(true); return; }
      olderMessagesByLead.set(leadId, history);
      olderMessagesInflight.add(leadId);
      loadEarlierBtn.disabled = true;
      loadEarlierBtn.textContent = 'Loading earlier messages…';
      try {
        const res = await api(`/api/leads/${encodeURIComponent(leadId)}/messages?before=${before}&limit=200`, 'GET');
        if (olderMessagesByLead.get(leadId) === history && Array.isArray(res?.messages) &&
            Number.isInteger(res.start) && res.start + res.messages.length === before) {
          history.start = res.start;
          history.messages = res.messages.concat(history.messages);
          renderChatView(true);
        }
      } catch (err) {
        showToast(`Could not load earlier messages: ${err.message}`);
        loadEarlierBtn.disabled = false;
        loadEarlierBtn.textContent = `Load ${before} earlier messages`;
      } finally {
        olderMessagesInflight.delete(leadId);
      }
      return;
    }
    const copyCodeBtn = e.target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const text = resolveCodeBlockCopyText(copyCodeBtn);
      if (text == null) return;
      const ok = await copyTextToClipboard(text);
      if (ok) {
        flashCopyButton(copyCodeBtn);
        showToast('Copied code snippet to clipboard');
      } else {
        showToast('Copy failed — select and copy manually');
      }
      return;
    }
    const stepsBtn = e.target.closest('[data-toggle-steps]');
    if (stepsBtn) {
      const id = stepsBtn.dataset.toggleSteps;
      if (expandedStepMsgs.has(id)) expandedStepMsgs.delete(id);
      else expandedStepMsgs.add(id);
      renderChatView(true);
      return;
    }
    const thinkBtn = e.target.closest('[data-toggle-think]');
    if (thinkBtn) {
      const id = thinkBtn.dataset.toggleThink;
      if (expandedThinkMsgs.has(id)) expandedThinkMsgs.delete(id);
      else expandedThinkMsgs.add(id);
      renderChatView(true);
      return;
    }
    const toolsBtn = e.target.closest('[data-toggle-tools]');
    if (toolsBtn) {
      const id = toolsBtn.dataset.toggleTools;
      if (expandedToolMsgs.has(id)) expandedToolMsgs.delete(id);
      else expandedToolMsgs.add(id);
      renderChatView(true);
      return;
    }
    const toolItemBtn = e.target.closest('[data-toggle-tool-item]');
    if (toolItemBtn && !toolItemBtn.disabled) {
      const key = toolItemBtn.dataset.toggleToolItem;
      if (expandedToolItems.has(key)) expandedToolItems.delete(key);
      else expandedToolItems.add(key);
      renderChatView(true);
      return;
    }
    const openComputerBtn = e.target.closest('[data-open-computer]');
    if (openComputerBtn) {
      const cardId = openComputerBtn.dataset.openComputer;
      try {
        await openInlineComputerCard(cardId);
      } catch (err) {
        showToast(err?.message || 'Could not open Computer card');
      }
      return;
    }
    const copyMsgBtn = e.target.closest('[data-copy-msg]');
    if (copyMsgBtn) {
      const m = findMessageById(copyMsgBtn.dataset.copyMsg);
      if (m?.text) {
        const ok = await copyTextToClipboard(m.text);
        if (ok) {
          flashCopyButton(copyMsgBtn);
          showToast('Copied reply to clipboard');
        } else {
          showToast('Copy failed — select and copy manually');
        }
      }
      return;
    }
    const starterBtn = e.target.closest('[data-starter]');
    if (starterBtn) {
      $('#main-input').value = starterBtn.dataset.starter;
      recordDraft($('#main-input'));
      $('#main-input').focus();
    }
  });

  // Delegated Side Lead Chat Windows Events (ZERO listener churn on lead switch!)
  const sideStack = $('#side-chats-stack');
  sideStack?.addEventListener('click', async (e) => {
    const copyCodeBtn = e.target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const text = resolveCodeBlockCopyText(copyCodeBtn);
      if (text != null) {
        const ok = await copyTextToClipboard(text);
        if (ok) {
          flashCopyButton(copyCodeBtn);
          showToast('Copied code snippet to clipboard');
        } else {
          showToast('Copy failed — select and copy manually');
        }
      }
      return;
    }
    const openComputerBtn = e.target.closest('[data-open-computer]');
    if (openComputerBtn) {
      e.stopPropagation();
      const cardId = openComputerBtn.dataset.openComputer;
      try {
        await openInlineComputerCard(cardId);
      } catch (err) {
        showToast(err?.message || 'Could not open Computer card');
      }
      return;
    }
    const copyMsgBtn = e.target.closest('[data-copy-msg]');
    if (copyMsgBtn) {
      e.stopPropagation();
      const m = findMessageById(copyMsgBtn.dataset.copyMsg);
      if (m?.text) {
        const ok = await copyTextToClipboard(m.text);
        if (ok) {
          flashCopyButton(copyMsgBtn);
          showToast('Copied reply to clipboard');
        } else {
          showToast('Copy failed — select and copy manually');
        }
      }
      return;
    }
    const stopBtn = e.target.closest('[data-stop-side]');
    if (stopBtn) {
      e.stopPropagation();
      interruptLead(stopBtn.dataset.stopSide);
      return;
    }
    const moveBtn = e.target.closest('[data-side-move]');
    if (moveBtn) {
      e.stopPropagation();
      const id = moveBtn.dataset.sideMove;
      const dir = moveBtn.dataset.dir;
      const cur = sideLeads().map((l) => l.id);
      const idx = cur.indexOf(id);
      if (idx < 0) return;
      const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= cur.length) return;
      [cur[idx], cur[swapIdx]] = [cur[swapIdx], cur[idx]];
      selectSideLeads(cur, 'Reordered side lead panes');
      return;
    }
    const colBtn = e.target.closest('[data-collapse-side]');
    if (colBtn) {
      const id = colBtn.dataset.collapseSide;
      if (collapsedSideLeads.has(id)) collapsedSideLeads.delete(id);
      else collapsedSideLeads.add(id);
      saveCollapsedSides();
      renderSideDock(true);
      return;
    }
    const titleWrap = e.target.closest('[data-side-title-toggle]');
    if (titleWrap && collapsedSideLeads.has(titleWrap.dataset.sideTitleToggle)) {
      collapsedSideLeads.delete(titleWrap.dataset.sideTitleToggle);
      saveCollapsedSides();
      renderSideDock(true);
      return;
    }
    const modeBtn = e.target.closest('[data-side-mode]');
    if (modeBtn) {
      const target = state?.leads?.find((l) => l.id === modeBtn.dataset.sideMode);
      if (target) setComposerSettings(target, { mode: composerMode(target) === 'READ' ? 'ACT' : 'READ' });
      return;
    }
    const forkBtn = e.target.closest('[data-fork-side]');
    if (forkBtn) {
      e.stopPropagation();
      forkLead(forkBtn.dataset.forkSide, { pinToSide: e.shiftKey });
      return;
    }
    const swapBtn = e.target.closest('[data-swap-main]');
    if (swapBtn) {
      const targetId = swapBtn.dataset.swapMain;
      const prevMain = activeLead()?.id;
      const sliced = prevMain && prevMain !== targetId ? [prevMain] : [];
      const selection = { leadId: targetId, sideLeadIds: sliced, workspaceId: state.leads?.find(l => l.id === targetId)?.workspaceId };
      state.activeLeadId = targetId;
      state.sideLeadIds = sliced;
      selectedDiffIdx = 0;
      selectedWorkerKey = null;
      lastAppliedStateFp = computeStateFingerprint(state);
      renderAll();
          saveSelection(selection, 'Swapped side chat into Main Stage');
      return;
    }
    const sideQueueBtn = e.target.closest('[data-side-queue-edit]');
    if (sideQueueBtn) {
      const lid = sideQueueBtn.dataset.leadId;
      const act = sideQueueBtn.dataset.sideQueueEdit;
      const inp = sideWindowCache.get(lid)?.el?.querySelector('.side-win-input');
      if (act === 'prev') void openQueueEditForLead(lid, { delta: -1, inputEl: inp, isSide: true });
      else if (act === 'next') void openQueueEditForLead(lid, { delta: 1, inputEl: inp, isSide: true });
      else if (act === 'save') void saveQueueEditForLead(lid, inp, { isSide: true });
      else if (act === 'cancel') cancelQueueEditForLead(lid, inp, { isSide: true });
      return;
    }
    const unpinBtn = e.target.closest('[data-unpin-side]');
    if (unpinBtn) {
      selectSideLeads([], 'Unpinned Side Chat');
      return;
    }
    const win = e.target.closest('.side-chat-window');
    if (win?.dataset.sideLead) clearLeadUnreadIfNeeded(win.dataset.sideLead);
  });
  sideStack?.addEventListener('focusin', (e) => {
    const inp = e.target.closest('.side-win-input');
    if (inp?.dataset.leadId) clearLeadUnreadIfNeeded(inp.dataset.leadId);
  });
  sideStack?.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-side-model]');
    if (!sel) return;
    e.stopPropagation();
    switchLeadModelOrProvider(sel.dataset.sideModel, sel.value);
  });
  sideStack?.addEventListener('keydown', (e) => {
    const inp = e.target.closest('.side-win-input');
    if (!inp || isCompositionKey(e)) return;
    const lid = inp.dataset.leadId;
    if (!lid) return;
    const sideEd = getQueueEditState(lid, true);
    if (e.key === 'Escape' && sideEd) {
      e.preventDefault();
      e.stopPropagation();
      cancelQueueEditForLead(lid, inp, { isSide: true });
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'q') {
      e.preventDefault();
      e.stopPropagation();
      toggleEnterBusyMode();
      return;
    }
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (sideEd) {
        if ((e.key === 'ArrowUp' && isCursorOnFirstLine(inp)) || (e.key === 'ArrowDown' && isCursorOnLastLine(inp))) {
          e.preventDefault();
          void openQueueEditForLead(lid, { delta: e.key === 'ArrowUp' ? -1 : 1, inputEl: inp, isSide: true });
        }
        return;
      }
      if (e.key === 'ArrowUp' && (!inp.value || (inp.selectionStart === 0 && inp.selectionEnd === 0))) {
        const sLead = state?.leads?.find((l) => l.id === lid);
        if (sLead && (sLead.queue?.count || 0) > 0) {
          e.preventDefault();
          void openQueueEditForLead(lid, { inputEl: inp, isSide: true });
        }
      }
    }
  });
  sideStack?.addEventListener('submit', submitSideComposer);
  $('#btn-toggle-side').addEventListener('click', toggleSidePane);
  $('#btn-close-side').addEventListener('click', toggleSidePane);
  compactViewport.addEventListener('change', ({ matches }) => {
    const focused = document.activeElement;
    const rail = $('#left-rail');
    const editingSide = $('#side-dock').contains(focused);
    if (matches) desktopSideOpen = sideOpen;
    sideOpen = editingSide || (!matches && desktopSideOpen);
    renderTopBar();
    if (matches && rail.contains(focused)) openCompactRail(focused);
    if (!matches) {
      closeCompactRail(null);
      if (focused === $('#btn-toggle-rail') || focused === $('#btn-close-rail')) $('#lead-search').focus();
    }
  });
  $('#quota-card').addEventListener('click', () => switchView('offload'));
  $('#ctrl-offload-chip').addEventListener('click', () => switchView('offload'));
  $('#btn-busy-mode')?.addEventListener('click', toggleEnterBusyMode);
  updateEnterBusyModeUi();
  $('#btn-stop-lead')?.addEventListener('click', () => interruptLead(activeLead()?.id));
  $('#stage-branch')?.addEventListener('click', async () => {
    const branch = activeLead()?.branch;
    if (!branch) return;
    const ok = await copyTextToClipboard(branch);
    showToast(ok ? `Copied branch ✓ (${branch})` : 'Copy failed — select and copy manually');
  });
  const searchInp = $('#lead-search');
  const searchClear = $('#lead-search-clear');
  if (searchInp) {
    searchInp.addEventListener('input', () => {
      leadSearchQuery = searchInp.value || '';
      searchClear?.classList.toggle('hidden', !leadSearchQuery.trim());
      renderLeftRail();
    });
  }
  searchClear?.addEventListener('click', () => {
    leadSearchQuery = '';
    if (searchInp) {
      searchInp.value = '';
      searchInp.focus();
    }
    searchClear.classList.add('hidden');
    renderLeftRail();
  });


  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('#side-tab-chats').addEventListener('click', () => { sideSubTab = 'chats'; renderSideDock(); });
  $('#side-tab-board').addEventListener('click', () => { sideSubTab = 'board'; renderSideDock(); });
  $('#pin-lead-select').addEventListener('change', (e) => {
    const id = e.target.value;
    if (!id) return;
    selectSideLeads([id], 'Opened in Side Chat', true);
  });

  document.querySelectorAll('.mini-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const lead = activeLead();
      if (lead) setComposerSettings(lead, { mode: btn.dataset.mode });
    });
  });
  const stepEffort = (delta) => {
    const lead = leadWithPendingSettings(activeLead());
    if (!lead) return;
    const allowed = getLeadEfforts(lead);
    if (!allowed.length) return;
    const curIdx = allowed.indexOf(messageSettings(lead).effort);
    const startIdx = curIdx >= 0 ? curIdx : 0;
    const nextEffort = allowed[(startIdx + delta + allowed.length) % allowed.length];
    setLeadEffort(lead, nextEffort);
  };
  const stepSpeedTier = (delta) => {
    const lead = leadWithPendingSettings(activeLead());
    if (!lead) return;
    const mInfo = resolveLeadModel(lead);
    const supported = Array.isArray(mInfo.speeds) ? mInfo.speeds : [];
    if (!supported.length) return;
    const opts = ['standard', ...supported];
    const cur = messageSettings(lead).speedTier;
    const next = opts[(opts.indexOf(cur) + delta + opts.length) % opts.length];
    setLeadSpeedTier(lead, next);
  };
  $('#btn-effort-prev')?.addEventListener('click', () => stepEffort(-1));
  $('#btn-effort-next')?.addEventListener('click', () => stepEffort(1));
  $('#btn-parallel-prev')?.addEventListener('click', () => stepFleetSelection(-1));
  $('#btn-parallel-next')?.addEventListener('click', () => stepFleetSelection(1));
  $('#btn-teci-nodes-prev')?.addEventListener('click', () => stepTeciNodesWeb(-1));
  $('#btn-teci-nodes-next')?.addEventListener('click', () => stepTeciNodesWeb(1));
  $('#teci-nodes-display')?.addEventListener('click', () => {
    if (!isTeciApiActiveWeb()) switchView('offload');
    else stepTeciNodesWeb(1, true);
  });
  $('#btn-tier-prev')?.addEventListener('click', () => stepSpeedTier(-1));
  $('#btn-tier-next')?.addEventListener('click', () => stepSpeedTier(1));
  $('#ctrl-effort').addEventListener('change', (e) => {
    const lead = leadWithPendingSettings(activeLead());
    if (lead) setLeadEffort(lead, e.target.value);
  });
  $('#ctrl-parallel')?.addEventListener('change', e => setFleetSelection(e.target.value));
  $('#ctrl-speed-tier')?.addEventListener('change', (e) => {
    const lead = leadWithPendingSettings(activeLead());
    if (lead) setLeadSpeedTier(lead, e.target.value);
  });
  $('#ctrl-model')?.addEventListener('change', (e) => {
    const lead = activeLead();
    if (!lead) return;
    switchLeadModelOrProvider(lead.id, e.target.value);
  });

  $('#main-input').addEventListener('input', (e) => {
    recordDraft(e.target);
    if (isBroadcastComposer()) updateBroadcastUi();
    pauseCollectiveFieldForInteraction(500);
    updateSlashPopover();
  });
  $('#main-input').addEventListener('keydown', (e) => {
    if (isCompositionKey(e)) return;
    pauseCollectiveFieldForInteraction(500);
    const input = e.currentTarget;
    if (e.key === 'Escape' && mainQueueEdit) {
      e.preventDefault();
      e.stopPropagation();
      cancelQueueEditForLead(mainQueueEdit.leadId, input);
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'q') {
      e.preventDefault();
      e.stopPropagation();
      toggleEnterBusyMode();
      return;
    }
    if (!mainQueueEdit && slashOpen && slashMatches.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashIdx = (slashIdx + 1) % slashMatches.length;
        renderSlashPopover();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashIdx = (slashIdx - 1 + slashMatches.length) % slashMatches.length;
        renderSlashPopover();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSlashPopover();
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        executeSlashSelection(slashIdx, true);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        executeSlashSelection(slashIdx, false);
        return;
      }
    }
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (mainQueueEdit) {
        if ((e.key === 'ArrowUp' && isCursorOnFirstLine(input)) || (e.key === 'ArrowDown' && isCursorOnLastLine(input))) {
          e.preventDefault();
          void openQueueEditForLead(mainQueueEdit.leadId, { delta: e.key === 'ArrowUp' ? -1 : 1, inputEl: input });
        }
        return;
      }
      if (e.key === 'ArrowUp' && (!input.value || (input.selectionStart === 0 && input.selectionEnd === 0))) {
        const lead = activeLead();
        if (lead && (lead.queue?.count || 0) > 0) {
          e.preventDefault();
          void openQueueEditForLead(lead.id, { inputEl: input });
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('#main-composer').requestSubmit();
    }
  });
  $('#main-composer').addEventListener('submit', submitMainComposer);

  // Spawn Modal
  $('#modal-close').addEventListener('click', () => hideDialog('modal-backdrop'));
  $('#spawn-cancel').addEventListener('click', () => hideDialog('modal-backdrop'));
  $('#modal-backdrop').addEventListener('click', (e) => { if (e.target.id === 'modal-backdrop') hideDialog('modal-backdrop'); });
  $('#palette-backdrop').addEventListener('click', (e) => { if (e.target.id === 'palette-backdrop') hideDialog('palette-backdrop'); });

  $('#chat-stream')?.addEventListener('scroll', () => pauseCollectiveFieldForInteraction(350), { passive: true });
  $('#leads-list')?.addEventListener('scroll', () => pauseCollectiveFieldForInteraction(350), { passive: true });
  $('#chat-queue-edit')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-queue-edit-action]');
    if (!btn || !mainQueueEdit) return;
    const act = btn.dataset.queueEditAction;
    const inp = $('#main-input');
    if (act === 'prev') void openQueueEditForLead(mainQueueEdit.leadId, { delta: -1, inputEl: inp });
    else if (act === 'next') void openQueueEditForLead(mainQueueEdit.leadId, { delta: 1, inputEl: inp });
    else if (act === 'save') void saveQueueEditForLead(mainQueueEdit.leadId, inp);
    else if (act === 'cancel') cancelQueueEditForLead(mainQueueEdit.leadId, inp);
  });
  $('#chat-goal-loop')?.addEventListener('click', (e) => {
    const goalBtn = e.target.closest('[data-goal-action]');
    const loopBtn = e.target.closest('[data-loop-action]');
    const schedBtn = e.target.closest('[data-scheduler-action]');
    const leadId = $('#chat-goal-loop')?.dataset.leadId;
    if (!leadId) return;
    if (goalBtn) {
      const action = goalBtn.dataset.goalAction;
      api(`/api/leads/${leadId}/goal`, 'POST', { action })
        .then((res) => {
          if (res?.message) showToast(res.message);
          if (res?.state) applyState(res.state);
        })
        .catch((err) => showToast(err.message));
    } else if (loopBtn) {
      const action = loopBtn.dataset.loopAction;
      api(`/api/leads/${leadId}/loop`, 'POST', { action })
        .then((res) => {
          if (res?.message) showToast(res.message);
          if (res?.state) applyState(res.state);
        })
        .catch((err) => showToast(err.message));
    } else if (schedBtn) {
      const action = schedBtn.dataset.schedulerAction;
      api(`/api/leads/${leadId}/scheduler`, 'POST', { action })
        .then((res) => {
          if (res?.message) showToast(res.message);
          if (res?.state) applyState(res.state);
        })
        .catch((err) => showToast(err.message));
    }
  });

  // TELogins Modal
  $('#telogins-close').addEventListener('click', () => hideDialog('telogins-backdrop'));
  $('#telogins-done').addEventListener('click', () => hideDialog('telogins-backdrop'));
  $('#telogins-backdrop').addEventListener('click', (e) => { if (e.target.id === 'telogins-backdrop') hideDialog('telogins-backdrop'); });
  $('#telogins-refresh').addEventListener('click', async () => {
    await fetchTelogins(true);
    showToast('Refreshed local CLI detection');
  });
  $('#telogins-probe-sync')?.addEventListener('click', async () => {
    try { const res = await api('/api/telogins', 'POST', { action: 'probe_sync' }); teloginsData = normalizeTeloginsPayload(res); renderTeloginsModal(); showToast('TELogins probe/sync complete'); }
    catch (err) { showToast(err.message); }
  });
  $('#telogins-enroll-form')?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget; const fields = Object.fromEntries(new FormData(form));
    fields.action = 'enroll_profile'; fields.lastResort = fields.lastResort === 'on'; fields.creditsAllowed = fields.creditsAllowed === 'on';
    try { const res = await api('/api/telogins', 'POST', fields); teloginsData = normalizeTeloginsPayload(res); renderTeloginsModal(); form.reset(); showToast('Isolated CLI profile enrolled'); }
    catch (err) { showToast(err.message); }
  });
  document.querySelectorAll('#telogins-filter-bar [data-tl-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      teloginsFilter = btn.dataset.tlFilter || 'all';
      renderTeloginsModal();
      if (teloginsFilter === 'custom') {
        $('#custom-provider-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  });
  document.querySelectorAll('#telogins-filter-bar [data-tl-window]').forEach((btn) => {
    btn.addEventListener('click', () => {
      teloginsUsageWindow = btn.dataset.tlWindow === '5h' ? '5h' : '7d';
      try { localStorage.setItem(STORAGE_KEYS.usageWindow, teloginsUsageWindow); } catch { /* private mode */ }
      renderTeloginsModal();
    });
  });
  $('#telogins-search')?.addEventListener('input', (e) => {
    teloginsSearch = e.target.value || '';
    renderTeloginsModal();
  });
  // Optional BYO Local / Ollama URL
  $('#byo-local-toggle')?.addEventListener('change', async (e) => {
    const enabled = Boolean(e.target.checked);
    const url = $('#byo-local-url')?.value.trim() || '';
    const model = $('#byo-local-model')?.value.trim() || '';
    if (enabled && !url) {
      e.target.checked = false;
      $('#byo-local-url')?.focus();
      showToast('Enter a BYO Local / Ollama URL before enabling');
      return;
    }
    try {
      const res = await api('/api/telogins', 'POST', { action: 'set_byo_local', enabled, url, model });
      teloginsData = normalizeTeloginsPayload(res);
      renderTeloginsModal();
      showToast(enabled ? 'BYO Local / Ollama enabled' : 'BYO Local / Ollama disabled');
    } catch (err) {
      e.target.checked = !enabled;
      renderTeloginsModal();
      showToast(`BYO Local: ${err.message}`);
    }
  });
  $('#byo-local-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('#byo-local-url')?.value.trim() || '';
    const model = $('#byo-local-model')?.value.trim() || '';
    const enabled = Boolean(url && $('#byo-local-toggle')?.checked);
    try {
      const res = await api('/api/telogins', 'POST', { action: 'set_byo_local', enabled, url, model });
      teloginsData = normalizeTeloginsPayload(res);
      renderTeloginsModal();
      showToast(url ? 'Saved BYO Local / Ollama settings' : 'Cleared BYO Local URL');
    } catch (err) {
      showToast(`BYO Local: ${err.message}`);
    }
  });
  $('#btn-test-byo-local')?.addEventListener('click', async () => {
    const url = $('#byo-local-url')?.value.trim() || teloginsData?.byoLocal?.url || '';
    const model = $('#byo-local-model')?.value.trim() || teloginsData?.byoLocal?.model || '';
    if (!url) {
      $('#byo-local-url')?.focus();
      showToast('Enter a BYO Local / Ollama URL to test');
      return;
    }
    try {
      const res = await api('/api/byo-local/health', 'POST', { url, model });
      await fetchTelogins(false);
      showToast(res.ok ? `BYO Local reachable (${res.probe?.latencyMs ?? '?'}ms)` : `BYO Local unreachable (${res.probe?.reason || 'offline'})`);
    } catch (err) {
      showToast(`BYO Local test: ${err.message}`);
    }
  });

  // Opt-In Free TECI API ($0 Research Preview)
  $('#teci-api-optin-toggle')?.addEventListener('change', async (e) => {
    const enabled = Boolean(e.target.checked);
    const inputUrl = $('#telogins-api-url')?.value.trim() || '';
    const suggested = teloginsData?.suggestedUrl || 'https://toolsenabled.ai/api/v1/teci';
    const url = enabled ? (inputUrl || suggested) : inputUrl;
    try {
      const res = await api('/api/telogins', 'POST', { action: 'set_teci_api', enabled, url, apiUrl: url });
      teloginsData = normalizeTeloginsPayload(res);
      renderTeloginsModal();
      const needsKey = enabled && !teloginsData?.keyConfigured && /toolsenabled\.ai/i.test(String(url || ''));
      if (needsKey) {
        $('#telogins-api-key')?.focus();
      }
      showToast(
        needsKey
          ? 'TECI API enabled (0n until key set) — generate your free key at toolsenabled.ai/account/#teci-api'
          : (enabled ? 'Opt-In TECI API enabled' : 'Opt-In TECI API disabled — Direct CLIs (Hosted TECI Off)'),
      );
    } catch (err) {
      if (teloginsData) { teloginsData.teciApiEnabled = enabled; teloginsData.endpoint = url; }
      renderTeloginsModal();
      showToast(`Opt-In TECI API: ${err.message}`);
    }
  });
  $('#telogins-url-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('#telogins-api-url')?.value.trim() || '';
    const enabled = Boolean($('#teci-api-optin-toggle')?.checked);
    try {
      const res = await api('/api/telogins', 'POST', { action: 'set_teci_api', enabled, url, apiUrl: url });
      teloginsData = normalizeTeloginsPayload(res);
      renderTeloginsModal();
      showToast(url ? 'Saved Opt-In TECI API URL' : 'Cleared TECI API URL');
    } catch (err) {
      showToast(`Could not save URL: ${err.message}`);
    }
  });
  $('#btn-test-teci-api')?.addEventListener('click', async () => {
    const url = $('#telogins-api-url')?.value.trim() || teloginsData?.suggestedUrl || 'https://toolsenabled.ai/api/v1/teci';
    try {
      const res = await api('/api/teci-api/health', 'POST', { url });
      await fetchTelogins(false);
      showToast(res.ok
        ? `TECI API healthy (${res.probe?.backendMode || 'live'}, ${res.probe?.latencyMs ?? '?'}ms)`
        : `TECI API health failed (${res.probe?.reason || 'unreachable'})`);
    } catch (err) {
      showToast(`TECI API health check: ${err.message}`);
    }
  });
  $('#telogins-key-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = $('#telogins-api-key');
    const rawKey = inp.value.trim();
    if (!rawKey) {
      showToast('Paste your free TECI API key from toolsenabled.ai/account/#teci-api');
      return;
    }
    inp.value = '';
    try {
      const res = await api('/api/telogins', 'POST', { action: 'set_api_key', teciApiKey: rawKey });
      teloginsData = normalizeTeloginsPayload(res);
      renderTeloginsModal();
      showToast('Saved TECI API key locally (masked on read)');
    } catch (err) {
      showToast(`Could not save key: ${err.message}`);
    }
  });
  $('#btn-clear-teci-key').addEventListener('click', async () => {
    try {
      const res = await api('/api/telogins', 'POST', { action: 'clear_api_key' });
      teloginsData = normalizeTeloginsPayload(res);
      renderTeloginsModal();
      showToast('Cleared local TECI API key');
    } catch (err) {
      showToast(`Could not clear key: ${err.message}`);
    }
  });

  // Opt-In TEHarness Connect ($8/mo managed encrypted relay / self-hosted free)
  $('#connect-optin-toggle')?.addEventListener('change', async (e) => {
    const enabled = Boolean(e.target.checked);
    const mode = $('#connect-mode-select')?.value || 'self-hosted';
    const relayUrl = $('#connect-relay-url')?.value.trim() || '';
    try {
      const res = await api('/api/connect', 'POST', { enabled, mode, relayUrl });
      teloginsData = normalizeTeloginsPayload(res.state || res);
      renderTeloginsModal();
      showToast(enabled ? `TEHarness Connect enabled (${mode})` : 'TEHarness Connect disabled');
    } catch (err) {
      if (teloginsData) teloginsData.connect = { ...(teloginsData.connect || {}), enabled, mode, relayUrl };
      renderTeloginsModal();
      showToast(`Connect: ${err.message}`);
    }
  });
  $('#connect-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const enabled = Boolean($('#connect-optin-toggle')?.checked);
    const mode = $('#connect-mode-select')?.value || 'self-hosted';
    const relayUrl = $('#connect-relay-url')?.value.trim() || '';
    try {
      const res = await api('/api/connect', 'POST', { enabled, mode, relayUrl });
      teloginsData = normalizeTeloginsPayload(res.state || res);
      renderTeloginsModal();
      showToast('Saved TEHarness Connect settings');
    } catch (err) {
      showToast(`Connect save: ${err.message}`);
    }
  });

  // Add Any API Key / Any Custom CLI controls inside TELogins modal
  document.querySelectorAll('[data-custom-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      customProviderTab = btn.dataset.customTab === 'cli' ? 'cli' : 'api';
      renderTeloginsModal();
    });
  });
  $('#custom-api-preset')?.addEventListener('change', (e) => {
    const preset = CUSTOM_API_PRESETS[e.target.value] || CUSTOM_API_PRESETS.custom;
    const urlInp = $('#custom-api-url');
    const modInp = $('#custom-api-model');
    const lblInp = $('#custom-api-label');
    if (urlInp) {
      urlInp.value = preset.baseUrl;
      urlInp.placeholder = preset.baseUrl || 'https://api.example.com/v1';
    }
    if (modInp) {
      modInp.placeholder = preset.model || 'model-id';
      if (!modInp.value.trim() && preset.model) modInp.value = preset.model;
    }
    if (lblInp && !lblInp.value.trim() && preset.label && e.target.value !== 'custom') {
      lblInp.placeholder = `Label (e.g. ${preset.label})`;
    }
  });
  $('#custom-api-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const presetKey = $('#custom-api-preset')?.value || 'openai';
    const preset = CUSTOM_API_PRESETS[presetKey] || CUSTOM_API_PRESETS.custom;
    const label = $('#custom-api-label')?.value.trim() || preset.label || 'Custom API';
    const baseUrl = $('#custom-api-url')?.value.trim() || '';
    const model = $('#custom-api-model')?.value.trim() || '';
    const apiKey = $('#custom-api-key')?.value.trim() || '';
    if (!baseUrl || !model) {
      showToast('Enter Base URL and Model ID');
      return;
    }
    try {
      const res = await api('/api/telogins', 'POST', {
        action: 'add_custom_provider',
        kind: 'api-key',
        preset: presetKey,
        protocol: preset.protocol || 'openai',
        label,
        baseUrl,
        model,
        apiKey: apiKey || undefined,
        enabled: true,
      });
      teloginsData = normalizeTeloginsPayload(res);
      if ($('#custom-api-label')) $('#custom-api-label').value = '';
      if ($('#custom-api-model')) $('#custom-api-model').value = '';
      if ($('#custom-api-key')) $('#custom-api-key').value = '';
      renderTeloginsModal();
      renderTopBar();
      renderSideDock();
      showToast(`Added ${label} (${model})`);
    } catch (err) {
      showToast(`Could not add API provider: ${err.message}`);
    }
  });
  $('#custom-cli-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const label = $('#custom-cli-label')?.value.trim() || '';
    const command = $('#custom-cli-cmd')?.value.trim() || '';
    const argsRaw = $('#custom-cli-args')?.value.trim() || '';
    const envVarName = $('#custom-cli-env')?.value.trim() || '';
    const apiKey = $('#custom-cli-key')?.value.trim() || '';
    if (!label || !command) {
      showToast('Enter Label and Executable Command');
      return;
    }
    const argsTemplate = argsRaw ? argsRaw.split(/\s+/).filter(Boolean) : [];
    try {
      const res = await api('/api/telogins', 'POST', {
        action: 'add_custom_provider',
        kind: 'custom-cli',
        label,
        command,
        argsTemplate,
        envVarName: envVarName || undefined,
        apiKey: apiKey || undefined,
        enabled: true,
      });
      teloginsData = normalizeTeloginsPayload(res);
      if ($('#custom-cli-label')) $('#custom-cli-label').value = '';
      if ($('#custom-cli-cmd')) $('#custom-cli-cmd').value = '';
      if ($('#custom-cli-args')) $('#custom-cli-args').value = '';
      if ($('#custom-cli-env')) $('#custom-cli-env').value = '';
      if ($('#custom-cli-key')) $('#custom-cli-key').value = '';
      renderTeloginsModal();
      renderTopBar();
      renderSideDock();
      showToast(`Added custom CLI ${label} (${command})`);
    } catch (err) {
      showToast(`Could not add custom CLI: ${err.message}`);
    }
  });

  // Shortcuts Modal
  $('#shortcuts-close').addEventListener('click', () => hideDialog('shortcuts-backdrop'));
  $('#shortcuts-done').addEventListener('click', () => hideDialog('shortcuts-backdrop'));
  $('#shortcuts-backdrop').addEventListener('click', (e) => { if (e.target.id === 'shortcuts-backdrop') hideDialog('shortcuts-backdrop'); });

  // Unified Workspace Modal (+ Workspace / Edit Allowed Worker Computers / Remove from UI)
  $('#workspace-close')?.addEventListener('click', () => hideDialog('workspace-backdrop'));
  $('#ws-cancel')?.addEventListener('click', () => hideDialog('workspace-backdrop'));
  $('#workspace-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'workspace-backdrop') hideDialog('workspace-backdrop'); });

  // Workspace Isolation Modal (/isolation)
  $('#isolation-close')?.addEventListener('click', () => hideDialog('isolation-backdrop'));
  $('#iso-cancel')?.addEventListener('click', () => hideDialog('isolation-backdrop'));
  $('#isolation-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'isolation-backdrop') hideDialog('isolation-backdrop'); });
  $('#iso-workspace')?.addEventListener('change', (e) => {
    const wsId = e.target?.value;
    if (wsId) void loadIsolationModalForWorkspace(wsId).catch((err) => showToast(err.message));
  });
  $('#iso-telogins-mode')?.addEventListener('change', (e) => {
    $('#iso-accounts-wrap')?.classList.toggle('hidden', e.target?.value !== 'workspace');
  });
  $('#isolation-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const wsId = $('#iso-workspace')?.value;
    if (!wsId) return;
    const teloginsMode = $('#iso-telogins-mode')?.value || 'all';
    const teloginsAccounts = Array.from(document.querySelectorAll('#iso-accounts-list .iso-account-cb:checked')).map((el) => el.value);
    try {
      const res = await api(`/api/workspaces/${encodeURIComponent(wsId)}/isolation`, 'PATCH', {
        knowledgeMode: $('#iso-knowledge-mode')?.value || 'host',
        tevaultMode: $('#iso-tevault-mode')?.value || 'host',
        teloginsMode,
        teloginsAccounts,
        encryptionMode: $('#iso-encryption-mode')?.value || 'standard',
        passkeySharing: $('#iso-passkey-sharing')?.value || 'inherit',
      });
      hideDialog('isolation-backdrop');
      if (res?.state) applyState(res.state);
      showToast(`Saved: ${formatIsolationSummaryText(res?.workspaceName || wsId, res?.isolation)}`);
    } catch (err) {
      showToast(`Could not save workspace isolation: ${err.message}`);
    }
  });
  $('#btn-remove-workspace')?.addEventListener('click', async () => {
    const id = $('#btn-remove-workspace')?.dataset.wsId || $('#ws-id')?.value.trim();
    if (!id) return;
    try {
      await api('/api/workspaces', 'POST', { action: 'remove', id });
      hideDialog('workspace-backdrop');
      renderCache.leads = '';
      renderLeftRail();
      if (activeView === 'workers') renderWorkersView(true);
      showToast('Removed folder from UI (files on disk untouched)');
    } catch (err) {
      showToast(`Could not remove folder: ${err.message}`);
    }
  });
  $('#ws-default-provider')?.addEventListener('change', (e) => {
    populateWorkspaceModelSelect(e.target.value, null);
  });
  $('#workspace-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('#btn-save-workspace').classList.contains('hidden')) return;
    const id = $('#ws-id')?.value.trim() || undefined;
    const name = $('#ws-name')?.value.trim() || '';
    const computerId = $('#ws-computer')?.value || null;
    const path = $('#ws-path')?.value.trim() || '';
    const defaultProvider = $('#ws-default-provider')?.value || 'antigravity';
    const defaultModel = $('#ws-default-model')?.value || undefined;
    const knowledgeMode = $('#ws-knowledge-mode')?.value || undefined;
    const knowledgeSyncProjects = ($('#ws-knowledge-sync-projects')?.value || '')
      .split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const vaultSelect = $('#ws-vault-scope');
    const rawVaultUi = vaultSelect && !vaultSelect.disabled ? vaultSelect.value : null;
    const vaultScope = rawVaultUi === 'off' ? 'off' : (rawVaultUi === 'workspace' ? 'workspace' : (rawVaultUi === 'user' ? 'shared' : undefined));
    const isolatedVault = vaultSelect && !vaultSelect.disabled && vaultSelect.value !== vaultSelect.dataset.savedScope
      ? vaultSelect.value === 'workspace' : undefined;
    const isolationMode = $('#ws-isolation-mode')?.value || undefined;
    const computerCardIsolation = $('#ws-computer-card-isolation')?.value || undefined;
    const folderAccess = $('#ws-folder-access')?.value || undefined;
    const crossComputerAccess = $('#ws-cross-computer-access')?.value || undefined;
    const boardSharing = $('#ws-board-sharing')?.value || undefined;
    const hostMcps = boardSharing;
    const passkeySharing = $('#ws-passkey-sharing')?.value || 'inherit';
    const computers = Array.from(workspaceAttachments, ([computerId, allowWorkers]) => ({computerId, allowWorkers}));
    if (!name) return showToast('Enter a workspace name');
    try {
      await api('/api/workspaces', 'POST', {
        action: 'upsert',
        id,
        name,
        computerId,
        ...($('#ws-folder-mode').value === 'keep' ? {} : (
          computerId && computerId !== 'local' && $('#ws-folder-mode').value === 'existing'
            ? { path }
            : { folderAction: {mode: $('#ws-folder-mode').value, computerId, path} }
        )),
        defaultProvider,
        defaultModel,
        knowledgeMode,
        knowledgeSyncProjects,
        vaultScope,
        isolatedVault,
        isolationMode,
        computerCardIsolation,
        folderAccess,
        crossComputerAccess,
        boardSharing,
        hostMcps,
        passkeySharing,
        computers,
      });
      hideDialog('workspace-backdrop');
      renderLeftRail();
      if (activeView === 'workers') renderWorkersView(true);
      if ($('#settings-backdrop')?.classList.contains('hidden') === false) void refreshPasskeySharingCard();
      showToast(`Saved workspace "${name}" (${computers.length} attached computer${computers.length === 1 ? '' : 's'})`);
    } catch (err) {
      showToast(`Workspace save failed: ${err.message}`);
    }
  });

  // Settings & Connected Computers Modal (Alt+,)
  $('#settings-open-ssh-hosts')?.addEventListener('click', () => {
    showSshHostSettings(true);
    $('#settings-back-from-ssh').focus();
  });
  $('#settings-back-from-ssh')?.addEventListener('click', () => {
    showSshHostSettings(false);
    $('#settings-open-ssh-hosts').focus();
  });
  $('#settings-close')?.addEventListener('click', () => hideDialog('settings-backdrop'));
  $('#settings-done')?.addEventListener('click', () => hideDialog('settings-backdrop'));
  $('#settings-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'settings-backdrop') hideDialog('settings-backdrop'); });
  $('#refresh-paired')?.addEventListener('click', refreshPairedComputers);
  $('#refresh-passkey-sharing')?.addEventListener('click', () => { void refreshPasskeySharingCard({ force: true }); });
  $('#passkey-master-toggle')?.addEventListener('click', async () => {
    const btn = $('#passkey-master-toggle');
    const cur = btn ? btn.getAttribute('aria-pressed') === 'true' : Boolean(state?.passkeySharing?.enabled);
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/passkey-sharing', 'POST', { action: 'set-enabled', enabled: !cur });
      passkeySharingReqSeq += 1;
      if (res?.state) applyIncomingState(res.state);
      if (res?.passkeySharing) renderPasskeySharingCardData(res.passkeySharing);
      else void refreshPasskeySharingCard({ force: true });
      showToast(`Passkey sharing → ${!cur ? 'ON' : 'OFF'}`);
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(`Could not toggle passkey sharing: ${err.message}`);
    }
  });
  $('#passkey-scope-select')?.addEventListener('change', async (e) => {
    const scopeMode = e.target.value === 'workspaces' ? 'workspaces' : 'computers';
    try {
      const res = await api('/api/passkey-sharing', 'POST', { action: 'set-scope-mode', scopeMode });
      passkeySharingReqSeq += 1;
      if (res?.state) applyIncomingState(res.state);
      if (res?.passkeySharing) renderPasskeySharingCardData(res.passkeySharing);
      else void refreshPasskeySharingCard({ force: true });
      showToast(`Passkey scope → ${scopeMode === 'workspaces' ? 'Per workspace' : 'Per computer'}`);
    } catch (err) {
      showToast(`Could not update passkey scope: ${err.message}`);
    }
  });
  $('#passkey-source-select')?.addEventListener('change', async (e) => {
    const src = e.target.value || 'auto';
    try {
      const res = await api('/api/passkey-sharing', 'POST', { action: 'set-source', sourceComputerId: src });
      passkeySharingReqSeq += 1;
      if (res?.state) applyIncomingState(res.state);
      if (res?.passkeySharing) renderPasskeySharingCardData(res.passkeySharing);
      else void refreshPasskeySharingCard({ force: true });
      showToast(`Passkey source → ${src}`);
    } catch (err) {
      showToast(`Could not update passkey source: ${err.message}`);
    }
  });
  $('#connect-this-computer')?.addEventListener('click', () => { void connectThisComputer(); });
  $('#view-connected-computers')?.addEventListener('click', () => {
    void openSettingsModal();
    $('#paired-computers')?.scrollIntoView({ block: 'start' });
    $('#refresh-paired')?.focus({ preventScroll: true });
  });
  window.addEventListener('focus', () => {
    if ($('#settings-backdrop')?.classList.contains('hidden') === false) void refreshPairedComputers();
  });
  $('#settings-open-feedback')?.addEventListener('click', () => openFeedbackModal());
  document.querySelectorAll('[data-set-exec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      settingsEdits?.add('execMode');
      settingsExecModeDraft = btn.dataset.setExec === 'live-cli' ? 'live-cli' : 'preview';
      syncSettingsExecButtons();
    });
  });
  $('#settings-form')?.addEventListener('input', (e) => settingsEdits?.add(e.target.id));
  // Presets fill the field; Custom focuses it. Typing in the field moves the preset to match.
  const bindPreset = (presetId, fieldId, presetFor, fill) => {
    const preset = $(presetId);
    const field = $(fieldId);
    preset?.addEventListener('change', () => {
      settingsEdits?.add(field.id);
      if (preset.value === 'custom') { field.focus(); field.select?.(); return; }
      field.value = fill(preset.value);
    });
    field?.addEventListener('input', () => { if (preset) preset.value = presetFor(field.value); });
  };
  bindPreset('#set-turn-timeout-preset', '#set-turn-timeout', turnLimitPresetFor,
    (v) => (v === 'unlimited' ? 'unlimited' : formatTurnLimitValue(v)));
  bindPreset('#set-turn-continuations-preset', '#set-turn-continuations', continuationsPresetFor, (v) => v);
  $('#settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const timeoutText = String($('#set-turn-timeout')?.value ?? '').trim();
    const turnTimeoutSec = /^\d+$/.test(timeoutText) ? Number(timeoutText) : (timeoutText || '30m');
    const contText = String($('#set-turn-continuations')?.value ?? '').trim();
    const maxTurnTimeoutContinuations = /^\d+$/.test(contText) ? Number(contText) : (contText || 2);
    const actPermission = $('#set-act-permission')?.value || 'accept-edits';
    const offloadMode = $('#set-offload-policy')?.value || 'auto';
    const parseFleetField = (sel, fallback) => {
      const raw = String($(sel)?.value ?? '').trim();
      if (!raw) return fallback;
      return /^\d+$/.test(raw) ? Number(raw) : raw.toLowerCase();
    };
    const fleetLimits = {
      normal: parseFleetField('#set-fleet-normal', 'f(x)'),
      extra: parseFleetField('#set-fleet-extra', 'f(x)'),
      max: parseFleetField('#set-fleet-max', 'f(x)'),
    };
    const teciNodesRaw = Number($('#set-teci-nodes')?.value);
    const teciNodes = Number.isSafeInteger(teciNodesRaw) && teciNodesRaw >= 1 && teciNodesRaw <= 256 ? teciNodesRaw : undefined;
    const microVmMode = $('#set-microvm-mode')?.value === 'on';
    try {
      const saved = await api('/api/settings', 'POST', {
        execMode: settingsExecModeDraft,
        turnTimeoutSec,
        maxTurnTimeoutContinuations,
        actPermission,
        offloadMode,
        offloadPolicy: offloadMode,
        fleetLimits,
        automaticComputeManagement: $('#set-auto-compute')?.value !== 'off',
        ...(teciNodes !== undefined ? { teciNodes } : {}),
        microVmMode,
      });
      const savedSec = saved?.state?.turnTimeoutSec ?? turnTimeoutSec;
      const savedCont = saved?.state?.doctor?.policy?.maxTurnTimeoutContinuations ?? maxTurnTimeoutContinuations;
      const limitText = formatTurnLimitValue(savedSec) === 'unlimited' ? 'no time limit' : `${formatTurnLimitValue(savedSec)} limit`;
      showToast(`Settings saved (${settingsExecModeDraft === 'live-cli' ? 'Live CLI' : 'Preview'} · ${limitText} · ${savedCont} auto-continue)`);
    } catch (err) {
      showToast(`Settings save failed: ${err.message}`);
    }
  });
  $('#add-computer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submit = $('#btn-add-computer');
    if (submit.disabled) return;
    const fields = [$('#comp-name'), $('#comp-host'), $('#comp-user')];
    const draft = fields.map(field => field.value);
    const [name, host, user] = draft.map(value => value.trim());
    if (!name || !host) {
      showToast('Enter Computer Name and Host / SSH alias');
      return;
    }
    const sshTarget = (user && !host.includes('@')) ? `${user}@${host}` : host;
    submit.disabled = true;
    try {
      const saved = await api('/api/computers', 'POST', { action: 'upsert', name, sshTarget, probe: true });
      if (fields.every((field, index) => field.value === draft[index])) {
        for (const field of fields) field.value = '';
      }
      renderSettingsComputersList();
      showToast(saved.probeError
        ? `Saved computer "${name}". Its connection check could not be completed.${saved.probeError.message ? ' ' + saved.probeError.message : ''}`
        : `Added computer "${name}" (${sshTarget})`);
    } catch (err) {
      showToast(`Add computer failed: ${err.message}`);
    } finally {
      submit.disabled = false;
    }
  });

  // Anonymous Feedback Modal (D85)
  $('#feedback-close')?.addEventListener('click', () => hideDialog('feedback-backdrop'));
  $('#feedback-cancel')?.addEventListener('click', () => hideDialog('feedback-backdrop'));
  $('#feedback-backdrop')?.addEventListener('click', (e) => { if (e.target.id === 'feedback-backdrop') hideDialog('feedback-backdrop'); });
  $('#feedback-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('#feedback-message')?.value.trim() || '';
    const email = $('#feedback-email')?.value.trim() || '';
    const category = $('#feedback-category')?.value || 'ux';
    if (!message) {
      showToast('Enter a feedback message first');
      $('#feedback-message')?.focus();
      return;
    }
    try {
      const res = await api('/api/feedback', 'POST', {
        message,
        email: email || undefined,
        category,
        surface: 'gui',
      });
      hideDialog('feedback-backdrop');
      if ($('#feedback-message')) $('#feedback-message').value = '';
      if ($('#feedback-email')) $('#feedback-email').value = '';
      showToast(`Feedback saved locally (${res?.to || 'support@toolsenabled.ai'}) — thank you`);
    } catch (err) {
      showToast(`Feedback submit failed: ${err.message}`);
    }
  });

  $('#spawn-computer')?.addEventListener('change', renderSpawnVendorGrid);
  $('#spawn-model')?.addEventListener('change', (e) => {
    const models = getProviderModels(selectedSpawnProvider, selectedSpawnCustomId);
    const matched = models.find((m) => m.id === e.target.value);
    populateSpawnEffortOptions(matched?.efforts, matched?.defaultEffort);
    populateSpawnAccountOptions(selectedSpawnProvider, $('#spawn-computer')?.value || 'local');
  });

  $('#rename-lead').addEventListener('click', openLeadRename);
  $('#cancel-rename').addEventListener('click', () => $('#rename-lead-dialog').close());
  $('#rename-lead-form').addEventListener('submit', async e => {
    e.preventDefault();
    const dialog = $('#rename-lead-dialog');
    const name = $('#rename-lead-input').value.trim();
    if (!name) return;
    try {
      await api(`/api/leads/${dialog.dataset.leadId}`, 'PATCH', { name });
      dialog.close();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('#spawn-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const nameInput = $('#spawn-name');
    const name = nameInput.value === nameInput.defaultValue ? '' : nameInput.value.trim();
    const computerId = $('#spawn-computer')?.value;
    const workspaceId = e.currentTarget.dataset.workspaceId || undefined;
    if (!managedComputerChoices(state, launchComputers({workspaceId})).some(c => c.id === computerId)) return showToast('No eligible worker computer selected');
    populateSpawnAccountOptions(selectedSpawnProvider, computerId);
    const accountId = $('#spawn-account')?.value || '';
    if (accountId && !spawnAccountChoices(state?.telogins?.accounts, launchComputers({workspaceId}).find(c => c.id === computerId),
        selectedSpawnProvider, $('#spawn-model')?.value).some(account => account.id === accountId)) {
      return showToast('Choose an available subscription or Automatic');
    }
    const workspace = computerId === 'auto' ? undefined : ($('#spawn-workspace')?.value.trim() || undefined);
    const model = $('#spawn-model')?.value || undefined;
    const mode = $('#spawn-mode')?.value || 'ACT';
    const effortVal = $('#spawn-effort')?.value || '';
    const prevActiveId = activeLead()?.id || null;
    const body = {
      name,
      computerId,
      pinComputer: computerId !== 'auto',
      provider: selectedSpawnProvider,
      model,
      mode,
      workspace,
      workspaceId,
      branch: $('#spawn-branch').value.trim(),
      pinToSide: $('#spawn-pin-side').checked,
    };
    if (effortVal) body.effort = effortVal;
    if (accountId) body.accountId = accountId;
    if (selectedSpawnProvider === 'custom' && selectedSpawnCustomId) {
      body.customProviderId = selectedSpawnCustomId;
    }
    api('/api/leads', 'POST', body).then((res) => {
      const { lead } = res;
      hideDialog('modal-backdrop');
      focusSpawnedLead(res, { pinToSide: body.pinToSide, prevActiveId });
      const mLabel = getProviderModels(selectedSpawnProvider, selectedSpawnCustomId).find((m) => m.id === model)?.short || selectedSpawnProvider;
      showToast(`Spawned "${lead.name}" (${mLabel})`);
    }).catch((err) => showToast(err.message));
  });

  window.addEventListener('keydown', (e) => {
    if (isCompositionKey(e) || $('#change-confirmation')?.open) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openPalette();
      return;
    }
    if (e.key === 'Escape') {
      if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && !e.defaultPrevented && !e.repeat) {
        e.preventDefault();
        quitAppWindow();
        return;
      }
      if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.defaultPrevented || e.repeat) return;
      if (!shownDialog && needsView.closeList(true)) { e.preventDefault(); return; }
      if (shownDialog || slashOpen || $('#left-rail').classList.contains('mobile-open')) {
        e.preventDefault();
        closeSlashPopover();
        if (!shownDialog) closeCompactRail();
        closeAllModals();
        return;
      }
      if (activeView === 'chat') {
        const side = e.target?.closest?.('[data-side-lead]');
        const lead = side ? state?.leads.find(item => item.id === side.dataset.sideLead) : activeLead();
        if (lead && (lead.status === 'working' || pendingLeadSends.has(lead.id))) {
          e.preventDefault();
          void interruptLead(lead.id);
        }
      }
      return;
    }
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c' && !e.defaultPrevented && !e.repeat) {
      if (!hasActiveTextSelection(e.target) && !shownDialog && activeView === 'chat') {
        const side = e.target?.closest?.('[data-side-lead]');
        const lead = side ? state?.leads.find(item => item.id === side.dataset.sideLead) : activeLead();
        if (lead && (lead.status === 'working' || pendingLeadSends.has(lead.id))) {
          e.preventDefault();
          void interruptLead(lead.id);
        }
      }
      return;
    }
    if (shownDialog) {
      containTab(e, shownDialog);
      return;
    }
    if (e.key === 'Tab' && $('#left-rail').classList.contains('mobile-open')) {
      containTab(e, $('#left-rail'));
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      let k = e.key.toLowerCase();
      // Option can produce a symbol or initiate an accent. Use its physical
      // position for navigation and leave the character available to text fields.
      const punctuation = { Comma: ',', BracketLeft: '[', BracketRight: ']' };
      if (isEditableTarget(e.target)) {
        if (e.code && ',[]'.includes(k) && punctuation[e.code] !== k) return;
      } else if (k === 'dead' || (k.length === 1 && !/[a-z0-9]/i.test(k) && !',[]'.includes(k))) {
        if (/^(Key[A-Z]|Digit[0-9])$/.test(e.code)) k = e.code.slice(-1).toLowerCase();
        else k = punctuation[e.code] || k;
      }
      if (k === 'a') { e.preventDefault(); openTeloginsModal(); return; }
      if (k === ',') { e.preventDefault(); openSettingsModal(); return; }
      if (k === '[') { e.preventDefault(); cycleActiveLead(-1); return; }
      if (k === ']') { e.preventDefault(); cycleActiveLead(1); return; }
      if (k === 'e') { e.preventDefault(); setExecMode(state?.execMode === 'live-cli' ? 'preview' : 'live-cli'); return; }
      if (k === 't') { e.preventDefault(); toggleTheme(); return; }
      if (k === 's') { e.preventDefault(); toggleSidePane(); return; }
      if (k === 'm') { e.preventDefault(); const s = $('#ctrl-model'); if (s) s.focus(); return; }
      if (k === 'q' && !e.shiftKey) { e.preventDefault(); toggleEnterBusyMode(); return; }
      if (k === 'n' && !e.shiftKey && needsView.next()) { e.preventDefault(); return; }
      if (k === 'f') { e.preventDefault(); forkLead(activeLead(), { pinToSide: e.shiftKey }); return; }
      if (k === '1') { e.preventDefault(); switchView('chat'); return; }
      if (k === '2') { e.preventDefault(); switchView('workers'); return; }
      if (k === '3') { e.preventDefault(); switchView('diffs'); return; }
      if (k === '4') { e.preventDefault(); switchView('offload'); return; }
      if (k === '5') { e.preventDefault(); switchView('doctor'); return; }
    }
    if (activeView === 'doctor' && e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target)) {
      e.preventDefault();
      void openCliLimits();
      return;
    }
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !isEditableTarget(e.target)) {
      e.preventDefault();
      cycleActiveLead(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && e.key === 'ArrowUp' && !isEditableTarget(e.target) && activeView === 'chat') {
      const lead = activeLead();
      if (lead && (lead.queue?.count || 0) > 0) {
        e.preventDefault();
        void openQueueEditForLead(lead.id, { inputEl: $('#main-input') });
        return;
      }
    }
    if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target)) {
      e.preventDefault();
      openShortcutsModal();
    }
  });
  document.addEventListener('selectionchange', () => {
    if (deferredChatRender || deferredSideRender) {
      flushDeferredSelectionRenders();
    }
  });
  document.addEventListener('copy', () => {
    if (deferredChatRender || deferredSideRender) {
      setTimeout(flushDeferredSelectionRenders, 80);
    }
  });
  window.addEventListener('paste', (e) => {
    if (shownDialog || activeView !== 'chat' || isEditableTarget(e.target) || e.defaultPrevented) return;
    const text = e.clipboardData?.getData?.('text/plain');
    if (!text) return;
    const side = e.target?.closest?.('[data-side-lead]');
    const input = side?.querySelector?.('textarea') || $('#main-input');
    if (!input || input.disabled) return;
    e.preventDefault();
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : input.value.length;
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    const nextPos = start + text.length;
    input.setSelectionRange?.(nextPos, nextPos);
    input.focus();
    recordDraft(input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function boot() {
  wireEvents();
  void refreshTesiWorkspaces();
  void fetchNativeCommands();
  window.addEventListener('focus', refreshTesiWorkspaces);
  let initial = null;
  let initialSeq = null;
  try {
    const res = await fetch('/api/state');
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      // Operator sign-in: this browser has no session for this hub (server/lib/operator-auth.mjs).
      showOperatorSignIn();
      return;
    }
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    const rawSeq = res.headers.get('x-teharness-state-seq');
    if (rawSeq !== null && /^\d+$/.test(rawSeq)) initialSeq = Number(rawSeq);
    initial = data;
    applyIncomingState(initial);
    if (location.hash === '#vault' || location.pathname === '/vault') vaultPanel?.open();
  } catch (err) {
    showToast(`Could not load harness state: ${err.message}`);
  }
  const streamSeed = initial && initialSeq !== null
    ? { initialState: initial, initialSeq, initialInstance: initial.snapshotVersion?.instance || null }
    : undefined;
  openStateStream('/api/events', (next) => {
    try {
      applyIncomingState(next);
      clearStatusBanner('render-error');
    } catch (err) {
      console.error('[TEHarness UI] applyIncomingState failed:', err);
      setStatusBanner('render-error', {
        text: `UI update error: ${err?.message || 'render failed'}`,
        actionLabel: 'Reload',
        onAction: triggerBuildReload,
        dismissible: true,
      });
    }
  }, {
    ...(streamSeed || {}),
    onConnectionChange: (status) => {
      if (status === 'connected') {
        clearStatusBanner('connection');
      } else {
        setStatusBanner('connection', {
          text: status === 'disconnected'
            ? 'Hub connection stalled — reconnecting…'
            : 'Hub connection interrupted — reconnecting…',
          actionLabel: 'Reload',
          onAction: triggerBuildReload,
        });
        // A browser session that expired or was signed out makes the stream fail the same way as a lost hub;
        // ask once whether this browser is still signed in, and say so if not.
        void checkOperatorSession();
      }
    },
  });
}

function jumpToNeedsItem(item) {
  if (!state?.leads.some(lead => lead.id === item.leadId)) return;
  if (item.kind === 'ask') focusedNeedsAsk = item;
  switchActiveLeadOptimistic(item.leadId);
  let target;
  if (item.workerId) {
    selectedWorkerKey = item.workerId;
    switchView('workers');
    renderWorkersView(true);
    target = $(`[data-worker-key="${CSS.escape(item.workerId)}"]`);
  } else {
    switchView('chat');
    if (item.kind === 'ask') {
      renderAskBanner();
      target = $('#ask-banner button');
    } else if (item.messageId) {
      target = $(`#chat-transcript [data-msg-id="${CSS.escape(item.messageId)}"]`);
    }
  }
  if (target) {
    if (!target.matches('button')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    // Chat can have a queued scroll-to-bottom after switching views.
    requestAnimationFrame(() => target.scrollIntoView({ block: 'nearest' }));
  }
  needsView.showDetail(item.kind === 'approval' || !target ? item : null);
}

const needsView = installNeedsView(document, jumpToNeedsItem);
const renderAway = installAwayPanel($('#away-panel'), () => state?.leads, (leadId) => {
  if (!state?.leads.some((lead) => lead.id === leadId)) return;
  switchActiveLeadOptimistic(leadId);
  switchView('chat');
}, () => needsView.items, item => needsView.go(item));
boot();
