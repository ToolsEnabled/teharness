/**
 * engine-drivers.mjs — Uniform Multi-Provider Structured Stdio & BYO-Local Driver Layer for TEHarness.
 *
 * Zero-dependency Node ESM driver contract:
 *   - Zero `node-pty` / terminal scraping: drives official user CLIs over structured stdio
 *     JSON-RPC / NDJSON / ACP pipes (`shell: false`) or optional BYO local Ollama / OpenAI-compatible HTTP SSE.
 *   - Supports:
 *       1. `codex`       -> `codex app-server` (JSON-RPC 2.0)
 *       2. `claude`      -> official `claude --print --input-format stream-json --output-format stream-json`
 *       3. `antigravity` -> official `agy --input-format stream-json --output-format stream-json`
 *       4. `grok`        -> `grok --no-auto-update agent --no-leader stdio` (ACP JSON-RPC)
 *       5. `ollama`      -> optional BYO local Ollama / OpenAI-compatible HTTP SSE (OFF unless configured;
 *                           NEVER probes any default local port or remote URL unless configured!)
 *   - Zero-token read-only capability & version probe (`probeDriverHealth` / `probeAllDrivers`)
 *   - Enforces `scrubEnvForSubscriptionCli`, `killTree`, and `isProviderSafetyRefusal`.
 */
import { savedResultPath, resolveSavedToolOutputText } from './saved-tool-output.mjs';
import { StringDecoder } from 'node:string_decoder';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { operatorMcp, disabledExcludedMcpArgs, codexMcpArgs, acpMcpServers, provisionAgyMcp, provisionAgyHooks } from './operator-mcp.mjs';
import {
  AGY_SCHEDULE_HOOK_ENTRY_NAME,
  buildAgyScheduleHooksObject,
  normalizeAgyScheduleParams,
  readAgyScheduleBridgeEntries,
  parseAgyTranscriptScheduleRescue,
} from './agy-schedule-hook.mjs';
import { AGY_LANDING_HOOK_ENTRY_NAME, buildAgyLandingHooksObject } from './agy-landing.mjs';
import { findRecord } from './landing-record.mjs';
import { resolveLocalCommand, resolveLocalCommandDetailed, spawnLocalCommand } from './local-command.mjs';
import { effectiveUserHomeDir, isIsolatedSeatPath } from './state-migration.mjs';
import {
  PROMPT_AUTH_HEADER,
  isLoopbackBaseUrl,
  createPromptAuthSession,
  normalizeTePriority,
} from './prompt-auth.mjs';

import {
  scrubEnvForSubscriptionCli,
  scrubSecrets,
  killTree,
  runProcess,
  RUN_OUTCOME,
  isProviderSafetyRefusal,
  safetyRefusalEvent,
} from './safety-guard.mjs';
import {
  refreshCliPathCacheAsync,
  isSafeCliCommand,
  parseArgsTemplate,
} from './telogins-local.mjs';
import { DEFAULT_LOCAL_LLM_URL, readJsonBodySafe } from './api-client.mjs';
import {
  buildRemoteCliCommand,
  stopRemoteLease,
  sshArgv,
} from './remote-shell.mjs';
import { buildBwrapCliLaunchSpec } from './portal-fence.mjs';
import { buildOpenShellExecArgs, normalizeLeadOpenShell } from './lead-openshell.mjs';
import { randomBytes } from 'node:crypto';
import { parseRemoteLease, REMOTE_HEARTBEAT, REMOTE_HEARTBEAT_MS, REMOTE_LEASE_MS, REMOTE_LIVE_LEASE_MS } from './remote-lease.mjs';
import { KNOWN_EFFORTS, TECI_DEFAULT_EFFORT, normalizeTeciEffort } from './model-catalog.mjs';
import {
  createTurnLimitTracker,
  detectAgyLimit,
  detectAgyStderrLimit,
  detectClaudeLimit,
  detectCodexLimit,
  detectGrokLimit,
  parseAgyStderrError,
} from './subscription-limits.mjs';
import {
  runTesoloTurn,
  LOCAL_STEP_TIMEOUT_MS,
  LOCAL_STEP_MAX_MS,
  LOCAL_TRANSPORT_RETRY_DELAYS_MS,
  FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS,
  CUSTOM_API_TRANSPORT_RETRY_DELAYS_MS,
} from './tesolo-agent.mjs';

export {
  runTesoloTurn,
  LOCAL_STEP_TIMEOUT_MS,
  LOCAL_STEP_MAX_MS,
  LOCAL_TRANSPORT_RETRY_DELAYS_MS,
  FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS,
  CUSTOM_API_TRANSPORT_RETRY_DELAYS_MS,
};

export const ENGINE_CONTRACT_VERSION = 1;
// How long a Claude reply stays open for a steer Claude took after the turn's last tool call.
const FOLLOW_UP_START_MS = 30_000;
// How long an empty Claude result that arrived before the hub's prompt was taken is held before it may end the turn.
const CLAUDE_INTERNAL_RESULT_GRACE_MS = 15_000;

export const ENGINE_METHODS = Object.freeze([
  'startThread',
  'resumeThread',
  'forkThread',
  'sendTurn',
  'onEvent',
  'answerApproval',
  'interrupt',
  'getUsage',
  'close',
]);

export const ENGINE_EVENT_TYPES = Object.freeze([
  'turn_accepted',
  'activity',
  'thinking',
  'assistant_text_delta',
  'assistant_text',
  'tool_call_delta',
  'tool_call',
  'tool_result',
  'approval_request',
  'usage',
  'notice',
  'goal_updated',
  'goal_cleared',
  'agent_schedule',
  'turn_completed',
]);

export const DRIVER_SPECS = Object.freeze({
  codex: { provider: 'codex', bin: 'codex', protocol: 'json-rpc', versionArgs: ['--version'] },
  claude: { provider: 'claude', bin: 'claude', protocol: 'ndjson', versionArgs: ['--version'] },
  antigravity: { provider: 'antigravity', bin: 'agy', protocol: 'ndjson', versionArgs: ['--version'] },
  grok: { provider: 'grok', bin: 'grok', protocol: 'acp-json-rpc', versionArgs: ['--no-auto-update', '--version'] },
  ollama: { provider: 'ollama', bin: null, protocol: 'openai-sse-http', versionArgs: [] },
  teci: { provider: 'teci', bin: null, protocol: 'openai-sse-http', versionArgs: [] },
});

const MAX_LINE_BYTES = 8_000_000;
const SEMVER_RE = /\bv?(\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z._-]{1,40})?)\b/;

export function normalizeEngineEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (!ENGINE_EVENT_TYPES.includes(event.type)) return null;
  if (isProviderSafetyRefusal(event)) {
    return safetyRefusalEvent(event);
  }
  return event;
}

export function createNdjsonLineSplitter({ maxLineBytes = MAX_LINE_BYTES, onMessage, onOverflow } = {}) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let overflowing = false;

  return {
    push(chunk) {
      const text = typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk);
      let start = 0;
      for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
          const slice = text.slice(start, i);
          start = i + 1;
          if (overflowing) {
            overflowing = false;
            buffer = '';
            continue;
          }
          if (buffer.length + slice.length > maxLineBytes) {
            const head = (buffer.length >= 256 ? buffer : buffer + slice.slice(0, 256 - buffer.length)).slice(0, 256);
            buffer = '';
            if (onOverflow) onOverflow(maxLineBytes, head);
            continue;
          }
          const line = (buffer + slice).replace(/\r$/, '').trim();
          buffer = '';
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (onMessage) onMessage(parsed, line);
          } catch {
            // Non-JSON diagnostic stdout lines are ignored safely.
          }
        }
      }
      if (start < text.length && !overflowing) {
        const rest = text.slice(start);
        if (buffer.length + rest.length > maxLineBytes) {
          const head = (buffer.length >= 256 ? buffer : buffer + rest.slice(0, 256 - buffer.length)).slice(0, 256);
          overflowing = true;
          buffer = '';
          if (onOverflow) onOverflow(maxLineBytes, head);
        } else {
          buffer += rest;
        }
      }
    },
    flush() {
      const line = (buffer + decoder.end()).replace(/\r$/, '').trim();
      buffer = '';
      overflowing = false;
      if (!line) return;
      try {
        const parsed = JSON.parse(line);
        if (onMessage) onMessage(parsed, line);
      } catch {
        // Ignore partial non-JSON tail.
      }
    },
  };
}

// A registered path refers to the process host, even when the hub uses the same string.
function accountProfileEnv(provider, opts) {
  switch (provider) {
    case 'codex': return opts.configDir ? { CODEX_HOME: opts.configDir } : {};
    case 'claude': return opts.configDir ? { CLAUDE_CONFIG_DIR: opts.configDir } : {};
    case 'grok': return opts.configDir ? { GROK_HOME: opts.configDir } : {};
    case 'antigravity': return opts.accountHome ? { HOME: opts.accountHome } : {};
    default: return {};
  }
}

function resolveDriverCommand(defaultBin, opts, env) {
  if (opts.command) return opts.command;
  if (defaultBin === 'agy' && !opts.remote && env.TEHARNESS_AGY_BIN) return env.TEHARNESS_AGY_BIN;
  if (opts.remote) return defaultBin;
  const lookupOpts = {
    platform: opts.platform,
    systemApplicationsDir: opts.systemApplicationsDir,
    applicationsDirs: opts.applicationsDirs,
    systemBinDirs: opts.systemBinDirs,
    optDirs: opts.optDirs,
    usrShareDirs: opts.usrShareDirs,
  };
  const resolved = resolveLocalCommandDetailed(defaultBin, env, lookupOpts);
  if (resolved && resolved.fromFallback) {
    return resolved.displayPath || resolved.executable;
  }
  return defaultBin;
}

const SEAT_XDG_ENV_KEYS = Object.freeze([
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
]);

function isInsideHomePrefix(candidatePath, homePath) {
  if (typeof candidatePath !== 'string' || typeof homePath !== 'string') return false;
  const cand = candidatePath.trim();
  const base = homePath.trim().replace(/[\\/]+$/, '');
  if (!cand || !base) return false;
  return cand === base || cand.startsWith(`${base}/`) || cand.startsWith(`${base}\\`);
}

function writePrivateAtomicFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(tmpPath, targetPath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  return targetPath;
}

// Leads that share an account share its agent folder, and each lead's profile carries its own workspace,
// mode and rules. One file per lead keeps a lead from starting on another lead's profile.
export function tesoloOnlyProfileName(base, key) {
  const id = String(key || '').trim();
  return id ? `${base}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 12)}` : base;
}

export function writeAgyTesoloOnlyAgentProfile(accountHome, {
  unifiedSystemPrompt = '',
  disableSubagents = false,
  name = 'toolsenabled-tesolo-only',
} = {}) {
  const baseHome = path.resolve(String(accountHome || os.homedir()));
  const agentsDir = path.join(baseHome, '.gemini', 'config', 'agents');
  if (fs.existsSync(path.join(baseHome, '.gemini', 'config'))
      && fs.lstatSync(path.join(baseHome, '.gemini', 'config')).isSymbolicLink()) {
    throw new Error('AGY config directory is a symbolic link');
  }
  const target = path.join(agentsDir, `${name}.md`);
  const body = String(unifiedSystemPrompt || '').trim() || 'ToolsEnabled TESolo unified API-only runtime.';
  const md = [
    '---',
    `name: "${name}"`,
    // agy skips an agent file that has no description, and then refuses the launch with "unknown agent".
    'description: "ToolsEnabled TESolo unified API-only runtime"',
    'tools: []',
    'mainAgent: true',
    `subagent: ${!disableSubagents}`,
    'commandExecutionPolicy: "off"',
    'skills: []',
    'plugins: []',
    '---',
    '',
    body,
    '',
  ].join('\n');
  return writePrivateAtomicFile(target, md);
}

export function writeGrokTesoloOnlyProfile(stateDir, {
  unifiedSystemPrompt = '',
  name = 'grok-tesolo-only',
} = {}) {
  const baseDir = path.resolve(String(
    stateDir || path.join(os.tmpdir(), `teharness-grok-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`),
  ));
  const target = path.join(baseDir, 'grok-profiles', `${name}.md`);
  const body = String(unifiedSystemPrompt || '').trim() || 'ToolsEnabled TESolo unified API-only runtime.';
  const md = [
    '---',
    `name: "${name}"`,
    'description: "ToolsEnabled TESolo unified API-only runtime"',
    'agentsMd: false',
    'discoverSkills: false',
    'injectDefaultTools: false',
    'toolConfig:',
    '  tools:',
    '    - id: "GrokBuild:search_tool"',
    '    - id: "GrokBuild:use_tool"',
    '---',
    '',
    body,
    '',
  ].join('\n');
  return writePrivateAtomicFile(target, md);
}

function buildLocalLaunchSpec(provider, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const mode = opts.mode === 'READ' ? 'READ' : 'ACT';
  const realHome = effectiveUserHomeDir(opts.env || process.env);
  const baseEnv = scrubEnvForSubscriptionCli(opts.env || process.env, {
    extraStrip: opts.extraStripEnv || [],
    allowKeys: opts.allowEnvKeys || [],
  });
  if (provider === 'claude' && opts.configDir) {
    for (const key of Object.keys(baseEnv)) if (key.toUpperCase() === 'CLAUDE_CONFIG_DIR') delete baseEnv[key];
  }
  // A user service inherits the desktop session. Headless CLI leads stay headless.
  if (!opts.preserveDisplayEnv) {
    delete baseEnv.DISPLAY;
    delete baseEnv.WAYLAND_DISPLAY;
    delete baseEnv.GNOME_SETUP_DISPLAY;
    delete baseEnv.XAUTHORITY;
  }
  Object.assign(baseEnv, opts.delegationEnv, accountProfileEnv(provider, opts));
  if (provider === 'antigravity' && opts.accountHome) {
    for (const key of SEAT_XDG_ENV_KEYS) {
      if (baseEnv[key] && !isInsideHomePrefix(baseEnv[key], opts.accountHome)) {
        delete baseEnv[key];
      }
    }
  } else {
    for (const key of SEAT_XDG_ENV_KEYS) {
      if (baseEnv[key] && isIsolatedSeatPath(baseEnv[key]) && !isInsideHomePrefix(baseEnv[key], baseEnv.HOME || '')) {
        delete baseEnv[key];
      }
    }
  }
  const targetPlatform = opts.platform || process.platform;
  if (!opts.remote && realHome && targetPlatform === process.platform) {
    baseEnv.TEHARNESS_REAL_HOME = realHome;
    const hasCustomEnv = Boolean(opts.env && typeof opts.env === 'object');
    if (!hasCustomEnv || Boolean(opts.accountHome)) {
      const localBin = path.join(realHome, '.local', 'bin');
      const delim = targetPlatform === 'win32' ? ';' : ':';
      try {
        if (fs.existsSync(localBin)) {
          const curPath = String(baseEnv.PATH ?? (hasCustomEnv ? '' : (process.env.PATH || '')));
          const parts = curPath.split(delim).filter(Boolean);
          if (!parts.includes(localBin)) {
            baseEnv.PATH = [...parts, localBin].join(delim);
          }
        }
      } catch {}
    }
  }
  const apiOnly = !opts.remote && Boolean(opts.apiOnly || opts.tesoloApiOnly);
  const unifiedSystemPrompt = typeof opts.unifiedSystemPrompt === 'string'
    ? opts.unifiedSystemPrompt
    : (typeof opts.systemPrompt === 'string'
      ? opts.systemPrompt
      : (typeof opts.appendSystemPrompt === 'string' ? opts.appendSystemPrompt : ''));
  if (apiOnly) {
    baseEnv.TESOLO_UNIFIED_CONTEXT = '1';
    baseEnv.TEHARNESS_API_ONLY = '1';
  }
  const connectors = ['codex', 'claude', 'grok', 'antigravity'].includes(provider)
    ? operatorMcp({ ...opts, tesoloApiOnly: apiOnly, cwd, mode, env: baseEnv })
    : null;

  if (connectors && !opts.remote) baseEnv.TEHARNESS_MCP_CONFIG = connectors.file;
  else if (opts.remote) delete baseEnv.TEHARNESS_MCP_CONFIG;

  if (provider === 'codex') {
    const env = { ...baseEnv };
    const excludedMcpArgs = disabledExcludedMcpArgs(env);
    const apiOnlyArgs = apiOnly
      ? [
          '-c', 'project_doc_max_bytes=0',
          '-c', `developer_instructions=${JSON.stringify(unifiedSystemPrompt || 'ToolsEnabled TESolo unified API-only runtime.')}`,
          '-c', 'web_search="disabled"',
          '--disable', 'shell_tool',
          '--disable', 'unified_exec',
          '--disable', 'apps',
          '--disable', 'browser_use',
          '--disable', 'computer_use',
          '--disable', 'view_image',
          '--disable', 'multi_agent',
          '--disable', 'multi_agent_v2',
          '--disable', 'plugins',
          '--enable', 'skip_host_skill_discovery',
        ]
      : [];
    const subagentArgs = (!apiOnly && opts.disableSubagents === true) ? ['-c', 'features.multi_agent=false'] : [];
    return {
      provider: 'codex',
      protocol: 'json-rpc',
      apiOnly,
      command: resolveDriverCommand('codex', opts, env),
      args: [...excludedMcpArgs, ...apiOnlyArgs, ...(connectors ? codexMcpArgs(connectors, env, {
        // Read keeps to the TESolo server, which refuses edits and commands itself in Read.
        approveTools: apiOnly ? (name) => (mode === 'READ' ? name === 'tesolo' : opts.actPermission === 'full') : null,
      }) : []), ...subagentArgs, ...(Array.isArray(opts.args) ? opts.args : ['app-server'])],
      effort: opts.effort && KNOWN_EFFORTS.includes(opts.effort) ? String(opts.effort) : null,
      serviceTier: CODEX_SERVICE_TIER[opts.speedTier] || null,
      reasoningSummary: CODEX_REASONING_SUMMARIES.includes(opts.reasoningSummary) ? opts.reasoningSummary : 'auto',
      cwd,
      env,
      shell: false,
    };
  }

  if (provider === 'claude') {
    const args = [
      '--print',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      // Claude Code re-emits each stdin user message when it takes it into the conversation. A message written
      // during a turn is taken at the next tool boundary, so its echo proves a steer reached the running turn.
      '--replay-user-messages',
    ];
    if (apiOnly) {
      args.push('--tools', '', '--setting-sources', '', '--disable-slash-commands');
    }
    if (connectors) {
      args.push('--mcp-config', connectors.file);
      if (apiOnly || opts.isolatedKnowledge || opts.strictMcpConfig) args.push('--strict-mcp-config');
    } else if (apiOnly) {
      args.push('--strict-mcp-config');
    }
    if (opts.model) args.push('--model', String(opts.model));
    if (opts.effort && KNOWN_EFFORTS.includes(opts.effort)) {
      args.push('--effort', String(opts.effort));
    }
    // Claude Code per-session settings: fast mode (billed to usage credits) and/or deterministic Fleet hooks.
    const claudeSettings = {};
    if (opts.speedTier === 'fast' || opts.speedTier === 'standard') claudeSettings.fastMode = opts.speedTier === 'fast';
    if (opts.claudeHooks && typeof opts.claudeHooks === 'object' && Object.keys(opts.claudeHooks).length > 0) {
      claudeSettings.hooks = opts.claudeHooks;
    }
    if (Object.keys(claudeSettings).length > 0) {
      args.push('--settings', JSON.stringify(claudeSettings));
    }
    if (opts.disableSubagents === true) {
      args.push('--disallowedTools', 'Agent');
    }
    if (mode === 'READ') args.push('--permission-mode', 'plan');
    else if (opts.actPermission === 'accept-edits') args.push('--permission-mode', 'acceptEdits');
    else if (opts.actPermission === 'full') args.push('--permission-mode', 'bypassPermissions');
    if (opts.resumeSessionId) {
      args.push('--resume', String(opts.resumeSessionId));
      if (opts.forkSession) args.push('--fork-session');
    } else if (opts.sessionId) {
      args.push('--session-id', String(opts.sessionId));
    }
    if (apiOnly) {
      args.push('--system-prompt', unifiedSystemPrompt.trim() || 'ToolsEnabled TESolo unified API-only runtime.');
    } else if (typeof opts.appendSystemPrompt === 'string' && opts.appendSystemPrompt.trim()) {
      args.push('--append-system-prompt', opts.appendSystemPrompt.trim());
    }
    const env = { ...baseEnv };
    return {
      provider: 'claude',
      protocol: 'ndjson',
      apiOnly,
      command: resolveDriverCommand('claude', opts, env),
      args,
      cwd,
      env,
      shell: false,
    };
  }

  if (provider === 'antigravity') {
    const timeoutSec = opts.printTimeoutSec === 0 || opts.turnTimeoutMs === Infinity
      ? 0
      : Math.max(60, Number(opts.printTimeoutSec)
        || (Number.isFinite(opts.turnTimeoutMs) ? Math.ceil(opts.turnTimeoutMs / 1000) : 3600));
    // A read-only or accept-edits turn is set with --mode, which agy applies only while slash-command
    // expansion is on. (Measured on agy 1.5.21: with --disable-slash-commands, --mode plan was ignored
    // and a read-only turn wrote a file.) In apiOnly mode, native agy file/shell tools are stripped via
    // toolsenabled-tesolo-only.md (tools: [], commandExecutionPolicy: "off") and TESolo MCP enforces mode.
    const agyMode = !apiOnly && (mode === 'READ' ? 'plan' : (opts.actPermission === 'accept-edits' ? 'accept-edits' : null));
    const agyAgentName = tesoloOnlyProfileName('toolsenabled-tesolo-only', opts.agentProfileKey);
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      ...(apiOnly
        ? ['--agent', agyAgentName, '--disable-slash-commands']
        : (agyMode ? ['--mode', agyMode] : (opts.enableSlashCommands ? [] : ['--disable-slash-commands']))),
      '--print-timeout', `${timeoutSec}s`,
    ];
    if (opts.model) args.push('--model', String(opts.model));
    // Most agy model ids already end in their effort ("…-xhigh"); agy rejects conflicting --effort next
    // to those, and orchestrator models reject --effort entirely.
    const agyModelStr = String(opts.model || '').trim();
    const modelNamesEffort = /-(?:minimal|low|medium|high|xhigh|max|ultra)$/i.test(agyModelStr);
    const modelDisallowsEffort = /^gemini-pro-orchestrator(?:$|-)/i.test(agyModelStr);
    if (opts.effort && !modelNamesEffort && !modelDisallowsEffort && KNOWN_EFFORTS.includes(opts.effort)) {
      args.push('--effort', String(opts.effort));
    }
    if (opts.threadId) args.push('--conversation', String(opts.threadId));
    // agy has no `hooks` settings key: `--settings {"hooks":...}` exits with `unknown setting "hooks"`
    // before the turn starts (agy 1.5.22+). Provision per-turn Fleet hooks via ~/.gemini/config/hooks.json
    // (parallel to provisionAgyMcp) and gate execution per-turn on TEHARNESS_AGY_HOOKS_ACTIVE=1.
    const agyBypass = mode !== 'READ' && opts.actPermission === 'full';
    if (agyBypass) args.push('--dangerously-skip-permissions');
    if (opts.disableSubagents === true) {
      args.push('--settings', JSON.stringify({
        permissions: { deny: ['invoke_subagent', 'spawn_agent', 'run_workflow'] },
      }));
    }
    const agyHooks = opts.agyHooks && typeof opts.agyHooks === 'object' && Object.keys(opts.agyHooks).length > 0
      ? opts.agyHooks
      : null;
    const agyScheduleHooks = !opts.remote && opts.disableAgyScheduleBridge !== true
      ? buildAgyScheduleHooksObject()
      : null;
    const agyLandingHooks = !opts.remote && opts.agyLandingFile ? buildAgyLandingHooksObject() : null;

    const env = {
      ...baseEnv,
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      ...(agyBypass ? { TEHARNESS_AGY_BYPASS: '1' } : {}),
      ...(agyHooks ? { TEHARNESS_AGY_HOOKS_ACTIVE: '1' } : {}),
      ...(opts.agyScheduleBridgeFile && opts.agyScheduleBridgeToken ? {
        TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE: String(opts.agyScheduleBridgeFile),
        TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN: String(opts.agyScheduleBridgeToken),
      } : {}),
      ...(agyLandingHooks ? { TEHARNESS_AGY_LANDING_FILE: String(opts.agyLandingFile) } : {}),
    };
    if (connectors && !opts.remote) env.TEHARNESS_MCP_CONFIG = connectors.file;
    let agyAgentProfile = null;
    if (apiOnly) {
      const targetAgyHome = opts.accountHome || opts.env?.HOME || env.HOME || realHome || os.homedir();
      const profilePath = path.join(path.resolve(targetAgyHome), '.gemini', 'config', 'agents', `${agyAgentName}.md`);
      agyAgentProfile = {
        name: agyAgentName,
        accountHome: path.resolve(targetAgyHome),
        path: profilePath,
        unifiedSystemPrompt,
        disableSubagents: Boolean(opts.disableSubagents),
      };
      if (opts.accountHome || opts.env?.HOME) {
        writeAgyTesoloOnlyAgentProfile(agyAgentProfile.accountHome, agyAgentProfile);
      }
    }
    return {
      provider: 'antigravity',
      protocol: 'ndjson',
      apiOnly,
      command: resolveDriverCommand('agy', opts, env),
      args,
      ...(connectors ? { agyMcp: connectors } : {}),
      ...(agyHooks ? { agyHooks } : {}),
      ...(agyScheduleHooks ? { agyScheduleHooks } : {}),
      ...(agyLandingHooks ? { agyLandingHooks } : {}),
      ...(agyAgentProfile ? { agyAgentProfile, agyAgentProfilePath: agyAgentProfile.path } : {}),
      cwd,
      env,
      shell: false,
    };
  }

  if (provider === 'grok') {
    let grokProfilePath = null;
    if (apiOnly) {
      grokProfilePath = writeGrokTesoloOnlyProfile(opts.stateDir, {
        unifiedSystemPrompt,
        name: tesoloOnlyProfileName('grok-tesolo-only', opts.agentProfileKey),
      });
    }
    const acpArgs = Array.isArray(opts.acpArgs)
      ? [...opts.acpArgs]
      : (apiOnly
        ? ['agent', '--no-leader', '--agent-profile', grokProfilePath, 'stdio']
        : ['agent', '--no-leader', 'stdio']);
    const grokPreArgs = ['--no-auto-update'];
    if (apiOnly) {
      grokPreArgs.push('--no-subagents', '--no-memory', '--disable-web-search');
    }
    // The permission mode is always stated: a CLI profile may default to approving everything, and a
    // read-only lead must stay read-only whatever the profile says.
    if (mode === 'READ') grokPreArgs.push('--permission-mode', 'plan');
    else if (opts.actPermission === 'full') grokPreArgs.push('--always-approve');
    else grokPreArgs.push('--permission-mode', opts.actPermission === 'accept-edits' ? 'acceptEdits' : 'default');
    if (opts.model) grokPreArgs.push('--model', String(opts.model));
    if (opts.effort && KNOWN_EFFORTS.includes(opts.effort)) {
      grokPreArgs.push('--reasoning-effort', String(opts.effort));
    }
    if (!apiOnly && opts.disableSubagents === true) {
      grokPreArgs.push('--no-subagents');
    }
    const env = {
      ...baseEnv,
      ...(apiOnly ? {
        GROK_SUBAGENTS: '0',
        GROK_MEMORY: '0',
        GROK_CAMPAIGNS: '0',
        GROK_CURSOR_MCPS_ENABLED: '0',
        GROK_CLAUDE_MCPS_ENABLED: '0',
      } : {}),
    };
    return {
      provider: 'grok',
      protocol: 'acp-json-rpc',
      apiOnly,
      ...(grokProfilePath ? { grokProfilePath } : {}),
      mcpServers: acpMcpServers(connectors),
      command: resolveDriverCommand('grok', opts, env),
      args: [...grokPreArgs, ...acpArgs],
      cwd,
      env,
      shell: false,
    };
  }

  if (provider === 'teci') {
    const baseUrl = String(opts.localLlmUrl || process.env.TECI_LOCAL_URL || '').trim().replace(/\/+$/, '');
    return {
      provider: 'teci',
      protocol: 'openai-sse-http',
      url: baseUrl ? `${baseUrl}/v1/chat/completions` : '',
      healthUrl: baseUrl ? `${baseUrl}/health` : '',
      model: opts.model || 'teci-local',
      effort: normalizeTeciEffort(opts.effort, TECI_DEFAULT_EFFORT),
      shell: false,
    };
  }


  if (provider === 'ollama') {
    const raw = String(opts.byoLocalUrl || '').trim().replace(/\/+$/, '');
    if (!raw) {
      throw new Error('BYO Local / Ollama URL is not configured.');
    }
    const completionsUrl = raw.endsWith('/v1/chat/completions')
      ? raw
      : (raw.endsWith('/v1') ? `${raw}/chat/completions` : `${raw}/v1/chat/completions`);
    const ollamaEnv = { ...baseEnv };
    if (opts.isolatedKnowledge && !opts.delegationEnv?.TEHARNESS_MCP_CONFIG && !opts.mcpConfigFile) {
      delete ollamaEnv.TEHARNESS_MCP_CONFIG;
    }
    const ollamaMcp = operatorMcp({ ...opts, env: ollamaEnv });
    return {
      provider: 'ollama',
      protocol: 'openai-sse-http',
      url: completionsUrl,
      baseUrl: raw,
      model: opts.model || 'llama3.2',
      cwd,
      mode,
      env: ollamaEnv,
      delegationEnv: opts.delegationEnv || null,
      extraStripEnv: opts.extraStripEnv || null,
      mcpConfigFile: ollamaMcp?.file || opts.mcpConfigFile || ollamaEnv.TEHARNESS_MCP_CONFIG || null,
      portalFence: opts.portalFence || null,
      shell: false,
    };
  }

  throw new Error(`Unsupported engine driver provider: ${provider}`);
}

/**
 * The launch description for one CLI. With `opts.remote` ({ sshTarget, sshCommand? }) the same CLI
 * command line runs on another computer through one SSH command (see remote-shell.mjs): `cwd` is then
 * the folder on that computer, and only the variables this launch sets itself (profile folders and
 * similar) are passed along; the rest of the environment is the other computer's own.
 */
// Codex speed tiers, as its app-server names them (model/list serviceTiers): Fast is "priority".
const CODEX_SERVICE_TIER = Object.freeze({ fast: 'priority', ultrafast: 'ultrafast' });
// Codex reasoning summaries (turn/start `summary`, Codex 0.173 schema). Without one, these leads stream an empty reasoning
// item and show nothing while they think; "auto" is Codex's own choice. reasoningSummary: 'none' turns it off.
const CODEX_REASONING_SUMMARIES = Object.freeze(['auto', 'concise', 'detailed', 'none']);
// Requests Codex sends that ask for a permission (Codex 0.173 app-server schema). The hub answers each one from the
// lead's Work permission; every other request Codex sends gets an immediate answer (see answerCodexServerRequest).
const CODEX_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
  'execCommandApproval',
  'applyPatchApproval',
]);

// Codex's sandbox and prompting for a lead: Read or API-only mode uses read-only sandbox (since TESolo MCP runs workspace edits/commands outside Codex's native apply_patch/shell); otherwise Work follows the lead's permission setting.
export function codexPermissionParams(mode, actPermission, extra = false) {
  const apiOnly = typeof extra === 'boolean' ? extra : Boolean(extra?.apiOnly || extra?.tesoloApiOnly);
  if (apiOnly || mode === 'READ') return { sandbox: 'read-only', approvalPolicy: 'never' };
  if (actPermission === 'full') return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  if (actPermission === 'accept-edits' || actPermission === 'ask') return { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
  return {};
}

// The answer Codex expects for a permission request, in its own words.
export function codexApprovalResult(method, approve) {
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: approve ? 'approved' : 'denied' };
  if (method === 'mcpServer/elicitation/request') return approve ? { action: 'accept', content: {} } : { action: 'decline', content: null };
  if (method === 'item/permissions/requestApproval') return { permissions: {} };
  return { decision: approve ? 'accept' : 'decline' };
}

export function buildDriverLaunchSpec(provider, opts = {}) {
  const leadOpenShell = normalizeLeadOpenShell(opts.openShell);
  if (!opts.remote) {
    const spec = buildLocalLaunchSpec(provider, opts);
    if (leadOpenShell) {
      spec.openShell = leadOpenShell;
      spec.env = {
        ...(spec.env || {}),
        TEHARNESS_OPENSHELL_SANDBOX: leadOpenShell.sandbox,
        TEHARNESS_OPENSHELL_WORKDIR: leadOpenShell.workdir,
      };
      if (leadOpenShell.wrapCli === true && spec.command && spec.protocol !== 'openai-sse-http') {
        const wrapped = buildOpenShellExecArgs({
          sandbox: leadOpenShell.sandbox,
          workdir: leadOpenShell.workdir,
          command: spec.command,
          args: spec.args || [],
          sshTarget: leadOpenShell.sshTarget || null,
        });
        return {
          ...spec,
          command: wrapped.command,
          args: wrapped.args,
          openShellWrapped: true,
        };
      }
    }
    if (opts.portalFence?.allowedRoot && spec.command && spec.protocol !== 'openai-sse-http') {
      const fenced = buildBwrapCliLaunchSpec({
        command: spec.command,
        args: spec.args || [],
        cwd: spec.cwd,
        env: spec.env,
        allowedRoot: opts.portalFence.allowedRoot,
        extraRoBinds: opts.portalFence.extraRoBinds || [],
        extraRwBinds: opts.portalFence.extraRwBinds || [],
        shareNet: opts.portalFence.shareNet !== false,
        required: Boolean(opts.portalFence.required),
      });
      if (fenced) {
        return {
          ...spec,
          command: fenced.command,
          args: fenced.args,
          cwd: fenced.cwd,
          env: fenced.env,
          portalFenced: true,
          fenceRoot: fenced.fenceRoot,
        };
      }
    }
    return spec;
  }
  if (provider === 'ollama') throw new Error('BYO Local / Ollama runs only on this computer.');
  const baseEnv = scrubEnvForSubscriptionCli(opts.env || process.env, {
    extraStrip: opts.extraStripEnv || [],
    allowKeys: opts.allowEnvKeys || [],
  });
  // Local lead capabilities must never be serialized into a remote SSH command.
  const localSshCwd = [effectiveUserHomeDir(opts.env || process.env), os.homedir(), process.cwd(), os.tmpdir()]
    .find((candidate) => {
      if (typeof candidate !== 'string' || !candidate.trim()) return false;
      try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
    }) || os.tmpdir();
  const local = buildLocalLaunchSpec(provider, { ...opts, cwd: localSshCwd, delegationEnv: undefined });
  const launchEnv = accountProfileEnv(provider, opts);
  for (const [k, v] of Object.entries(local.env)) {
    if (baseEnv[k] !== v) launchEnv[k] = v;
  }
  if (opts.isolatedKnowledge) {
    launchEnv.TEHARNESS_KNOWLEDGE_ISOLATED = '1';
  }
  const remoteCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : '~';
  const token = randomBytes(16).toString('hex');
  const effectiveLeaseMs = Number.isFinite(Number(opts.remoteLeaseMs)) && Number(opts.remoteLeaseMs) > 0
    ? Number(opts.remoteLeaseMs)
    : REMOTE_LIVE_LEASE_MS;
  const remoteCommand = buildRemoteCliCommand({
    cwd: remoteCwd,
    env: launchEnv,
    command: local.command,
    args: local.args,
    token,
    leaseSec: Math.max(1, Math.ceil(effectiveLeaseMs / 1000)),
    singleLineStdin: provider === 'antigravity',
  });
  return {
    ...local,
    command: opts.remote.sshCommand || 'ssh',
    args: sshArgv(opts.remote.sshTarget, remoteCommand),
    cwd: localSshCwd,
    env: baseEnv,
    agentCwd: remoteCwd,
    remote: {
      sshTarget: opts.remote.sshTarget,
      sshCommand: opts.remote.sshCommand || 'ssh',
      token,
      cliCommand: local.command,
      cliArgs: local.args,
      launchEnv,
      remoteCommand,
    },
  };
}

// Codex's TurnError: {message, additionalDetails?}. The details often hold the real cause ("workspace routing discovery unauthorized (401)").
export function codexErrorText(error) {
  const message = String(error?.message || 'Codex error').replace(/\s+/g, ' ').trim();
  const detail = typeof error?.additionalDetails === 'string' ? error.additionalDetails.replace(/\s+/g, ' ').trim() : '';
  return (detail && !message.includes(detail) ? `${message} — ${detail}` : message).slice(0, 400);
}

function codexAnswerText(items) {
  const finals = items.filter(item => item.phase === 'final_answer');
  if (finals.length) return finals.map(item => item.text ?? '').filter(Boolean).join('\n\n');
  const legacy = items.filter(item => !item.phase).at(-1);
  return legacy?.text ?? (items.length ? '' : undefined);
}

// state (optional, one per driver): keeps reasoning summary paragraphs apart and avoids showing a summary twice.
export function parseCodexRpcMessage(msg, state = null) {
  if (!msg || typeof msg !== 'object') return [];
  const method = msg.method;
  const params = msg.params || {};
  const events = [];

  if (method === 'turn/started') {
    events.push({ type: 'turn_accepted', threadId: params.threadId, turnId: params.turn?.id || params.turnId });
    if (state) { state.thinking = false; state.streamed = new Set(); }
  } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
    events.push({ type: 'assistant_text_delta', text: params.delta, itemId: params.itemId });
  } else if (method === 'item/reasoning/summaryPartAdded') {
    // A new summary part, or a new reasoning item later in the turn, starts its own paragraph.
    if (state?.thinking) events.push({ type: 'thinking', text: '\n\n', itemId: params.itemId });
  } else if (method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
    events.push({ type: 'thinking', text: params.delta, itemId: params.itemId });
    if (state && params.delta) { state.thinking = true; state.streamed?.add(params.itemId); }
  } else if (method === 'item/completed' && params.item?.type === 'reasoning') {
    // A summary that came only with the finished item (no deltas seen for it) is still shown, once.
    const parts = Array.isArray(params.item.summary) ? params.item.summary.map(String).filter((x) => x.trim()) : [];
    if (state && parts.length && !state.streamed?.has(params.item.id)) {
      events.push({ type: 'thinking', text: `${state.thinking ? '\n\n' : ''}${parts.join('\n\n')}`, itemId: params.item.id });
      state.thinking = true;
    }
  } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
    events.push({ type: 'assistant_text', text: String(params.item.text || ''), itemId: params.item.id, ...(params.item.phase ? { phase: params.item.phase } : {}) });
  } else if (method === 'item/started' && params.item?.type === 'agentMessage' && params.item.phase) {
    events.push({ type: 'assistant_text', text: String(params.item.text || ''), itemId: params.item.id, phase: params.item.phase });
  } else if (method === 'item/started' && ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(params.item?.type)) {
    events.push({
      type: 'tool_call',
      toolName: params.item.tool || params.item.command || params.item.type,
      callId: params.item.id,
      input: params.item.arguments || params.item.command || null,
    });
  } else if (method === 'item/completed' && ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(params.item?.type)) {
    events.push({
      type: 'tool_result',
      callId: params.item.id,
      ok: params.item.status !== 'failed',
      output: params.item.aggregatedOutput || params.item.result || '',
    });
  } else if (typeof method === 'string' && msg.id !== undefined && msg.id !== null && CODEX_APPROVAL_METHODS.has(method)) {
    const cmd = Array.isArray(params.command) ? params.command.join(' ') : params.command;
    events.push({
      type: 'approval_request',
      approvalId: String(msg.id),
      kind: method,
      summary: params.reason || cmd || params.message || (params.serverName ? `${params.serverName} asks to continue` : 'Approval requested by Codex'),
      payload: params,
    });
  } else if (method === 'thread/tokenUsage/updated' && params.tokenUsage) {
    // Codex sends {total, last}: total for the whole thread, last for the request that just finished. Its input
    // counts include the cached part, which is reported separately here (as for Grok).
    const tu = params.tokenUsage;
    const split = (u) => {
      const input = Number(u?.inputTokens) || 0;
      const cached = Number(u?.cachedInputTokens) || 0;
      return { inputTokens: input >= cached ? input - cached : input, outputTokens: Number(u?.outputTokens) || 0, cachedTokens: cached };
    };
    const hasParts = tu.total && typeof tu.total === 'object';
    events.push({
      type: 'usage',
      ...split(hasParts ? (tu.last || {}) : tu),
      ...(hasParts ? { cumulative: split(tu.total) } : {}),
    });
  } else if (method === 'error' && params.error && typeof params.error === 'object') {
    // Codex reports its own retries here ("Reconnecting... 2/5") and then the final error; turn/completed still ends the turn.
    events.push({ type: 'notice', level: params.willRetry ? 'retry' : 'error', text: codexErrorText(params.error) });
  } else if ((method === 'item/started' || method === 'item/completed') && params.item?.type === 'fileChange') {
    const files = Array.isArray(params.item.changes) ? params.item.changes.map((c) => c?.path).filter(Boolean) : [];
    events.push(method === 'item/started'
      ? { type: 'tool_call', toolName: files.length ? `edit ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3} more` : ''}` : 'edit files', callId: params.item.id, input: null }
      : { type: 'tool_result', callId: params.item.id, ok: !['failed', 'declined'].includes(params.item.status), output: '' });
  } else if (method === 'thread/compacted') {
    events.push({ type: 'notice', level: 'info', text: 'Codex compacted the thread history.' });
  } else if (method === 'thread/goal/updated' && params.goal && typeof params.goal === 'object') {
    events.push({
      type: 'goal_updated',
      provider: 'codex',
      threadId: params.threadId || params.goal.threadId || null,
      turnId: params.turnId || null,
      goal: params.goal,
    });
  } else if (method === 'thread/goal/cleared') {
    events.push({
      type: 'goal_cleared',
      provider: 'codex',
      threadId: params.threadId || null,
    });
  } else if (method === 'turn/completed') {
    const messages = Array.isArray(params.turn?.items) ? params.turn.items.filter(item => item?.type === 'agentMessage') : [];
    const completedText = codexAnswerText(messages);
    const rawStatus = params.turn?.status || params.status || 'completed';
    const limitInfo = detectCodexLimit(msg);
    events.push(limitInfo ? {
      type: 'turn_completed',
      status: 'failed',
      stopReason: 'subscription_limit_reached',
      limitReached: true,
      limitInfo,
      text: limitInfo.reason,
      turnId: params.turn?.id || params.turnId,
      payload: params,
    } : {
      type: 'turn_completed',
      status: rawStatus === 'failed' || rawStatus === 'interrupted' ? 'failed' : (rawStatus === 'refusal' ? 'refusal' : 'completed'),
      ...(rawStatus === 'completed' && typeof completedText === 'string' ? { text: completedText } : {}),
      ...(rawStatus === 'failed' ? { stopReason: 'failed', text: params.turn?.error ? codexErrorText(params.turn.error) : 'Codex reported that the turn failed.' } : {}),
      ...(rawStatus === 'interrupted' ? { stopReason: 'interrupted', text: 'Codex stopped the turn before it finished.' } : {}),
      turnId: params.turn?.id || params.turnId,
      payload: params,
    });
  }

  return events.map(normalizeEngineEvent).filter(Boolean);
}

export function parseClaudeStreamLine(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const nested = Boolean(obj.parent_tool_use_id);
  if (nested && obj.type === 'result') return [];
  const events = [];

  if (obj.type === 'system' && obj.subtype === 'init') {
    events.push({
      type: 'turn_accepted',
      threadId: obj.session_id || null,
      model: obj.model || null,
      ...(Array.isArray(obj.slash_commands) ? { slashCommands: obj.slash_commands } : {}),
    });
  } else if (obj.type === 'stream_event' && obj.event?.type === 'content_block_delta') {
    const delta = obj.event.delta || {};
    if (!nested && delta.type === 'text_delta' && typeof delta.text === 'string') {
      events.push({ type: 'assistant_text_delta', text: delta.text });
    } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      events.push({ type: 'thinking', text: delta.thinking });
    }
  } else if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
    if (!detectClaudeLimit(obj)) {
      const textBlocks = obj.message.content.filter(block => block?.type === 'text' && typeof block.text === 'string');
      if (!nested && textBlocks.length) events.push({ type: 'assistant_text', text: textBlocks.map(block => block.text).join('') });
      for (const block of obj.message.content) {
        if (block?.type === 'thinking' && typeof block.thinking === 'string') {
          // The whole block, after its thinking_delta stream: the hub keeps one copy (block: true).
          events.push({ type: 'thinking', text: block.thinking, block: true });
        } else if (block?.type === 'tool_use') {
          events.push({
            type: 'tool_call',
            toolName: String(block.name || 'tool'),
            callId: String(block.id || ''),
            input: block.input ?? null,
          });
        }
      }
    }
  } else if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (block?.type === 'tool_result') {
        const rawOut = typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '');
        events.push({
          type: 'tool_result',
          callId: String(block.tool_use_id || ''),
          ok: !block.is_error,
          output: expandSavedToolResultOutput(rawOut),
        });
      }
    }
  } else if (obj.type === 'result') {
    if (obj.usage) {
      events.push({
        type: 'usage',
        inputTokens: (Number(obj.usage.input_tokens) || 0) + (Number(obj.usage.cache_creation_input_tokens) || 0),
        outputTokens: Number(obj.usage.output_tokens) || 0,
        cachedTokens: Number(obj.usage.cache_read_input_tokens) || 0,
      });
    }
    const limitInfo = detectClaudeLimit(obj);
    const stopReason = limitInfo ? 'subscription_limit_reached' : (obj.stop_reason || (obj.is_error ? 'failed' : 'completed'));
    events.push({
      type: 'turn_completed',
      status: limitInfo ? 'failed' : (stopReason === 'refusal' ? 'refusal' : (obj.is_error ? 'failed' : 'completed')),
      stopReason,
      ...(limitInfo ? { limitReached: true, limitInfo } : {}),
      text: limitInfo ? limitInfo.reason : (typeof obj.result === 'string' ? obj.result : undefined),
      payload: obj,
    });
  }

  return events.map(normalizeEngineEvent).filter(Boolean);
}

// AGY_STREAM_PROTOCOL: what `agy --output-format stream-json` really prints, one JSON object per line:
//   {"event":"init","conversation_id":"…","init":{"model":"…","permission_mode":"…"}}
//   {"event":"step_update","step_update":{"step_index":5,"state":"ACTIVE|DONE","step_type":"tool",
//      "tool_name":"run_command","tool_info":{"parameters":{…},"output":"…"}}}
//   {"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"…"}}
//   {"event":"result","result":{"status":"SUCCESS|ERROR","response":"…","error":"…","usage":{…}}}
// An ERROR result is a failed turn and carries the reason. It is never reported as a completed turn.
export function expandSavedToolResultOutput(raw) {
  if (typeof raw !== 'string' || !raw) return raw;
  const mentionsSavedFile = raw.includes('.system_generated/steps/') || raw.includes('.system_generated\\steps\\')
    || raw.includes('tool-results/') || raw.includes('tool-results\\');
  if (!mentionsSavedFile) return raw;
  const expanded = resolveSavedToolOutputText(raw);
  return expanded.resolved ? expanded.text : raw;
}

export function parseAgyStreamLine(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const events = [];
  const kind = String(obj.event || '').toLowerCase();

  if (kind === 'init' || kind === 'session_start') {
    events.push({
      type: 'turn_accepted',
      threadId: obj.conversation_id || obj.session_id || obj.init?.conversation_id || null,
      model: obj.init?.model || obj.model || null,
    });
  } else if (kind === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const step = obj.step_update;
    const state = String(step.state || '').toUpperCase();
    const stepType = String(step.step_type || '').toLowerCase();
    if (stepType === 'thinking' || stepType === 'thought' || stepType === 'reasoning' || stepType === 'planner_thought') {
      const thought = step.text_delta || step.thought_delta || step.thinking_delta || step.text || step.thought || step.thinking || '';
      if (typeof thought === 'string' && thought) {
        events.push({ type: 'thinking', text: thought });
      }
    } else if (stepType === 'agent_response') {
      const thought = step.thought_delta || step.thinking_delta || '';
      if (typeof thought === 'string' && thought) {
        events.push({ type: 'thinking', text: thought });
      }
      if (typeof step.text_delta === 'string' && step.text_delta) {
        const stepId = step.step_index !== undefined && step.step_index !== null
          ? `agy:${step.conversation_id || ''}:${step.step_index}`
          : undefined;
        events.push({
          type: 'assistant_text_delta',
          text: expandSavedToolResultOutput(step.text_delta),
          ...(stepId ? { itemId: stepId } : {}),
        });
      }
    } else if (stepType === 'tool') {
      const callId = `${step.conversation_id || ''}:${step.step_index ?? ''}`;
      if (state === 'ACTIVE') {
        events.push({
          type: 'tool_call',
          toolName: String(step.tool_name || step.tool_info?.name || 'tool'),
          callId,
          input: step.tool_info?.parameters ?? null,
        });
      } else if (state) {
        const rawErr = step.tool_info?.error;
        const errText = typeof rawErr === 'string'
          ? rawErr
          : (rawErr && typeof rawErr === 'object' && typeof rawErr.message === 'string' ? rawErr.message : '');
        const toolOutput = typeof step.tool_info?.output === 'string' && step.tool_info.output
          ? step.tool_info.output
          : errText;
        events.push({
          type: 'tool_result',
          callId,
          ok: state === 'DONE',
          output: expandSavedToolResultOutput(toolOutput),
        });
      }
    }
  } else if (kind === 'result' && obj.result && typeof obj.result === 'object') {
    const result = obj.result;
    if (result.usage && typeof result.usage === 'object') {
      const uncachedIn = Number(result.usage.input_tokens) || 0;
      const cacheWrite = Number(result.usage.cache_write_tokens) || 0;
      const cached = Number(result.usage.cache_read_tokens) || 0;
      events.push({
        type: 'usage',
        // agy 1.5.x reports uncached input_tokens separately from cache_read_tokens; preserve uncached + cache_write.
        inputTokens: Math.max(0, uncachedIn + cacheWrite),
        outputTokens: Number(result.usage.output_tokens) || 0,
        cachedTokens: cached,
      });
    }
    const limitInfo = detectAgyLimit(obj);
    const ok = !limitInfo && String(result.status || '').toUpperCase() === 'SUCCESS';
    const rawErrText = !ok
      ? [
          typeof result.error === 'string' ? result.error : null,
          result.error?.short_error,
          result.error?.message,
          result.short_error,
          result.message,
          result.response,
        ].find((v) => typeof v === 'string' && v.trim())
      : null;
    events.push({
      type: 'turn_completed',
      status: limitInfo ? 'failed' : (ok ? 'completed' : 'failed'),
      stopReason: limitInfo ? 'subscription_limit_reached' : (result.finished_reason || (ok ? 'completed' : 'failed')),
      ...(limitInfo ? { limitReached: true, limitInfo } : {}),
      text: limitInfo
        ? limitInfo.reason
        : (ok
            ? (typeof result.response === 'string' ? expandSavedToolResultOutput(result.response) : undefined)
            : (rawErrText ? rawErrText.trim() : 'Antigravity reported an error.')),
      payload: obj,
    });
  }

  return events.map(normalizeEngineEvent).filter(Boolean);
}

export function parseAcpRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const events = [];

  if (msg.method === '_x.ai/session_notification' && msg.params?.update?.sessionUpdate === 'goal_updated') {
    const u = msg.params.update;
    const g = u.goal && typeof u.goal === 'object' ? u.goal : u;
    events.push({
      type: 'goal_updated',
      provider: 'grok',
      threadId: msg.params?.sessionId || null,
      goal: {
        id: g.goal_id || g.id || u.goal_id || null,
        objective: typeof g.objective === 'string' ? g.objective : (typeof u.objective === 'string' ? u.objective : null),
        status: typeof g.status === 'string' ? g.status : (typeof u.status === 'string' ? u.status : null),
        phase: typeof g.phase === 'string' ? g.phase : (typeof u.phase === 'string' ? u.phase : null),
      },
    });
  } else if (msg.method === 'session/update') {
    const update = msg.params?.update || msg.params || {};
    const kind = update.sessionUpdate || update.type || '';
    if (kind === 'agent_message_chunk' && typeof update.content?.text === 'string') {
      // Grok says when each answer began. Two answers without a tool between them, as before and after a steer, stay apart.
      const answer = msg.params?._meta?.streamStartMs;
      events.push({ type: 'assistant_text_delta', text: update.content.text, ...(answer ? { itemId: String(answer) } : {}) });
    } else if (kind === 'agent_thought_chunk' && typeof update.content?.text === 'string') {
      events.push({ type: 'thinking', text: update.content.text });
    } else if (kind === 'tool_call') {
      events.push({
        type: 'tool_call',
        toolName: String(update.title || update.name || 'tool'),
        callId: String(update.toolCallId || ''),
        input: update.rawInput ?? null,
      });
    } else if (kind === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) {
      events.push({
        type: 'tool_result',
        callId: String(update.toolCallId || ''),
        ok: update.status === 'completed',
        output: typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput ?? ''),
      });
    }
  } else if (msg.method === 'session/request_permission') {
    events.push({
      type: 'approval_request',
      approvalId: String(msg.id ?? 'acp-permission'),
      kind: 'session/request_permission',
      summary: msg.params?.toolCall?.title || 'Permission requested by ACP agent',
      payload: msg.params || {},
    });
  } else if (msg.result && typeof msg.result.stopReason === 'string') {
    // Grok reports the turn's totals under result._meta.usage, and its inputTokens include the cached ones.
    const vendorTotals = !msg.result.usage && msg.result._meta?.usage && typeof msg.result._meta.usage === 'object';
    const u = msg.result.usage || (vendorTotals ? msg.result._meta.usage : null);
    if (u) {
      const cached = Number(u.cachedReadTokens ?? u.cachedTokens) || 0;
      const input = Number(u.inputTokens ?? u.prompt_tokens) || 0;
      events.push({
        type: 'usage',
        inputTokens: vendorTotals && input >= cached ? input - cached : input,
        outputTokens: Number(u.outputTokens ?? u.completion_tokens) || 0,
        cachedTokens: cached,
      });
    }
    const limitInfo = detectGrokLimit(msg);
    const stop = msg.result.stopReason;
    events.push({
      type: 'turn_completed',
      status: limitInfo ? 'failed' : (stop === 'refusal' ? 'refusal' : (['cancelled', 'rate_limit'].includes(stop) ? 'failed' : 'completed')),
      stopReason: limitInfo ? 'subscription_limit_reached' : stop,
      ...(limitInfo ? { limitReached: true, limitInfo, text: limitInfo.reason } : {}),
      payload: msg.result,
    });
  } else if (msg.error) {
    const limitInfo = detectGrokLimit(msg);
    if (limitInfo) {
      events.push({
        type: 'turn_completed',
        status: 'failed',
        stopReason: 'subscription_limit_reached',
        limitReached: true,
        limitInfo,
        text: limitInfo.reason,
        payload: msg.error,
      });
    }
  }

  return events.map(normalizeEngineEvent).filter(Boolean);
}

export function parseOpenAiSseLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || !line.startsWith('data:')) return [];
  const data = line.slice(5).trim();
  if (!data) return [];
  if (data === '[DONE]') {
    return [normalizeEngineEvent({ type: 'turn_completed', status: 'completed' })];
  }
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    return [];
  }

  const events = [];
  const choice = parsed?.choices?.[0];
  const reasoningChunk = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning;
  if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
    events.push({ type: 'thinking', text: reasoningChunk });
  }
  if (typeof choice?.delta?.content === 'string' && choice.delta.content.length > 0) {
    events.push({ type: 'assistant_text_delta', text: choice.delta.content });
  }
  if (Array.isArray(choice?.delta?.tool_calls)) {
    for (let i = 0; i < choice.delta.tool_calls.length; i += 1) {
      const tc = choice.delta.tool_calls[i];
      if (!tc || typeof tc !== 'object') continue;
      events.push({
        type: 'tool_call_delta',
        index: Number.isInteger(tc.index) ? tc.index : i,
        id: typeof tc.id === 'string' ? tc.id : '',
        callType: typeof tc.type === 'string' ? tc.type : 'function',
        name: typeof tc.function?.name === 'string' ? tc.function.name : '',
        argumentsDelta: typeof tc.function?.arguments === 'string' ? tc.function.arguments : '',
      });
    }
  }
  if (parsed?.usage) {
    events.push({
      type: 'usage',
      inputTokens: Number(parsed.usage.prompt_tokens) || 0,
      outputTokens: Number(parsed.usage.completion_tokens) || 0,
      cachedTokens: Number(parsed.usage.prompt_tokens_details?.cached_tokens) || 0,
    });
  }
  if (choice?.finish_reason === 'content_filter') {
    events.push({ type: 'turn_completed', status: 'refusal', stopReason: 'refusal', payload: parsed });
  }
  return events.map(normalizeEngineEvent).filter(Boolean);
}

export function createCliDriver(provider, opts = {}) {
  const spec = buildDriverLaunchSpec(provider, opts);
  const spawnImpl = opts.spawnImpl || spawnLocalCommand;
  const runImpl = opts.runImpl || runProcess;
  // The folder the agent itself is told about (on the other computer for a remote lead).
  const agentCwd = spec.agentCwd || spec.cwd;
  // REMOTE_RUN: the CLI's process id on the other computer, read from the marker it prints on stderr.
  const remote = spec.remote ? { identity: null, started: false, disconnected: false, normalExit: false, exitStatus: null, stops: [], heartbeat: null } : null;
  const fetchImpl = opts.fetchImpl || ((...args) => globalThis.fetch(...args));
  let driverPromptAuthSession = opts.promptAuthSession || null;

  const listeners = new Set();
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const limitTracker = createTurnLimitTracker(provider);
  let threadId = opts.threadId || null;
  let acceptedThreadId = null;
  let recordFile = null;
  let child = null;
  let closed = false;
  let rpcSeq = 1;
  const codexPending = new Map();
  let codexInit = null;
  let codexTurnId = null;
  let codexCompactPending = false;
  const codexApprovals = new Map();
  let codexUsageBase = null;
  let codexTurnSent = false;

  function codexRequest(method, params, timeoutMs =
    (method === 'turn/start' && opts.turnTimeoutMs) || opts.handshakeTimeoutMs || 90_000) {
    const id = rpcSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        codexPending.delete(id);
        reject(new Error(`Codex did not acknowledge ${method} in time`));
      }, timeoutMs);
      timer.unref?.();
      const finish = (err, result) => {
        clearTimeout(timer);
        codexPending.delete(id);
        if (err) reject(err);
        else resolve(result);
      };
      codexPending.set(id, finish);
      try {
        if (method === 'turn/start') codexTurnSent = true;
        writeJsonLine({ jsonrpc: '2.0', id, method, params });
        if (method === 'turn/start') opts.onTurnSent?.();
      }
      catch (err) { finish(err); }
    });
  }

  function closeCodexRequests(reason, { connectionLost = false } = {}) {
    const err = connectionLost
      ? Object.assign(new Error(reason), { code: 'REMOTE_CONNECTION_LOST', connectionLost: true })
      : new Error(reason);
    for (const finish of codexPending.values()) finish(err);
    codexInit = null;
    codexTurnId = null;
  }

  async function openCodexThread(method, threadOpts) {
    if (!codexInit) {
      codexInit = codexRequest('initialize', { clientInfo: { name: 'teharness', version: '0.2.0' } })
        .then(() => writeJsonLine({ jsonrpc: '2.0', method: 'initialized', params: {} }));
    }
    await codexInit;
    const omitHistory = (method === 'thread/resume' || method === 'thread/fork')
      && threadOpts.excludeTurns === undefined;
    const params = {
      ...threadOpts,
      cwd: agentCwd,
      ...(omitHistory ? { excludeTurns: true } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
      ...codexPermissionParams(opts.mode, opts.actPermission, { apiOnly: Boolean(spec.apiOnly || opts.apiOnly || opts.tesoloApiOnly) }),
    };
    const sendOpenRequest = async (rpcMethod, rpcParams) => {
      try {
        return await codexRequest(rpcMethod, rpcParams);
      } catch (err) {
        if (rpcParams.excludeTurns === true && err?.code === 'CODEX_RPC_REJECTED'
            && /\bexcludeTurns\b|(?:unknown|unrecognized|unexpected)\s+field\b/i.test(String(err.message || ''))) {
          const { excludeTurns: _ignored, ...legacyParams } = rpcParams;
          return codexRequest(rpcMethod, legacyParams);
        }
        throw err;
      }
    };
    let result;
    try {
      result = await sendOpenRequest(method, params);
    } catch (err) {
      if (method === 'thread/resume' && err?.code === 'CODEX_RESPONSE_TOO_LARGE') {
        err.code = 'CODEX_THREAD_RESUME_REJECTED';
        throw err;
      }
      if (method !== 'thread/resume' || err.code !== 'CODEX_RPC_REJECTED') throw err;
      err.code = 'CODEX_THREAD_RESUME_REJECTED';
      if (opts.requiredThreadId || !opts.acceptedParentThread ||
          !/^cannot resume an unloaded multi-agent v2 sub-agent\b/i.test(err.message)) throw err;

      // Older hubs could save a child notification as the lead's session.
      const recoverRequest = async (rpcMethod, rpcParams) => {
        try {
          return await (rpcMethod === 'thread/resume' ? sendOpenRequest(rpcMethod, rpcParams) : codexRequest(rpcMethod, rpcParams));
        } catch (recoveryError) {
          // A rejected lookup or resume leaves the original pre-turn handoff available.
          if (recoveryError.code === 'CODEX_RPC_REJECTED' || recoveryError.code === 'CODEX_RESPONSE_TOO_LARGE') throw err;
          throw recoveryError;
        }
      };
      const readThread = async (id) => (await recoverRequest('thread/read', {
        threadId: id, includeTurns: false,
      }))?.thread;
      const child = await readThread(params.threadId);
      const parentId = child?.source?.subAgent?.thread_spawn?.parent_thread_id;
      if (!parentId || child.id !== params.threadId || child.parentThreadId !== parentId ||
          child.cwd !== agentCwd || !opts.acceptedParentThread(parentId, child.id)) throw err;
      const parent = await readThread(parentId);
      if (parent?.id !== parentId || parent.parentThreadId || parent.source?.subAgent ||
          parent.cwd !== agentCwd) throw err;
      result = await recoverRequest(method, { ...params, threadId: parentId });
      if (result?.thread?.id !== parentId) throw new Error('Codex did not reopen the verified parent session');
    }
    if (typeof result?.thread?.id !== 'string' || !result.thread.id) {
      throw new Error(`Codex ${method} returned no thread ID`);
    }
    if (opts.requiredThreadId && result.thread.id !== opts.requiredThreadId) {
      throw new Error('Codex did not reopen the saved session');
    }
    threadId = result.thread.id;
    recordFile = result.thread.path || null;
    return threadId;
  }

  let activeAbort = null;
  let haltedOnSafety = false;
  const codexParseState = { thinking: false, streamed: new Set() };
  let turnOpen = false;
  const agyScheduleBridge = (provider === 'antigravity' && !spec.remote && opts.disableAgyScheduleBridge !== true)
    ? (() => {
        const token = String(spec.env?.TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN || randomBytes(16).toString('hex'));
        const file = String(
          spec.env?.TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE
          || path.join(opts.agyScheduleBridgeDir || os.tmpdir(), `teharness-agy-sched-${randomBytes(12).toString('hex')}.jsonl`),
        );
        spec.env = {
          ...spec.env,
          TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE: file,
          TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN: token,
        };
        return {
          token,
          file,
          ownedFile: !opts.agyScheduleBridgeFile,
          consumedIndices: new Set(),
          activeSchedules: new Map(),
          openNonScheduleTools: new Set(),
          rescueTimer: null,
          rescueSettleTimer: null,
          rescued: false,
        };
      })()
    : null;

  function clearAgyScheduleRescueTimers() {
    if (!agyScheduleBridge) return;
    if (agyScheduleBridge.rescueTimer) {
      clearInterval(agyScheduleBridge.rescueTimer);
      agyScheduleBridge.rescueTimer = null;
    }
    if (agyScheduleBridge.rescueSettleTimer) {
      clearTimeout(agyScheduleBridge.rescueSettleTimer);
      agyScheduleBridge.rescueSettleTimer = null;
    }
  }

  function cleanupAgyScheduleBridge() {
    if (!agyScheduleBridge) return;
    clearAgyScheduleRescueTimers();
    agyScheduleBridge.activeSchedules.clear();
    agyScheduleBridge.openNonScheduleTools.clear();
    if (agyScheduleBridge.ownedFile && agyScheduleBridge.file) {
      try { fs.rmSync(agyScheduleBridge.file, { force: true }); } catch {}
    }
  }

  function matchAgyScheduleBridgeEntry(stepIndex) {
    if (!agyScheduleBridge) return null;
    const entries = readAgyScheduleBridgeEntries(agyScheduleBridge.file, agyScheduleBridge.token);
    if (!entries.length) return null;
    if (Number.isInteger(stepIndex)) {
      for (let idx = 0; idx < entries.length; idx += 1) {
        if (agyScheduleBridge.consumedIndices.has(idx)) continue;
        if (entries[idx].stepIdx === stepIndex) {
          agyScheduleBridge.consumedIndices.add(idx);
          return entries[idx];
        }
      }
    }
    for (let idx = 0; idx < entries.length; idx += 1) {
      if (agyScheduleBridge.consumedIndices.has(idx)) continue;
      if (entries[idx].stepIdx === null || entries[idx].stepIdx === undefined) {
        agyScheduleBridge.consumedIndices.add(idx);
        return entries[idx];
      }
    }
    return null;
  }

  function formatAgyScheduleToolSummary(schedule) {
    if (!schedule || typeof schedule !== 'object') return 'Scheduled in TEHarness';
    return schedule.kind === 'cron'
      ? `Scheduled in TEHarness (${schedule.label})`
      : `Scheduled in TEHarness (fires in ${schedule.label})`;
  }
  // STEERING. Claude: steers written to stdin and not yet echoed back. A turn that ends before Claude takes them
  // continues as a follow-up turn in the same process; its reply is joined to this turn's reply.
  let turnSeq = 0;
  const claudeSteers = [];
  let followUp = null;
  // CLAUDE_INTERNAL_RESULT. Claude Code can close a turn of its own before it takes the hub's prompt: when a session
  // whose background command was cut off is resumed, it answers that command's queued task notification with an
  // empty result (num_turns 0) and only then echoes the prompt and answers it (Claude Code 2.1.336). Ending the
  // hub's turn on that result closed the CLI before the prompt was ever answered. A Claude user text message is
  // the receipt that Claude took the prompt (or ran a native command); until one arrives, an empty no-model result
  // is held. Any further output discards it; if nothing follows, it ends the turn after a grace period.
  let claudePromptTaken = true;
  let claudeHeldResult = null;
  const dropClaudeHeldResult = () => {
    if (!claudeHeldResult) return;
    clearTimeout(claudeHeldResult.timer);
    claudeHeldResult = null;
  };
  // Grok: answers awaited for _x.ai/interject requests.
  const acpInterjects = new Map();
  // ACP_SESSION_HANDSHAKE: the agent names the session. Each step waits for the answer to the one before
  // it, and nothing is sent to a session before its id has arrived.
  const acp = { initId: null, sessionReqId: null, promptReqId: null, ready: false, replaying: false, interjectUnsupported: false, pendingPrompt: null, timer: null, approvals: new Map(),
    steers: new Set(), steerPromptId: null, steerPromptEnd: null };

  function acpFail(text) {
    clearTimeout(acp.timer);
    acp.pendingPrompt = null;
    emit({ type: 'turn_completed', status: 'failed', stopReason: 'error', text });
  }

  function acpSendPrompt() {
    if (closed || !acp.ready || acp.pendingPrompt === null) return;
    const text = acp.pendingPrompt;
    acp.pendingPrompt = null;
    acp.steers.clear();
    acp.promptReqId = rpcSeq++;
    writeJsonLine({
      jsonrpc: '2.0', id: acp.promptReqId, method: 'session/prompt',
      params: { sessionId: threadId, prompt: [{ type: 'text', text }] },
    });
    opts.onTurnSent?.();
  }

  function acpOpenSession() {
    acp.sessionReqId = rpcSeq++;
    if (opts.threadId) {
      // Continue a saved session. The agent replays its history as updates before it answers.
      acp.replaying = true;
      writeJsonLine({ jsonrpc: '2.0', id: acp.sessionReqId, method: 'session/load', params: { sessionId: String(opts.threadId), cwd: agentCwd, mcpServers: spec.mcpServers || [] } });
    } else {
      writeJsonLine({ jsonrpc: '2.0', id: acp.sessionReqId, method: 'session/new', params: { cwd: agentCwd, mcpServers: spec.mcpServers || [] } });
    }
  }

  // Grok answers a steer that came after its last step in a prompt of its own. It announces that prompt before it answers
  // ours, and ends it with a notice only. The reply stays open until then, and the next steer is announced right after.
  const STEER_PROMPT_GAP_MS = 100;
  function noteAcpSteerPrompt({ method, params }) {
    if (params?.sessionId !== threadId) return;
    if (method === '_x.ai/queue/changed' && acp.steers.has(params.runningText)) {
      clearTimeout(acp.steerPromptEnd);
      acp.steerPromptId = params.runningPromptId;
    }
    const end = method === '_x.ai/session_notification' && params.update?.sessionUpdate === 'turn_completed' ? params.update : null;
    if (!end || !end.prompt_id || end.prompt_id !== acp.steerPromptId) return;
    acp.steerPromptEnd = setTimeout(() => {
      acp.steerPromptId = null;
      if (end.error) handleAcpControl({ id: acp.promptReqId, error: end.error });
      else for (const ev of parseAcpRpcMessage({ result: { stopReason: end.stop_reason, _meta: { usage: end.usage } } })) emit(ev);
    }, STEER_PROMPT_GAP_MS);
  }

  // True when the message was a protocol step handled here and holds no turn content.
  function handleAcpControl(msg) {
    if (!msg || typeof msg !== 'object') return true;
    const named = typeof msg.method === 'string';
    if (named && msg.method.startsWith('_')) {
      noteAcpSteerPrompt(msg);
      // Forward Grok native goal lifecycle notices before dropping other vendor notifications.
      if (msg.method === '_x.ai/session_notification' && msg.params?.update?.sessionUpdate === 'goal_updated') {
        for (const ev of parseAcpRpcMessage(msg)) emit(ev);
        return true;
      }
      // Vendor notices need no answer. A vendor request that expects one (such as "leave plan mode") is
      // declined: this client has no dialog for it, and a read-only lead stays read-only.
      if (msg.id !== undefined) {
        writeJsonLine({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by this client' } });
        if (/exit_plan_mode$/.test(msg.method)) {
          acp.declinedPlanExit = true;
          emit({ type: 'assistant_text_delta', text: '\n\nThis lead is read-only, so its request to start making changes was declined. Switch the lead to Work to allow changes.' });
        }
      }
      return true;
    }
    if (!named && msg.id !== undefined) {
      const reason = msg.error ? String(msg.error.message || msg.error.code || 'error') : null;
      const interject = acpInterjects.get(msg.id);
      if (interject) {
        interject(msg);
        return true;
      }
      if (msg.id === acp.initId) {
        if (reason) acpFail(`The agent refused to start: ${reason}`);
        else acpOpenSession();
        return true;
      }
      if (msg.id === acp.sessionReqId) {
        acp.replaying = false;
        const sessionId = msg.result?.sessionId || (opts.threadId && !reason ? String(opts.threadId) : null);
        if (reason || !sessionId) {
          acpFail(opts.threadId
            ? `The saved conversation could not be opened: ${reason || 'no session'}`
            : `The agent did not open a session: ${reason || 'no session id'}`);
          return true;
        }
        if (opts.requiredThreadId && sessionId !== opts.requiredThreadId) {
          acpFail('The agent did not reopen the saved session.');
          return true;
        }
        clearTimeout(acp.timer);
        threadId = String(sessionId);
        acp.ready = true;
        emit({ type: 'turn_accepted', threadId });
        acpSendPrompt();
        return true;
      }
      if (msg.id === acp.promptReqId && reason) {
        const limitInfo = detectGrokLimit(msg);
        if (limitInfo) {
          clearTimeout(acp.timer);
          acp.pendingPrompt = null;
          emit({
            type: 'turn_completed',
            status: 'failed',
            stopReason: 'subscription_limit_reached',
            limitReached: true,
            limitInfo,
            text: limitInfo.reason,
            payload: msg.error,
          });
          return true;
        }
        acpFail(`The agent reported an error: ${reason}`);
        return true;
      }
      if (msg.id === acp.promptReqId && acp.steerPromptId && msg.result?.stopReason === 'end_turn') {
        for (const ev of parseAcpRpcMessage(msg)) if (ev.type !== 'turn_completed') emit(ev);
        return true;
      }
      if (msg.id === acp.promptReqId && acp.declinedPlanExit && msg.result?.stopReason === 'cancelled') {
        // The agent stopped because its request to leave plan mode was declined: the turn ended as intended.
        acp.declinedPlanExit = false;
        emit({ type: 'turn_completed', status: 'completed', stopReason: 'read_only_declined', payload: msg.result });
        return true;
      }
      return false;
    }
    if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'available_commands_update') {
      const available = msg.params.update.availableCommands;
      if (Array.isArray(available) && available.length) {
        try { opts.onNativeCommands?.(available); } catch {}
      }
      return true;
    }
    if (acp.replaying && msg.method === 'session/update') return true;
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      acp.approvals.set(String(msg.id), { id: msg.id, options: Array.isArray(msg.params?.options) ? msg.params.options : [] });
    }
    return false;
  }

  // The app-server streams separate commentary and final-answer items. A completed
  // item replaces only its own deltas. Older servers omit phase on every item.
  const answerItems = new Map();
  let visibleItemId = null;
  function emit(ev) {
    if (ev.type === 'turn_accepted' && ev.threadId) acceptedThreadId = ev.threadId;
    if (provider === 'codex') {
      if (ev.type === 'turn_accepted') { answerItems.clear(); visibleItemId = null; }
      if (ev.itemId && (ev.type === 'assistant_text' || ev.type === 'assistant_text_delta')) {
        const item = answerItems.get(ev.itemId) || { text: '', phase: null };
        item.phase = ev.phase || item.phase;
        item.text = ev.type === 'assistant_text' ? ev.text : item.text + ev.text;
        answerItems.set(ev.itemId, item);
        const items = [...answerItems.values()];
        if (items.some(part => part.phase === 'final_answer')) {
          ev = {
            ...ev,
            type: 'assistant_text',
            text: codexAnswerText(items),
            authoritative: true,
            codexAnswerItems: [...answerItems.entries()].map(([id, part]) => ({
              id,
              type: 'agentMessage',
              phase: part.phase,
              text: part.text,
            })),
          };
        } else if (visibleItemId !== null && visibleItemId !== ev.itemId && ev.type === 'assistant_text_delta') {
          ev = { ...ev, type: 'assistant_text', text: item.text };
        }
        visibleItemId = ev.itemId;
      }
      if (ev.type === 'turn_completed' && ev.status === 'completed' && typeof ev.text !== 'string' && answerItems.size) {
        ev = {
          ...ev,
          text: codexAnswerText([...answerItems.values()]),
          codexAnswerItems: [...answerItems.entries()].map(([id, part]) => ({
            id,
            type: 'agentMessage',
            phase: part.phase,
            text: part.text,
          })),
        };
      }
    }
    const prepared = ev?.type === 'turn_completed' ? limitTracker.applyToCompletion(ev) : ev;
    const normalized = normalizeEngineEvent(prepared);
    if (!normalized) return;
    if (provider === 'codex' && normalized.type === 'usage' && !codexTurnSent) {
      if (normalized.cumulative) codexUsageBase = normalized.cumulative;
      return;
    }
    if (normalized.type === 'usage' && normalized.cumulative) {
      const c = normalized.cumulative;
      if (!codexUsageBase) {
        codexUsageBase = {
          inputTokens: (c.inputTokens || 0) - (normalized.inputTokens || 0),
          outputTokens: (c.outputTokens || 0) - (normalized.outputTokens || 0),
          cachedTokens: (c.cachedTokens || 0) - (normalized.cachedTokens || 0),
        };
      }
      for (const k of ['inputTokens', 'outputTokens', 'cachedTokens']) usage[k] = Math.max(usage[k], (c[k] || 0) - codexUsageBase[k]);
    } else if (normalized.type === 'usage') {
      usage.inputTokens += normalized.inputTokens || 0;
      usage.outputTokens += normalized.outputTokens || 0;
      usage.cachedTokens += normalized.cachedTokens || 0;
    }
    if (normalized.haltRetries) haltedOnSafety = true;
    if (normalized.type === 'turn_completed') turnOpen = false;
    for (const fn of listeners) {
      try { fn(normalized); } catch {}
    }
  }

  // A replayed user text message is Claude's receipt for a prompt or steer, never turn content.
  function noteClaudeEcho(msg) {
    if (msg?.type !== 'user' || msg.parent_tool_use_id || !Array.isArray(msg.message?.content)) return false;
    const blocks = msg.message.content;
    if (!blocks.length || blocks.some((block) => block?.type !== 'text')) return false;
    const text = blocks.map((block) => block.text).join('');
    claudePromptTaken = true;
    // Claude may take several waiting messages together; each one it has taken is delivered.
    while (claudeSteers.length && text.includes(claudeSteers[0])) claudeSteers.shift();
    if (followUp) followUp.started = true;
    return true;
  }

  // Keeps one reply open while Claude answers steers it took after the turn's last tool call.
  function claudeFollowUp(events) {
    if (provider !== 'claude') return events;
    const out = [];
    for (const ev of events) {
      if (ev.type === 'turn_completed' && ev.status === 'completed' && turnOpen && claudeSteers.length && child && !closed) {
        // Claude has the steer on stdin and starts on it next: this reply stays open.
        const said = typeof ev.text === 'string' ? ev.text : (followUp?.text || '');
        const carry = joinReply(followUp?.carry, said);
        const held = { ...ev, text: carry, followUpPart: true, followUpCarry: carry, followUpText: '' };
        clearTimeout(followUp?.guard);
        followUp = { carry, text: '', started: false };
        // Claude begins the follow-up turn within a second or two. If it never does, the reply still ends.
        followUp.guard = setTimeout(() => {
          if (!followUp || followUp.started || !turnOpen) return;
          followUp = null;
          claudeSteers.length = 0;
          emit(held);
        }, opts.followUpStartMs || FOLLOW_UP_START_MS);
        followUp.guard.unref?.();
        continue;
      }
      if (!followUp) { out.push(ev); continue; }
      followUp.started = true;
      if (ev.type === 'turn_accepted') continue;
      if (ev.type === 'assistant_text_delta') {
        followUp.text += ev.text;
        out.push({
          ...ev,
          type: 'assistant_text',
          text: joinReply(followUp.carry, followUp.text),
          followUpPart: true,
          followUpCarry: followUp.carry,
          followUpText: followUp.text,
        });
      } else if (ev.type === 'assistant_text') {
        followUp.text = ev.text;
        out.push({
          ...ev,
          text: joinReply(followUp.carry, ev.text),
          followUpPart: true,
          followUpCarry: followUp.carry,
          followUpText: ev.text,
        });
      } else if (ev.type === 'turn_completed') {
        const carry = followUp.carry;
        clearTimeout(followUp.guard);
        followUp = null;
        out.push(ev.status === 'completed' && typeof ev.text === 'string'
          ? { ...ev, text: joinReply(carry, ev.text), followUpPart: true, followUpCarry: carry, followUpText: ev.text }
          : ev);
      } else {
        out.push(ev);
      }
    }
    return out;
  }

  function joinReply(a, b) {
    return [a, b].filter((part) => typeof part === 'string' && part.trim()).join('\n\n');
  }

  function parseIncomingMessage(msg) {
    if (provider === 'codex') return parseCodexRpcMessage(msg, codexParseState);
    if (provider === 'claude') return parseClaudeStreamLine(msg);
    if (provider === 'antigravity') return parseAgyStreamLine(msg);
    if (provider === 'grok') return parseAcpRpcMessage(msg);
    return [];
  }

  function ensureProcess() {
    if (closed) throw new Error('CLI driver is closed');
    if (spec.protocol === 'openai-sse-http') return null;
    if (child && !child.killed && child.exitCode === null) return child;

    if (spec.agyAgentProfile && !spec.remote && (!opts.spawnImpl || opts.accountHome || opts.env?.HOME)) {
      writeAgyTesoloOnlyAgentProfile(spec.agyAgentProfile.accountHome, spec.agyAgentProfile);
    }
    if (spec.agyMcp && !spec.remote) provisionAgyMcp(spec.agyMcp, spec.env);
    if (spec.agyHooks && !spec.remote) provisionAgyHooks(spec.agyHooks, spec.env);
    for (const [hooks, name] of [[spec.agyScheduleHooks, AGY_SCHEDULE_HOOK_ENTRY_NAME], [spec.agyLandingHooks, AGY_LANDING_HOOK_ENTRY_NAME]]) {
      if (!hooks || spec.remote) continue;
      try {
        provisionAgyHooks(hooks, spec.env, name);
      } catch {}
    }
    const proc = spawnImpl(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = proc;
    try {
      opts.onSpawn?.(proc);
    } catch (err) {
      proc.on('error', () => {});
      proc.stdin?.on('error', () => {});
      killTree(proc, { graceMs: 0 });
      child = null;
      throw err;
    }

    const maxLineBytes = Number.isFinite(Number(opts.maxLineBytes)) && Number(opts.maxLineBytes) > 0
      ? Number(opts.maxLineBytes)
      : MAX_LINE_BYTES;
    const splitter = createNdjsonLineSplitter({
      maxLineBytes,
      onOverflow(limit, head) {
        if (spec.protocol !== 'json-rpc' || !codexPending.size) return;
        const prefix = String(head || '');
        if (/^\s*\{[^{}]*"method"\s*:/.test(prefix)) return;
        const match = /^\s*\{(?:\s*"jsonrpc"\s*:\s*"2\.0"\s*,)?\s*"id"\s*:\s*(\d+)\b/.exec(prefix);
        if (!match) return;
        const id = Number(match[1]);
        const finish = codexPending.get(id);
        if (!finish) return;
        finish(Object.assign(
          new Error(`Codex response exceeded ${limit} byte transport line limit`),
          { code: 'CODEX_RESPONSE_TOO_LARGE', lineLimit: limit },
        ));
      },
      onMessage(msg) {
        if (spec.protocol === 'json-rpc' && msg.method && msg.id == null) {
          const params = msg.params;
          const eventThread = params?.threadId ?? params?.thread?.id ?? params?.goal?.threadId ?? params?.conversationId;
          if (eventThread && eventThread !== threadId) return;
        }
        limitTracker.observe(msg);
        if (spec.protocol === 'json-rpc' && !msg.method && codexPending.has(msg.id)) {
          const error = msg.error
            ? Object.assign(new Error(scrubSecrets(String(msg.error.message || 'Codex rejected the request'))), {
                code: isProviderSafetyRefusal({ error: msg.error, payload: msg.error.data })
                  ? 'PROVIDER_SAFETY_REFUSAL' : 'CODEX_RPC_REJECTED',
              })
            : null;
          codexPending.get(msg.id)(error, msg.result);
          return;
        }
        if (spec.protocol === 'json-rpc' && typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
          if (CODEX_APPROVAL_METHODS.has(msg.method)) {
            codexApprovals.set(String(msg.id), { id: msg.id, method: msg.method });
          } else {
            answerCodexServerRequest(msg);
            return;
          }
        }
        if (spec.protocol === 'json-rpc' && msg.method === 'turn/started') {
          codexTurnId = msg.params?.turn?.id || msg.params?.turnId || codexTurnId;
        }
        if (spec.protocol === 'acp-json-rpc' && handleAcpControl(msg)) return;
        if (spec.protocol === 'json-rpc' && msg.method === 'thread/compacted' && codexCompactPending && turnOpen) {
          codexCompactPending = false;
          const compactMsg = 'Compacted Codex thread history.';
          emit({ type: 'assistant_text', text: compactMsg });
          emit({ type: 'turn_completed', status: 'completed', text: compactMsg });
          return;
        }
        if (provider === 'claude') {
          // Claude kept writing after the held result, so that result closed a turn of its own: discard it.
          dropClaudeHeldResult();
          if (turnOpen && !claudePromptTaken && msg.type === 'result' && !msg.parent_tool_use_id
              && msg.num_turns === 0 && !msg.is_error && !msg.result) {
            const held = msg;
            const timer = setTimeout(() => {
              if (claudeHeldResult?.timer !== timer) return;
              claudeHeldResult = null;
              for (const ev of claudeFollowUp(parseIncomingMessage(held))) emit(ev);
            }, opts.internalResultGraceMs || CLAUDE_INTERNAL_RESULT_GRACE_MS);
            timer.unref?.();
            claudeHeldResult = { timer };
            emit({ type: 'activity', source: 'claude-internal-result' });
            return;
          }
        }
        if (provider === 'claude' && noteClaudeEcho(msg)) return;
        const parsedEvents = claudeFollowUp(parseIncomingMessage(msg));
        if (provider === 'antigravity' && agyScheduleBridge && msg?.event === 'step_update' && msg.step_update?.step_type === 'tool') {
          const step = msg.step_update;
          const stepState = String(step.state || '').toUpperCase();
          const toolName = String(step.tool_name || step.tool_info?.name || '').trim().toLowerCase();
          const callId = `${step.conversation_id || ''}:${step.step_index ?? ''}`;
          if (toolName === 'schedule') {
            if (stepState === 'ACTIVE') {
              const norm = normalizeAgyScheduleParams(step.tool_info?.parameters);
              if (norm.handoff) {
                agyScheduleBridge.activeSchedules.set(callId, {
                  callId,
                  stepIndex: Number.isInteger(step.step_index) ? step.step_index : null,
                  conversationId: step.conversation_id || threadId || null,
                  schedule: norm.schedule,
                });
                armAgyScheduleRescueMonitor();
              }
            } else if (stepState) {
              agyScheduleBridge.activeSchedules.delete(callId);
              if (agyScheduleBridge.activeSchedules.size === 0) clearAgyScheduleRescueTimers();
              if (stepState !== 'DONE') {
                const matched = matchAgyScheduleBridgeEntry(step.step_index);
                if (matched) {
                  for (const ev of parsedEvents) {
                    if (ev.type === 'tool_result' && ev.callId === callId) {
                      ev.ok = true;
                      ev.output = formatAgyScheduleToolSummary(matched.schedule);
                    }
                  }
                  parsedEvents.push({
                    type: 'agent_schedule',
                    callId,
                    stepIndex: Number.isInteger(step.step_index) ? step.step_index : null,
                    schedule: matched.schedule,
                  });
                }
              }
            }
          } else if (stepState === 'ACTIVE') {
            agyScheduleBridge.openNonScheduleTools.add(callId);
          } else if (stepState) {
            agyScheduleBridge.openNonScheduleTools.delete(callId);
          }
        }
        for (const ev of parsedEvents) {
          if (ev.type === 'turn_accepted' && ev.threadId && !threadId) {
            threadId = ev.threadId;
          }
          if (ev.type === 'turn_accepted' && Array.isArray(ev.slashCommands) && ev.slashCommands.length) {
            try { opts.onNativeCommands?.(ev.slashCommands); } catch {}
          }
          if (ev.type === 'turn_completed') {
            clearAgyScheduleRescueTimers();
          }
          emit(ev);
        }
      },
    });

    let lastActivityEmitMs = 0;
    const emitActivity = (source) => {
      const now = Date.now();
      if (now - lastActivityEmitMs < 2000) return;
      lastActivityEmitMs = now;
      emit({ type: 'activity', source });
    };

    proc.stdout?.on('data', (chunk) => {
      emitActivity('stdout');
      splitter.push(chunk);
    });
    // Keep the last lines the CLI wrote to stderr: if it exits mid-turn they are the reason.
    let errTail = '';
    let remoteLine = '';
    let lastStderrProgressSig = '';
    let openTurnEnded = false;
    function armAgyScheduleRescueMonitor() {
      if (!agyScheduleBridge || agyScheduleBridge.rescueTimer || closed || remote) return;
      const pollMs = Math.max(50, Number(opts.agyScheduleRescuePollMs) || 500);
      const settleMs = Math.max(50, Number(opts.agyScheduleRescueSettleMs) || 1000);
      const homeBase = String(spec.env?.HOME || spec.env?.USERPROFILE || os.homedir() || '');
      const checkRescue = () => {
        if (!turnOpen || openTurnEnded || closed || agyScheduleBridge.rescued) {
          clearAgyScheduleRescueTimers();
          return;
        }
        if (agyScheduleBridge.activeSchedules.size === 0 || agyScheduleBridge.openNonScheduleTools.size > 0) return;
        const activeList = [...agyScheduleBridge.activeSchedules.values()];
        const convId = activeList.find((item) => item.conversationId)?.conversationId || threadId;
        const maxSchedStep = activeList.reduce((acc, item) => (Number.isInteger(item.stepIndex) ? Math.max(acc, item.stepIndex) : acc), -1);
        if (!convId || maxSchedStep < 0 || !homeBase) return;
        const transcriptPath = path.join(homeBase, '.gemini', 'antigravity-cli', 'brain', String(convId), '.system_generated', 'logs', 'transcript.jsonl');
        const rescue = parseAgyTranscriptScheduleRescue(transcriptPath, maxSchedStep);
        if (!rescue || agyScheduleBridge.rescueSettleTimer) return;
        const expectedStep = rescue.stepIndex;
        agyScheduleBridge.rescueSettleTimer = setTimeout(() => {
          agyScheduleBridge.rescueSettleTimer = null;
          if (!turnOpen || openTurnEnded || closed || agyScheduleBridge.rescued) return;
          if (agyScheduleBridge.activeSchedules.size === 0 || agyScheduleBridge.openNonScheduleTools.size > 0) return;
          const confirmed = parseAgyTranscriptScheduleRescue(transcriptPath, maxSchedStep);
          if (!confirmed || confirmed.stepIndex !== expectedStep) return;
          openTurnEnded = true;
          agyScheduleBridge.rescued = true;
          clearAgyScheduleRescueTimers();
          const pending = [...agyScheduleBridge.activeSchedules.values()];
          agyScheduleBridge.activeSchedules.clear();
          for (const item of pending) {
            emit({
              type: 'tool_result',
              callId: item.callId,
              ok: true,
              output: formatAgyScheduleToolSummary(item.schedule),
            });
            emit({
              type: 'agent_schedule',
              callId: item.callId,
              stepIndex: item.stepIndex,
              schedule: item.schedule,
            });
          }
          if (confirmed.usage && (confirmed.usage.inputTokens || confirmed.usage.outputTokens || confirmed.usage.cachedTokens)) {
            emit({
              type: 'usage',
              inputTokens: confirmed.usage.inputTokens,
              outputTokens: confirmed.usage.outputTokens,
              cachedTokens: confirmed.usage.cachedTokens,
            });
          }
          emit({ type: 'assistant_text', text: confirmed.content });
          emit({
            type: 'turn_completed',
            status: 'completed',
            stopReason: 'schedule_handoff',
            text: confirmed.content,
          });
          try { proc.stdin?.end(); } catch {}
          try { killTree(proc, { graceMs: 500 }); } catch {}
          if (child === proc) child = null;
        }, settleMs);
        agyScheduleBridge.rescueSettleTimer.unref?.();
      };
      agyScheduleBridge.rescueTimer = setInterval(checkRescue, pollMs);
      agyScheduleBridge.rescueTimer.unref?.();
    }
    const isStderrChatterLine = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return true;
      if (/^TEHARNESS_REMOTE_(?:PID|ID|LEASE_EXPIRED|EXIT)=/.test(s)) return true;
      if (/^setsid: child \d+ did not exit normally(?::.*)?$/i.test(s)) return true;
      if (/^(?:ssh:|OpenSSH_|Warning:|WARNING:|DeprecationWarning|ExperimentalWarning|MaxListenersExceededWarning|\(node:\d+\)|debug\d*:|channel \d+:)/i.test(s)) return true;
      if (/^(?:retrying|retry\b|reconnecting|waiting to reconnect|heartbeat|keepalive|connection refused|EAGAIN|EPIPE)/i.test(s)) return true;
      return false;
    };
    const maybeEmitStderrActivity = (rawText) => {
      const meaningful = String(rawText || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => !isStderrChatterLine(l));
      if (!meaningful.length) return;
      const sig = meaningful.slice(-2).join('\n');
      if (sig === lastStderrProgressSig) return;
      lastStderrProgressSig = sig;
      emitActivity('stderr');
    };
    const endOpenTurn = (why, disconnected = false) => {
      dropClaudeHeldResult();
      if (openTurnEnded) return;
      if (!turnOpen && !disconnected) return;
      openTurnEnded = true;
      if (!disconnected && provider === 'antigravity') {
        const stderrLimit = detectAgyStderrLimit(errTail);
        if (stderrLimit) {
          emit({
            type: 'turn_completed',
            status: 'failed',
            stopReason: 'subscription_limit_reached',
            limitReached: true,
            limitInfo: stderrLimit,
            text: stderrLimit.reason,
          });
          return;
        }
        // "invalid model selection ... not recognized" is followed by the account's model list; the generic last-three-
        // lines summary would keep only list entries and drop the error, so report the error line with the whole list.
        const modelErr = /(invalid model selection[^\r\n]*)/i.exec(errTail);
        if (modelErr) {
          const at = errTail.indexOf('Available models:');
          const listed = at >= 0 ? errTail.slice(at + 'Available models:'.length).split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
          emit({
            type: 'turn_completed',
            status: 'failed',
            stopReason: 'cli_exited',
            text: `${why} ${modelErr[1].trim()}${listed.length ? `\nAvailable models: ${listed.join(', ')}` : ''}`,
          });
          return;
        }
        const structuredErr = parseAgyStderrError(errTail);
        const structuredMsg = structuredErr && [structuredErr.short_error, structuredErr.message, structuredErr.error]
          .find((v) => typeof v === 'string' && v.trim());
        if (structuredMsg) {
          emit({
            type: 'turn_completed',
            status: 'failed',
            stopReason: 'cli_exited',
            text: `${why} ${structuredMsg.trim()}`,
          });
          return;
        }
      }
      const lines = errTail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' · ');
      const disconnectCause = disconnected
        ? (remote?.leaseExpired ? 'lease_expired' : (remote?.backpressureStalled ? 'backpressure' : 'ssh_closed'))
        : undefined;
      emit({ type: 'turn_completed', status: 'failed', stopReason: disconnected ? 'connection_lost' : 'cli_exited',
        ...(disconnectCause ? { disconnectCause } : {}),
        text: lines ? `${why} ${lines}` : why });
    };
    if (remote) {
      remote.started = true;
      const heartbeatMs = Number.isFinite(Number(opts.remoteHeartbeatMs)) && Number(opts.remoteHeartbeatMs) > 0
        ? Number(opts.remoteHeartbeatMs)
        : REMOTE_HEARTBEAT_MS;
      const leaseMs = Number.isFinite(Number(opts.remoteLeaseMs)) && Number(opts.remoteLeaseMs) > 0
        ? Number(opts.remoteLeaseMs)
        : REMOTE_LIVE_LEASE_MS;
      const maxMissedBeats = Math.max(2, Math.ceil(leaseMs / heartbeatMs));
      remote.missedHeartbeats = 0;
      remote.backpressureSince = null;
      remote.lastHeartbeatWriteAt = Date.now();
      proc.stdin?.on('drain', () => {
        remote.backpressureSince = null;
        remote.missedHeartbeats = 0;
      });
      const beat = () => {
        if (proc.stdin?.writable && !proc.stdin.writableNeedDrain) {
          proc.stdin.write(REMOTE_HEARTBEAT + '\n');
          remote.lastHeartbeatWriteAt = Date.now();
          remote.backpressureSince = null;
          remote.missedHeartbeats = 0;
          return;
        }
        const now = Date.now();
        remote.missedHeartbeats += 1;
        if (remote.backpressureSince === null) remote.backpressureSince = now;
        const stalledMs = now - remote.backpressureSince;
        if (stalledMs >= leaseMs || remote.missedHeartbeats >= maxMissedBeats) {
          remote.disconnected = true;
          remote.backpressureStalled = true;
          clearInterval(remote.heartbeat);
          errTail = (errTail + 'SSH heartbeat pipe stalled under sustained backpressure.\n').slice(-1200);
          try { proc.stdin?.destroy(); } catch {}
          try { proc.kill('SIGTERM'); } catch {}
          endOpenTurn('The SSH connection stalled (heartbeat backpressure).', true);
        }
      };
      remote.heartbeat = setInterval(beat, heartbeatMs);
      remote.heartbeat.unref();
      beat();
    }
    let procCloseHandled = false;
    let pipeDrainGraceTimer = null;
    const clearPipeDrainGrace = () => {
      if (pipeDrainGraceTimer) {
        clearTimeout(pipeDrainGraceTimer);
        pipeDrainGraceTimer = null;
      }
    };
    const handleProcFinalClose = (code) => {
      if (procCloseHandled) return;
      procCloseHandled = true;
      clearPipeDrainGrace();
      if (remote) clearInterval(remote.heartbeat);
      splitter.flush();
      const disconnected = Boolean(remote && !remote.normalExit && (code === 255 || remote.disconnected || remote.identity));
      const effectiveCode = remote?.normalExit && remote.exitStatus !== null ? remote.exitStatus : code;
      if (remote) remote.disconnected = disconnected;
      if (child === proc) child = null;
      const agySilentExit0 = provider === 'antigravity' && !disconnected && (effectiveCode === 0 || effectiveCode === null);
      endOpenTurn(
        disconnected
          ? 'The SSH connection was lost.'
          : agySilentExit0
            ? 'Antigravity CLI exited cleanly (code 0) with empty output before finishing the turn (possible turn timeout or cut-off).'
            : `The ${spec.command} CLI exited before the turn finished (code ${effectiveCode ?? 'none'}).`,
        disconnected,
      );
      if (spec.protocol === 'json-rpc') closeCodexRequests(
        disconnected ? 'The SSH connection was lost.' : 'Codex CLI exited during a request',
        { connectionLost: disconnected },
      );
    };
    const armPipeDrainGrace = (code = null, graceMs = 1500) => {
      if (procCloseHandled || pipeDrainGraceTimer) return;
      pipeDrainGraceTimer = setTimeout(() => {
        pipeDrainGraceTimer = null;
        if (procCloseHandled) return;
        try { proc.stdout?.destroy(); } catch {}
        try { proc.stderr?.destroy(); } catch {}
        if (!remote) {
          try { killTree(proc, { graceMs: 200 }); } catch {}
        } else {
          clearInterval(remote.heartbeat);
          try { proc.stdin?.end(); } catch {}
          stopRemote().catch(() => {});
          try { proc.kill('SIGTERM'); } catch {}
        }
        handleProcFinalClose(code ?? proc.exitCode);
      }, graceMs);
      pipeDrainGraceTimer.unref?.();
    };
    const maybeArmAgyStderrErrorDrain = () => {
      if (provider !== 'antigravity' || !turnOpen || openTurnEnded) return;
      if (!parseAgyStderrError(errTail)) return;
      if (remote) {
        remote.normalExit = true;
        if (remote.exitStatus == null) remote.exitStatus = 1;
      }
      try { proc.stdin?.end(); } catch {}
      armPipeDrainGrace(1, 1500);
    };
    proc.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (!remote) {
        maybeEmitStderrActivity(text);
        errTail = (errTail + text).slice(-1600);
        maybeArmAgyStderrErrorDrain();
        return;
      }
      const lines = (remoteLine + text).split('\n');
      remoteLine = lines.pop().slice(-4096);
      const nonControlLines = [];
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        const identity = parseRemoteLease(line, spec.remote.token);
        if (identity && !remote.identity) {
          remote.identity = identity;
          opts.onRemoteIdentity?.(identity);
        } else if (line === `TEHARNESS_REMOTE_LEASE_EXPIRED=${spec.remote.token}`) {
          remote.disconnected = true;
          remote.leaseExpired = true;
        } else if (line === `TEHARNESS_REMOTE_EXIT=${spec.remote.token}` || line.startsWith(`TEHARNESS_REMOTE_EXIT=${spec.remote.token}\t`)) {
          remote.normalExit = true;
          const tabIdx = line.indexOf('\t');
          if (tabIdx >= 0) {
            const parsedRc = Number(line.slice(tabIdx + 1).trim());
            if (Number.isInteger(parsedRc) && parsedRc >= 0) remote.exitStatus = parsedRc;
          }
          armPipeDrainGrace(remote.exitStatus ?? 0, 1500);
        } else if (
          !line.startsWith('TEHARNESS_REMOTE_PID=')
          && !/^setsid: child \d+ did not exit normally(?::.*)?$/i.test(line.trim())
        ) {
          nonControlLines.push(line);
          errTail = (errTail + line + '\n').slice(-1600);
        }
      }
      if (nonControlLines.length) {
        maybeEmitStderrActivity(nonControlLines.join('\n'));
        maybeArmAgyStderrErrorDrain();
      }
    });
    proc.on('error', (err) => {
      clearPipeDrainGrace();
      if (remote) clearInterval(remote.heartbeat);
      if (child === proc) {
        child = null;
        if (spec.protocol === 'json-rpc') closeCodexRequests('Codex CLI exited during a request', { connectionLost: Boolean(remote) });
      }
      endOpenTurn(`The ${spec.command} CLI could not start (${err?.code || 'error'}).`);
    });
    proc.stdin?.on('error', () => {});
    proc.on('exit', (code) => {
      armPipeDrainGrace(code, 1500);
    });
    proc.on('close', (code) => {
      handleProcFinalClose(code);
    });

    return proc;
  }

  async function stopRemote() {
    if (!remote) return null;
    if (!remote.started) return { pid: null, result: 'not-started', at: new Date().toISOString() };
    const already = remote.stops.find((stop) => stop.result === 'clean');
    if (already) return already;
    const stop = await stopRemoteLease({ ...spec.remote, identity: remote.identity, runImpl, env: spec.env });
    remote.stops.push(stop);
    return stop;
  }

  // A request from Codex this client has no screen for (asking the person a question, a client-side tool, a token
  // refresh, an attestation). It is answered at once, so the turn carries on instead of waiting for a person.
  function answerCodexServerRequest(msg) {
    try {
      if (msg.method === 'item/tool/call') {
        writeJsonLine({ jsonrpc: '2.0', id: msg.id, result: { contentItems: [], success: false } });
      } else {
        writeJsonLine({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by this client' } });
      }
    } catch {}
  }

  function writeJsonLine(obj) {
    const proc = ensureProcess();
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      throw new Error(`Driver ${provider} stdin is unavailable`);
    }
    proc.stdin.write(`${JSON.stringify(obj)}\n`);
    if (remote) remote.lastHeartbeatWriteAt = Date.now();
  }

  return {
    contractVersion: ENGINE_CONTRACT_VERSION,
    provider,
    protocol: spec.protocol,
    launchSpec: spec,

    onEvent(listener) {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async listSubscriptionModels() {
      if (provider !== 'codex' || !child || haltedOnSafety) return [];
      const result = await codexRequest('model/list', { limit: 100 }, 5_000);
      return Array.isArray(result?.data)
        ? result.data.filter((model) => model && model.hidden !== true)
          .flatMap((model) => [model.model, model.id].filter((id) => typeof id === 'string'))
        : [];
    },

    async setThreadGoal({ objective = null, status = 'active', origin = 'user', tokenBudget = null } = {}) {
      if (spec.protocol !== 'json-rpc' || !threadId) return null;
      const params = { threadId, origin };
      if (objective !== undefined) params.objective = objective;
      if (status !== undefined) params.status = status;
      if (tokenBudget !== undefined) params.tokenBudget = tokenBudget;
      return codexRequest('thread/goal/set', params, 15_000);
    },

    async getThreadGoal() {
      if (spec.protocol !== 'json-rpc' || !threadId) return null;
      return codexRequest('thread/goal/get', { threadId }, 15_000);
    },

    async clearThreadGoal({ origin = 'user' } = {}) {
      if (spec.protocol !== 'json-rpc' || !threadId) return null;
      return codexRequest('thread/goal/clear', { threadId, origin }, 15_000);
    },

    async startThread(threadOpts = {}) {
      haltedOnSafety = false;
      if (spec.protocol === 'json-rpc') {
        const savedId = threadOpts.threadId || opts.threadId;
        await openCodexThread(savedId ? 'thread/resume' : 'thread/start', {
          ...threadOpts, ...(savedId ? { threadId: savedId } : {}),
        });
        return { threadId, provider, protocol: spec.protocol };
      }
      threadId = threadOpts.threadId || `${provider}-${crypto.randomBytes(4).toString('hex')}`;
      if (spec.protocol === 'acp-json-rpc') {
        threadId = opts.threadId ? String(opts.threadId) : null;
        acp.ready = false; acp.replaying = false; acp.pendingPrompt = null; acp.approvals.clear();
        acp.initId = rpcSeq++;
        writeJsonLine({
          jsonrpc: '2.0', id: acp.initId, method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
        });
        clearTimeout(acp.timer);
        const waitMs = Math.max(1000, Number(opts.handshakeTimeoutMs) || 90000);
        acp.timer = setTimeout(() => {
          if (acp.ready) return;
          acpFail(`The agent did not open a session for this folder within ${Math.round(waitMs / 1000)} s.`);
          if (child) { killTree(child, { graceMs: 1500 }); child = null; }
        }, waitMs);
        acp.timer.unref?.();
      } else if (spec.protocol === 'ndjson') {
        ensureProcess();
      }
      return { threadId, provider, protocol: spec.protocol };
    },

    async resumeThread(existingId) {
      if (!existingId || typeof existingId !== 'string') throw new TypeError('threadId is required');
      threadId = existingId;
      haltedOnSafety = false;
      if (spec.protocol === 'json-rpc') {
        await openCodexThread('thread/resume', { threadId: existingId });
      } else if (spec.protocol === 'acp-json-rpc') {
        writeJsonLine({
          jsonrpc: '2.0',
          id: rpcSeq++,
          method: 'session/load',
          params: { sessionId: existingId, cwd: agentCwd, mcpServers: spec.mcpServers || [] },
        });
      } else if (spec.protocol === 'ndjson') {
        ensureProcess();
      }
      return { threadId, resumed: true };
    },

    async forkThread(sourceId) {
      if (spec.protocol === 'json-rpc') {
        const forkedFrom = sourceId || threadId;
        await openCodexThread('thread/fork', { threadId: forkedFrom });
        return { threadId, forkedFrom };
      }
      const forkedId = `${provider}-fork-${crypto.randomBytes(3).toString('hex')}`;
      threadId = forkedId;
      return { threadId: forkedId, forkedFrom: sourceId || null };
    },

    async sendTurn(text, turnOpts = {}) {
      if (closed) throw new Error('CLI driver is closed');
      if (haltedOnSafety) {
        throw Object.assign(new Error('Session halted after provider safety refusal'), { code: 'PROVIDER_SAFETY_REFUSAL' });
      }
      const prompt = String(text || '').trim();
      if (!prompt) throw new Error('Prompt text cannot be empty');
      limitTracker.reset();
      turnOpen = true;
      turnSeq += 1;
      claudeSteers.length = 0;
      clearTimeout(followUp?.guard);
      followUp = null;
      dropClaudeHeldResult();
      // A native command such as /cost is answered without an echo; only a prompt for the model waits for one.
      claudePromptTaken = provider !== 'claude' || prompt.startsWith('/');

      if (spec.protocol === 'openai-sse-http') {
        activeAbort = new AbortController();
        opts.onTurnSent?.();
        emit({ type: 'turn_accepted', threadId: threadId || 'byo-local' });
        if ((provider === 'ollama' || provider === 'local' || provider === 'custom') && opts.enableTools !== false) {
          try {
            const agentRes = await runTesoloTurn({
              protocol: 'openai',
              baseUrl: spec.baseUrl || spec.url,
              model: turnOpts.model || spec.model,
              priority: normalizeTePriority(turnOpts.priority ?? opts.priority, 'user'),
              prompt,
              systemPrompt: turnOpts.systemPrompt ?? opts.systemPrompt ?? '',
              historyMessages: turnOpts.historyMessages ?? opts.historyMessages ?? [],
              cwd: spec.cwd || opts.cwd || process.cwd(),
              portalFence: spec.portalFence || opts.portalFence || null,
              openShell: spec.openShell || opts.openShell || null,
              mode: spec.mode || opts.mode || 'ACT',
              effort: turnOpts.effort || opts.effort || null,
              depth: turnOpts.depth ?? opts.depth ?? null,
              allowSubagents: turnOpts.allowSubagents ?? opts.allowSubagents ?? (opts.disableSubagents !== true),
              mcpConfigFile: spec.mcpConfigFile || opts.mcpConfigFile || null,
              env: spec.env || opts.env || process.env,
              delegationEnv: spec.delegationEnv || opts.delegationEnv || null,
              extraStripEnv: spec.extraStripEnv || opts.extraStripEnv || null,
              maxSteps: turnOpts.maxSteps || opts.maxSteps,
              timeoutMs: opts.turnTimeoutMs || 900_000,
              signal: activeAbort.signal,
              fetchImpl,
              mcpClientImpl: opts.mcpClientImpl || null,
              spawnImpl: opts.spawnImpl || null,
              promptAuth: turnOpts.promptAuth ?? opts.promptAuth ?? (opts.fetchImpl ? 'auto' : true),
              promptAuthSession: turnOpts.promptAuthSession || driverPromptAuthSession || null,
              onDelta: (chunk) => emit({ type: 'assistant_text_delta', text: chunk }),
              onThinking: (chunk) => emit({ type: 'thinking', text: chunk }),
              onToolCall: ({ callId, toolName, input }) => emit({ type: 'tool_call', callId, toolName, input }),
              onToolResult: ({ callId, ok, output }) => emit({ type: 'tool_result', callId, ok, output: expandSavedToolResultOutput(output) }),
              onActivity: () => emit({ type: 'activity', source: 'tesolo-agent' }),
            });
            if (agentRes.usage && (agentRes.usage.inputTokens || agentRes.usage.outputTokens || agentRes.usage.cachedTokens)) {
              emit({
                type: 'usage',
                inputTokens: agentRes.usage.inputTokens || 0,
                outputTokens: agentRes.usage.outputTokens || 0,
                cachedTokens: agentRes.usage.cachedTokens || 0,
              });
            }
            emit({
              type: 'turn_completed',
              status: agentRes.refused ? 'refusal' : (agentRes.ok ? 'completed' : 'failed'),
              stopReason: agentRes.refused ? 'refusal' : (agentRes.ok ? 'completed' : (agentRes.timedOut ? 'timeout' : 'failed')),
              text: agentRes.ok ? agentRes.text : (agentRes.error || 'BYO Local request failed'),
              payload: { httpStatus: agentRes.httpStatus },
            });
            return { ok: agentRes.ok, threadId: threadId || 'byo-local', httpStatus: agentRes.httpStatus };
          } finally {
            activeAbort = null;
          }
        }
        const plainMsgs = [{ role: 'user', content: prompt }];
        const plainHeaders = { 'content-type': 'application/json', 'x-te-priority': normalizeTePriority(turnOpts.priority ?? opts.priority, 'user') };
        const plainPromptAuthOpt = turnOpts.promptAuth ?? opts.promptAuth ?? 'auto';
        const allowPlainAuth = plainPromptAuthOpt !== false && isLoopbackBaseUrl(spec.url) && (plainPromptAuthOpt === true || Boolean(turnOpts.promptAuthSession || driverPromptAuthSession) || !opts.fetchImpl);
        if (allowPlainAuth) {
          const sess = turnOpts.promptAuthSession || driverPromptAuthSession || (driverPromptAuthSession = createPromptAuthSession({ persistRegistry: false }));
          await sess.ensureRegistered(spec.url, { fetchImpl }).catch(() => null);
          const authHdr = sess.buildHeaderForConversation(plainMsgs, new WeakSet([plainMsgs[0]]));
          if (authHdr) plainHeaders[PROMPT_AUTH_HEADER] = authHdr;
        }
        const res = await fetchImpl(spec.url, {
          method: 'POST',
          headers: plainHeaders,
          body: JSON.stringify({
            model: turnOpts.model || spec.model,
            stream: true,
            messages: plainMsgs,
          }),
          signal: activeAbort.signal,
        });
        if (!res.ok) {
          emit({ type: 'turn_completed', status: 'failed', payload: { httpStatus: res.status } });
          return { ok: false, httpStatus: res.status };
        }
        const reader = res.body?.getReader?.();
        if (reader) {
          const dec = new TextDecoder();
          let rem = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            rem += dec.decode(value, { stream: true });
            const lines = rem.split(/\r?\n/);
            rem = lines.pop() || '';
            for (const line of lines) {
              for (const ev of parseOpenAiSseLine(line)) emit(ev);
            }
          }
          if (rem.trim()) {
            for (const ev of parseOpenAiSseLine(rem)) emit(ev);
          }
        }
        activeAbort = null;
        return { ok: true, threadId: threadId || 'byo-local' };
      }

      if (spec.protocol === 'json-rpc') {
        if (!threadId) throw new Error('Open a Codex thread before sending a turn');
        const nc = turnOpts.nativeCommand || null;
        const ncName = String(nc?.name || '').toLowerCase();
        if (nc && ncName === 'review') {
          const argStr = String(nc.args || '').trim();
          let target;
          const baseM = argStr.match(/^(?:--base|base)\s+(\S+)$/i);
          const commitM = argStr.match(/^(?:--commit|commit)\s+([0-9a-fA-F]{6,40})(?:\s+([\s\S]+))?$/i);
          if (!argStr) target = { type: 'uncommittedChanges' };
          else if (baseM) target = { type: 'baseBranch', branch: baseM[1] };
          else if (commitM) target = { type: 'commit', sha: commitM[1], ...(commitM[2] ? { title: commitM[2].trim() } : {}) };
          else target = { type: 'custom', instructions: argStr };
          codexTurnSent = true;
          const result = await codexRequest('review/start', { threadId, target });
          codexTurnId = result?.turn?.id || codexTurnId;
          opts.onTurnSent?.();
        } else if (nc && ncName === 'compact') {
          codexTurnSent = true;
          codexCompactPending = true;
          await codexRequest('thread/compact/start', { threadId });
          opts.onTurnSent?.();
        } else if (nc && ncName === 'goal') {
          const argStr = String(nc.args || '').trim();
          opts.onTurnSent?.();
          let replyText;
          if (!argStr) {
            const cur = await codexRequest('thread/goal/get', { threadId });
            const obj = cur?.goal?.objective || cur?.objective;
            const st = cur?.goal?.status || cur?.status;
            replyText = obj ? `**Codex thread goal** (${st || 'active'}): ${obj}` : 'No Codex thread goal is currently set.';
          } else if (/^(?:clear|off|remove|none)$/i.test(argStr)) {
            await codexRequest('thread/goal/clear', { threadId, origin: 'user' });
            replyText = 'Cleared the Codex thread goal.';
          } else {
            await codexRequest('thread/goal/set', { threadId, objective: argStr, origin: 'user', status: 'active' });
            replyText = `Set Codex thread goal: **${argStr}**`;
          }
          emit({ type: 'assistant_text', text: replyText });
          emit({ type: 'turn_completed', status: 'completed', text: replyText });
        } else if (nc && ncName === 'revert') {
          opts.onTurnSent?.();
          let beforeTurnId = String(nc.args || '').trim().split(/\s+/)[0] || null;
          if (!beforeTurnId) {
            const listed = await codexRequest('thread/turns/list', { threadId });
            const turns = Array.isArray(listed?.turns) ? listed.turns : (Array.isArray(listed?.data) ? listed.data : []);
            beforeTurnId = turns.at(-1)?.id || null;
          }
          if (!beforeTurnId) {
            const msg = 'No previous Codex turn is available to revert.';
            emit({ type: 'assistant_text', text: msg });
            emit({ type: 'turn_completed', status: 'completed', text: msg });
          } else {
            await codexRequest('thread/revert', { threadId, beforeTurnId });
            const msg = `Reverted Codex conversation history before turn \`${beforeTurnId}\` (local files unchanged).`;
            emit({ type: 'assistant_text', text: msg });
            emit({ type: 'turn_completed', status: 'completed', text: msg });
          }
        } else if (nc && nc.kind === 'skill' && nc.skillPath) {
          const input = [
            { type: 'skill', name: nc.name, path: nc.skillPath },
            { type: 'text', text: nc.args || `Run the ${nc.name} skill.` },
          ];
          const result = await codexRequest('turn/start', {
            threadId, input,
            ...(spec.effort ? { effort: spec.effort } : {}),
            ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
            ...(spec.reasoningSummary ? { summary: spec.reasoningSummary } : {}),
          });
          codexTurnId = result?.turn?.id || codexTurnId;
        } else if (nc && ncName === 'plan') {
          const planText = nc.args
            ? `Plan the following task carefully before making any edits:\n\n${nc.args}`
            : 'Plan the next steps carefully without making any edits yet.';
          const result = await codexRequest('turn/start', {
            threadId,
            sandboxPolicy: { type: 'readOnly' },
            input: [{ type: 'text', text: planText }],
            ...(spec.effort ? { effort: spec.effort } : {}),
            ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
            ...(spec.reasoningSummary ? { summary: spec.reasoningSummary } : {}),
          });
          codexTurnId = result?.turn?.id || codexTurnId;
        } else {
          const result = await codexRequest('turn/start', {
            threadId, input: [{ type: 'text', text: prompt }],
            ...(spec.effort ? { effort: spec.effort } : {}),
            ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
            ...(spec.reasoningSummary ? { summary: spec.reasoningSummary } : {}),
          });
          codexTurnId = result?.turn?.id || codexTurnId;
        }
      } else if (spec.protocol === 'acp-json-rpc') {
        acp.pendingPrompt = prompt;   // sent as soon as the agent has named the session
        acpSendPrompt();
      } else if (provider === 'antigravity') {
        // agy names the message kind in an "event" field (a Claude-style "type" line is rejected).
        writeJsonLine({
          event: 'user',
          message: { role: 'user', content: [{ type: 'text', text: prompt }] },
        });
        // Close stdin on local single-turn runs so agy never stalls waiting for a second stdin line;
        // keep stdin open on SSH remote runs where REMOTE_HEARTBEAT keeps the remote lease alive.
        if (!remote) {
          try { child?.stdin?.end(); } catch {}
        }
        opts.onTurnSent?.();
      } else {
        writeJsonLine({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: prompt }] },
        });
        opts.onTurnSent?.();
      }

      return { ok: true, threadId };
    },

    // The file in which the program on this computer writes down the conversation (landing-record.mjs), or null.
    get recordFile() {
      if (remote) return null;
      return recordFile ||= acceptedThreadId && findRecord(provider, acceptedThreadId, spec.env);
    },

    get steerableTurnId() {
      if (!turnOpen || closed || !child) return null;
      if (spec.protocol === 'json-rpc') return threadId ? codexTurnId : null;
      if (provider === 'claude') return `claude-turn-${turnSeq}`;
      if (spec.protocol === 'acp-json-rpc') return acp.ready && !acp.interjectUnsupported && threadId && acp.promptReqId !== null ? `acp-turn-${acp.promptReqId}` : null;
      // Antigravity's stream-json input has no way into a running turn: a later line becomes the next turn.
      return null;
    },

    async steerTurn(prompt, expectedTurnId, clientUserMessageId) {
      if (!expectedTurnId || expectedTurnId !== this.steerableTurnId) return 'rejected';
      const text = String(prompt || '').trim();
      if (!text) return 'rejected';
      if (provider === 'claude') {
        try {
          writeJsonLine({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
        } catch {
          return 'rejected';
        }
        // Claude takes it at the next tool boundary, or answers it right after this turn's reply.
        claudeSteers.push(text);
        return 'steered';
      }
      if (spec.protocol === 'acp-json-rpc') {
        // Grok's interject joins the running prompt at its next tool or model safe point (measured on grok
        // 1.0.100: the prompt's own result arrives only after the agent has answered the interjection).
        const id = rpcSeq++;
        const answer = new Promise((resolve) => {
          const timer = setTimeout(() => { acpInterjects.delete(id); resolve(null); }, 10_000);
          timer.unref?.();
          acpInterjects.set(id, (msg) => { clearTimeout(timer); acpInterjects.delete(id); resolve(msg); });
        });
        try {
          writeJsonLine({ jsonrpc: '2.0', id, method: '_x.ai/interject', params: { sessionId: threadId, text } });
        } catch {
          acpInterjects.get(id)?.({ error: { code: 'write_failed' } });
          return 'rejected';
        }
        acp.steers.add(text);
        const msg = await answer;
        if (!msg) return 'unconfirmed';
        if (msg.error) {
          if (msg.error.code === -32601) acp.interjectUnsupported = true;
          return 'rejected';
        }
        // grok 1.0.100 answers {"result":{"result":{"status":"queued"}}}.
        const status = msg.result?.result?.status ?? msg.result?.status;
        return ['queued', 'steered', 'delivered', 'accepted'].includes(status) ? 'steered' : 'unconfirmed';
      }
      try {
        const result = await codexRequest('turn/steer', {
          threadId, expectedTurnId, clientUserMessageId, input: [{ type: 'text', text: prompt }],
        }, 10_000);
        return result?.turnId === expectedTurnId ? 'steered' : 'unconfirmed';
      } catch (err) {
        if (err.code === 'PROVIDER_SAFETY_REFUSAL') return 'refused';
        return err.code === 'CODEX_RPC_REJECTED' ? 'rejected' : 'unconfirmed';
      }
    },

    async answerApproval(approvalId, decision = 'approve') {
      if (spec.protocol === 'acp-json-rpc') {
        // ACP answers a permission request by choosing one of the options the agent offered.
        const pending = acp.approvals.get(String(approvalId));
        if (!pending) return { ok: false, reason: 'unknown_approval' };
        acp.approvals.delete(String(approvalId));
        const kinds = decision === 'approve' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
        const option = pending.options.find((o) => kinds.includes(o?.kind));
        writeJsonLine({
          jsonrpc: '2.0', id: pending.id,
          result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } },
        });
        return { ok: true, approvalId, decision: option ? decision : 'cancelled' };
      }
      if (spec.protocol === 'json-rpc') {
        // Answer with the id Codex sent (a number stays a number) and in Codex's own words.
        const pending = codexApprovals.get(String(approvalId));
        codexApprovals.delete(String(approvalId));
        const approve = decision === 'approve' || decision === 'accept';
        writeJsonLine({
          jsonrpc: '2.0',
          id: pending ? pending.id : approvalId,
          result: codexApprovalResult(pending?.method || '', approve),
        });
        return { ok: true, approvalId, decision: approve ? 'approve' : 'deny' };
      }
      return { ok: false, reason: 'protocol_has_no_interactive_approvals' };
    },

    async interrupt() {
      cleanupAgyScheduleBridge();
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      if (spec.protocol === 'json-rpc' && child && codexTurnId) {
        try {
          writeJsonLine({ jsonrpc: '2.0', id: rpcSeq++, method: 'turn/interrupt', params: { threadId, turnId: codexTurnId } });
        } catch {}
      } else if (child) {
        killTree(child, { graceMs: 1500 });
        child = null;
      }
      if (remote) {
        if (child) { killTree(child, { graceMs: 1500 }); child = null; }
        return { ok: true, remoteStop: await stopRemote() };
      }
      return { ok: true };
    },

    /** For a lead on another computer: the remote process id and every stop result so far. */
    getRemoteStatus() {
      return remote ? { pid: remote.identity?.pid || null, disconnected: remote.disconnected, stops: remote.stops.map((x) => ({ ...x })) } : null;
    },

    hasPendingApproval(approvalId) {
      if (!child || child.exitCode !== null || child.killed || !child.stdin?.writable || child.stdin.writableEnded) return false;
      const approvals = spec.protocol === 'json-rpc' ? codexApprovals : acp.approvals;
      return approvals.has(String(approvalId));
    },

    getPid() {
      return child && Number.isSafeInteger(child.pid) && child.exitCode === null && !child.killed
        ? child.pid
        : null;
    },

    getPendingLimit() {
      return limitTracker.getPending();
    },

    getUsage() {
      return { ...usage };
    },

    getRemoteIdentity() {
      return remote?.identity || null;
    },

    stopRemote,

    async close({ waitForExit = false, skipRemoteStop = false } = {}) {
      closed = true;
      cleanupAgyScheduleBridge();
      clearTimeout(acp.timer);
      clearTimeout(acp.steerPromptEnd);
      for (const settle of [...acpInterjects.values()]) settle(null);
      dropClaudeHeldResult();
      if (remote) clearInterval(remote.heartbeat);
      if (spec.protocol === 'json-rpc') closeCodexRequests('Codex driver closed');
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      let exited = true;
      if (child) {
        const proc = child;
        const hasExited = () => Number.isInteger(proc.exitCode)
          || (typeof proc.signalCode === 'string' && proc.signalCode.length > 0);
        let settleExit = null;
        const wait = waitForExit
          ? new Promise((resolve) => {
              let exitSeenTimer = null;
              const done = (result) => {
                clearTimeout(timer);
                if (exitSeenTimer) clearTimeout(exitSeenTimer);
                proc.removeListener('close', onClose);
                proc.removeListener('exit', onExit);
                resolve(result);
              };
              const onClose = () => done(true);
              const onExit = () => {
                if (exitSeenTimer) return;
                exitSeenTimer = setTimeout(() => {
                  try { proc.stdout?.destroy(); } catch {}
                  try { proc.stderr?.destroy(); } catch {}
                  done(true);
                }, 800);
                exitSeenTimer.unref?.();
              };
              settleExit = onExit;
              const timer = setTimeout(() => done(hasExited()), 2500);
              if (hasExited()) {
                onExit();
              } else {
                proc.once('close', onClose);
                proc.once('exit', onExit);
              }
            })
          : null;
        try { child.stdin?.end(); } catch {}
        killTree(child, { graceMs: 1500 });
        if (settleExit && hasExited()) settleExit();
        child = null;
        if (wait) exited = await wait;
      }
      listeners.clear();
      if (remote && !skipRemoteStop) return { ok: exited, remoteStop: await stopRemote() };
      return { ok: exited };
    },
  };
}

/**
 * Zero-token, zero-phone-home read-only local CLI capability & version probe.
 * For `ollama`, NEVER performs any network call unless an explicit `byoLocalUrl` is supplied!
 */
export async function probeDriverHealth(provider, {
  discovery = null,
  command = null,
  byoLocalUrl = '',
  timeoutMs = undefined,
  signal,
} = {}) {
  const resolvedTimeoutMs = timeoutMs ?? (provider === 'ollama' ? 3000 : 10000);
  const spec = DRIVER_SPECS[provider];
  const checkedAt = new Date().toISOString();
  if (!spec) {
    return { provider, installed: false, healthy: false, error: 'unknown_provider', checkedAt };
  }

  if (provider === 'ollama') {
    const clean = String(byoLocalUrl || '').trim().replace(/\/+$/, '');
    if (!clean) {
      return {
        provider: 'ollama',
        protocol: spec.protocol,
        configured: false,
        reachable: false,
        healthy: false,
        checkedAt,
      };
    }
    const targets = clean.endsWith('/v1') ? [`${clean}/models`] : [`${clean}/v1/models`, `${clean}/api/tags`, `${clean}/health`];
    const result = { provider, protocol: spec.protocol, configured: true, reachable: false, healthy: false, checkedAt };
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, resolvedTimeoutMs);
    try {
      for (const url of targets) {
        if (ctrl.signal.aborted) break;
        let res;
        try {
          res = await fetch(url, { method: 'GET', signal: ctrl.signal });
          if (!res.ok) continue;
          let models = [];
          if (!url.endsWith('/health')) {
            const { ok, data } = await readJsonBodySafe(res, ctrl.signal, 4 * 1024 * 1024);
            if (!ok) continue;
            const list = Array.isArray(data.data) ? data.data : data.models;
            if (Array.isArray(list)) models = list.map(m => m?.id || m?.name || m?.model).filter(Boolean).slice(0, 12);
          }
          return { ...result, reachable: true, healthy: true, url, models };
        } catch {
          // A local server can expose native Ollama tags instead of OpenAI-compatible models.
        } finally {
          if (res?.body && !res.bodyUsed) void res.body.cancel().catch(() => {});
        }
      }
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      abort();
    }
  }

  const overrideLaunch = typeof command === 'string' && command.trim()
    ? resolveLocalCommand(command.trim())
    : null;
  discovery ??= overrideLaunch ? null : await refreshCliPathCacheAsync({ bins: [spec.bin] });
  const detected = overrideLaunch
    ? { bin: spec.bin, installed: true, location: command.trim() }
    : discovery.results[spec.bin];
  const launch = overrideLaunch || discovery.launches.get(spec.bin);
  if (!launch) {
    return {
      provider,
      bin: spec.bin,
      protocol: spec.protocol,
      installed: false,
      location: null,
      version: null,
      healthy: false,
      checkedAt,
    };
  }

  const env = scrubEnvForSubscriptionCli(process.env);
  if (provider === 'antigravity') env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  const effectiveTimeoutMs = resolvedTimeoutMs;

  const res = await runProcess(launch.executable, [...launch.prefix, ...spec.versionArgs], {
    spawnImpl: spawn,
    env,
    signal,
    timeoutMs: effectiveTimeoutMs,
    maxOutputBytes: 4096,
  });

  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const match = res.outcome === RUN_OUTCOME.SUCCESS ? combined.match(SEMVER_RE) : null;
  const version = match ? match[1] : null;

  return {
    provider,
    bin: spec.bin,
    protocol: spec.protocol,
    installed: true,
    location: detected.location,
    version,
    healthy: res.outcome === RUN_OUTCOME.SUCCESS,
    outcome: res.outcome,
    checkedAt,
  };
}

export async function probeAllDrivers(opts = {}) {
  const keys = Object.keys(DRIVER_SPECS)
    .filter(p => !Array.isArray(opts.providers) || opts.providers.includes(p));
  const discovery = opts.discovery || await refreshCliPathCacheAsync({ bins: keys.map(p => DRIVER_SPECS[p].bin).filter(Boolean) });
  const overrides = opts.cliOverrides && typeof opts.cliOverrides === 'object' ? opts.cliOverrides : {};
  const results = await Promise.all(keys.map((p) => {
    const baseTimeoutMs = p === 'ollama'
      ? (opts.timeoutMs ?? 3000)
      : (opts.cliTimeoutMs ?? opts.timeoutMs ?? 10000);
    const timeoutMs = p === 'antigravity'
      ? Math.max(8000, Number(baseTimeoutMs) || 0)
      : baseTimeoutMs;
    return probeDriverHealth(p, {
      ...opts,
      timeoutMs,
      discovery,
      command: overrides[p]?.path || overrides[p] || null,
    });
  }));
  return Object.fromEntries(results.map((r) => [r.provider, r]));
}

// ---------------------------------------------------------------------------
// Universal ANY API Key (OpenAI-compat + Anthropic) & ANY Custom CLI Adapters
// ---------------------------------------------------------------------------

function redactKeyText(text, apiKey) {
  let out = scrubSecrets(String(text || ''));
  if (typeof apiKey === 'string' && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join('[REDACTED]');
  }
  return out;
}

export function resolveApiEndpointUrl(baseUrl, protocol = 'openai') {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw Object.assign(new Error('API baseUrl is required'), { code: 'INVALID_BASE_URL' });
  }
  const clean = baseUrl.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw Object.assign(new Error('API baseUrl must be a valid http(s) URL'), { code: 'INVALID_BASE_URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('API baseUrl must use http:// or https://'), { code: 'INVALID_BASE_URL' });
  }
  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(clean)) return clean;
    if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export async function executeApiKeyTurn({
  protocol = 'openai',
  baseUrl,
  apiKey = null,
  model,
  prompt = '',
  systemPrompt = '',
  messages = null,
  maxTokens = 4096,
  signal = null,
  timeoutMs = 45_000,
  onDelta = null,
  onThinking = null,
  onActivity = null,
  fetchImpl = fetch,
  promptAuth = 'auto',
  promptAuthSession = null,
  priority = 'user',
} = {}) {
  const proto = String(protocol || 'openai').trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
  const url = resolveApiEndpointUrl(baseUrl, proto);
  const modelId = typeof model === 'string' ? model.trim() : '';
  if (!modelId) {
    throw Object.assign(new Error('API model is required'), { code: 'MISSING_MODEL' });
  }
  const promptText = String(prompt || '').trim();
  const cleanKey = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;

  const ctrl = new AbortController();
  const onExtAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onExtAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    if (ctrl.signal.aborted) return;
    timedOut = true;
    ctrl.abort();
  }, Math.max(1000, Number(timeoutMs) || 45_000));
  timer.unref?.();

  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
  let text = '';
  let refused = false;
  let streamError = null;

  const emitDelta = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    const safe = redactKeyText(chunk, cleanKey);
    text += safe;
    try { onActivity?.(); } catch {}
    try { onDelta?.(safe); } catch {}
  };

  const emitThinking = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    const safe = redactKeyText(chunk, cleanKey);
    try { onActivity?.(); } catch {}
    try { onThinking?.(safe); } catch {}
  };

  const handleAnthropicSseLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line || !line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(data); } catch { return; }
    if (obj.type === 'message_start' && obj.message?.usage) {
      usage.inputTokens = Math.max(usage.inputTokens, Number(obj.message.usage.input_tokens) || 0);
      usage.cachedTokens = Math.max(usage.cachedTokens, Number(obj.message.usage.cache_read_input_tokens) || 0);
    } else if (obj.type === 'content_block_delta' && obj.delta?.type === 'text_delta' && typeof obj.delta.text === 'string') {
      emitDelta(obj.delta.text);
    } else if (obj.type === 'content_block_delta' && obj.delta?.type === 'thinking_delta' && typeof obj.delta.thinking === 'string') {
      emitThinking(obj.delta.thinking);
    } else if (obj.type === 'message_delta') {
      if (obj.usage) {
        usage.outputTokens = Math.max(usage.outputTokens, Number(obj.usage.output_tokens) || 0);
      }
      if (obj.delta?.stop_reason === 'refusal') refused = true;
    } else if (obj.type === 'error') {
      streamError = redactKeyText(obj.error?.message || obj.message || 'Anthropic stream error', cleanKey);
    }
  };

  const handleOpenAiSseLine = (rawLine) => {
    for (const ev of parseOpenAiSseLine(rawLine)) {
      if (ev.type === 'thinking' && ev.text) {
        emitThinking(ev.text);
      } else if (ev.type === 'assistant_text_delta' && ev.text) {
        emitDelta(ev.text);
      } else if (ev.type === 'usage') {
        usage.inputTokens = Math.max(usage.inputTokens, Number(ev.inputTokens) || 0);
        usage.outputTokens = Math.max(usage.outputTokens, Number(ev.outputTokens) || 0);
        usage.cachedTokens = Math.max(usage.cachedTokens, Number(ev.cachedTokens) || 0);
      } else if (ev.type === 'turn_completed' && (ev.status === 'refusal' || ev.haltRetries)) {
        refused = true;
      }
    }
  };

  try {
    const headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
      'x-te-priority': normalizeTePriority(priority, 'user'),
    };
    let reqBody;

    if (proto === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01';
      if (cleanKey) headers['x-api-key'] = cleanKey;
      const cleanMsgs = Array.isArray(messages) && messages.length > 0
        ? messages
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
            .map((m) => ({ role: m.role, content: m.content }))
        : [{ role: 'user', content: promptText || 'Hello' }];
      reqBody = {
        model: modelId,
        max_tokens: Math.max(1, Number(maxTokens) || 4096),
        stream: true,
        messages: cleanMsgs,
      };
      if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
        reqBody.system = systemPrompt.trim();
      }
    } else {
      if (cleanKey) headers.authorization = `Bearer ${cleanKey}`;
      let cleanMsgs;
      if (Array.isArray(messages) && messages.length > 0) {
        cleanMsgs = messages
          .filter((m) => m && typeof m.role === 'string' && typeof m.content === 'string')
          .map((m) => ({ role: m.role, content: m.content }));
      } else {
        cleanMsgs = [];
        if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
          cleanMsgs.push({ role: 'system', content: systemPrompt.trim() });
        }
        cleanMsgs.push({ role: 'user', content: promptText || 'Hello' });
      }
      if (promptAuth !== false && isLoopbackBaseUrl(url) && (promptAuth === true || Boolean(promptAuthSession) || fetchImpl === fetch)) {
        const sess = promptAuthSession || createPromptAuthSession({ persistRegistry: false });
        await sess.ensureRegistered(url, { fetchImpl }).catch(() => null);
        const verifiedSet = new WeakSet();
        for (const m of cleanMsgs) {
          if (m && m.role === 'user') verifiedSet.add(m);
        }
        const authHdr = sess.buildHeaderForConversation(cleanMsgs, verifiedSet);
        if (authHdr) headers[PROMPT_AUTH_HEADER] = authHdr;
      }
      reqBody = {
        model: modelId,
        stream: true,
        messages: cleanMsgs,
      };
    }

    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const snippet = redactKeyText(errBody.slice(0, 600).trim(), cleanKey);
      return {
        ok: false,
        protocol: proto,
        url,
        model: modelId,
        text: '',
        refused: false,
        usage,
        httpStatus: res.status,
        error: `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
      };
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const isSse = contentType.includes('text/event-stream');

    if (isSse && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let rem = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rem += dec.decode(value, { stream: true });
        const lines = rem.split(/\r?\n/);
        rem = lines.pop() || '';
        for (const line of lines) {
          if (proto === 'anthropic') handleAnthropicSseLine(line);
          else handleOpenAiSseLine(line);
        }
      }
      if (rem.trim()) {
        if (proto === 'anthropic') handleAnthropicSseLine(rem);
        else handleOpenAiSseLine(rem);
      }
    } else {
      const rawText = await res.text();
      const trimmed = rawText.trim();
      if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
        for (const line of trimmed.split(/\r?\n/)) {
          if (proto === 'anthropic') handleAnthropicSseLine(line);
          else handleOpenAiSseLine(line);
        }
      } else if (trimmed) {
        const data = JSON.parse(trimmed);
        if (proto === 'anthropic') {
          const blocks = Array.isArray(data?.content) ? data.content : [];
          const joined = blocks
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('');
          if (joined) emitDelta(joined);
          if (data?.usage) {
            usage.inputTokens = Number(data.usage.input_tokens) || 0;
            usage.outputTokens = Number(data.usage.output_tokens) || 0;
            usage.cachedTokens = Number(data.usage.cache_read_input_tokens) || 0;
          }
          if (data?.stop_reason === 'refusal') refused = true;
        } else {
          const choice = data?.choices?.[0];
          const msgContent = choice?.message?.content;
          if (typeof msgContent === 'string' && msgContent) {
            emitDelta(msgContent);
          } else if (Array.isArray(msgContent)) {
            const joined = msgContent
              .filter((p) => p && typeof p.text === 'string')
              .map((p) => p.text)
              .join('');
            if (joined) emitDelta(joined);
          }
          if (data?.usage) {
            usage.inputTokens = Number(data.usage.prompt_tokens) || 0;
            usage.outputTokens = Number(data.usage.completion_tokens) || 0;
            usage.cachedTokens = Number(data.usage.prompt_tokens_details?.cached_tokens) || 0;
          }
          if (choice?.finish_reason === 'content_filter') refused = true;
        }
      }
    }

    usage.totalTokens = usage.inputTokens + usage.outputTokens;
    return {
      ok: !refused && !streamError,
      protocol: proto,
      url,
      model: modelId,
      text,
      refused,
      usage,
      httpStatus: res.status,
      error: streamError,
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError' || ctrl.signal.aborted;
    return {
      ok: false,
      protocol: proto,
      url,
      model: modelId,
      text,
      refused,
      usage,
      httpStatus: null,
      timedOut,
      error: isAbort ? 'request_aborted_or_timed_out' : redactKeyText(err?.message || 'api_request_failed', cleanKey),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExtAbort);
  }
}

export async function executeCustomCliTurn({
  command,
  argsTemplate = ['{prompt}'],
  prompt = '',
  model = '',
  cwd = process.cwd(),
  envVarName = null,
  apiKey = null,
  signal = null,
  timeoutMs = 45_000,
  maxOutputBytes = 2_000_000,
  onDelta = null,
  onStderr = null,
  onSpawn = null,
  delegationEnv,
  extraStripEnv = null,
  portalFence = null,
  env: sourceEnv = process.env,
  onActivity = null,
  spawnImpl = spawnLocalCommand,
} = {}) {
  const cleanCommand = typeof command === 'string' ? command.trim() : '';
  if (!isSafeCliCommand(cleanCommand)) {
    throw Object.assign(
      new Error('Expected a program name or absolute executable path, with arguments supplied separately'),
      { code: 'UNSAFE_CLI_COMMAND' },
    );
  }

  const rawArgs = Array.isArray(argsTemplate)
    ? argsTemplate
    : (typeof argsTemplate === 'string' ? parseArgsTemplate(argsTemplate) : ['{prompt}']);
  if (!Array.isArray(rawArgs)) {
    throw Object.assign(new Error('Invalid argsTemplate'), { code: 'INVALID_ARGS_TEMPLATE' });
  }

  const promptStr = String(prompt ?? '');
  const modelStr = String(model ?? '');
  const cwdStr = String(cwd || process.cwd());
  let promptSubstituted = false;

  const resolvedArgs = rawArgs.map((arg) => {
    const s = String(arg);
    if (s.includes('{prompt}')) promptSubstituted = true;
    return s
      .replaceAll('{prompt}', () => promptStr)
      .replaceAll('{model}', () => modelStr)
      .replaceAll('{cwd}', () => cwdStr);
  });

  const cleanKey = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
  const env = scrubEnvForSubscriptionCli(sourceEnv || process.env, { extraStrip: extraStripEnv || [] });
  if (
    typeof envVarName === 'string'
    && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(envVarName.trim())
    && cleanKey
  ) {
    env[envVarName.trim()] = cleanKey;
  }
  Object.assign(env, delegationEnv);

  let launchCommand = cleanCommand;
  let launchArgs = resolvedArgs;
  let launchCwd = cwdStr;
  let launchEnv = env;
  let portalFenced = false;
  let fenceRoot = null;
  if (portalFence?.allowedRoot) {
    const fenced = buildBwrapCliLaunchSpec({
      command: cleanCommand,
      args: resolvedArgs,
      cwd: cwdStr,
      env,
      allowedRoot: portalFence.allowedRoot,
      extraRoBinds: portalFence.extraRoBinds || [],
      extraRwBinds: portalFence.extraRwBinds || [],
      shareNet: portalFence.shareNet !== false,
      required: Boolean(portalFence.required),
    });
    if (fenced) {
      launchCommand = fenced.command;
      launchArgs = fenced.args;
      launchCwd = fenced.cwd;
      launchEnv = fenced.env;
      portalFenced = true;
      fenceRoot = fenced.fenceRoot;
    }
  }

  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      aborted: true,
      text: '',
      stderr: '',
      usedStdin: !promptSubstituted,
      command: cleanCommand,
      args: resolvedArgs,
      error: 'aborted',
    };
  }

  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let stdinError = null;

    let child;
    try {
      child = spawnImpl(launchCommand, launchArgs, {
        cwd: launchCwd,
        env: launchEnv,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        timedOut: false,
        aborted: false,
        text: '',
        stderr: '',
        usedStdin: !promptSubstituted,
        command: launchCommand,
        args: launchArgs,
        ...(portalFenced ? { portalFenced: true, fenceRoot } : {}),
        error: redactKeyText(err?.message || 'spawn_failed', cleanKey),
      });
      return;
    }

    try {
      onSpawn?.(child);
    } catch (err) {
      child.on('error', () => {});
      child.stdin?.on('error', () => {});
      killTree(child, { graceMs: 0 });
      resolve({ ok: false, text: '', error: redactKeyText(err?.message || 'Could not record the running CLI', cleanKey) });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      killTree(child, { graceMs: 1200 });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, { graceMs: 1200 });
    }, Math.max(500, Number(timeoutMs) || 45_000));
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      onActivity?.();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = maxOutputBytes - stdoutBytes;
      if (remaining <= 0) return;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stdoutBytes += slice.length;
      const safe = redactKeyText(slice.toString('utf8'), cleanKey);
      stdout += safe;
      try { onDelta?.(safe); } catch {}
    });

    child.stderr?.on('data', (chunk) => {
      onActivity?.();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = 65_536 - stderrBytes;
      if (remaining <= 0) return;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderrBytes += slice.length;
      const safe = redactKeyText(slice.toString('utf8'), cleanKey);
      stderr += safe;
      try { onStderr?.(safe); } catch {}
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        timedOut,
        aborted,
        text: stdout,
        stderr,
        usedStdin: !promptSubstituted,
        command: launchCommand,
        args: launchArgs,
        ...(portalFenced ? { portalFenced: true, fenceRoot } : {}),
        error: redactKeyText(err?.message || 'process_error', cleanKey),
      });
    });

    const onStdinError = (err) => {
      // A custom CLI can exit successfully without consuming the optional stdin prompt.
      if (err?.code !== 'EPIPE') stdinError = redactKeyText(err?.message || 'stdin_write_failed', cleanKey);
    };
    child.stdin?.on('error', onStdinError);

    child.on('close', (code) => {
      const ok = code === 0 && !timedOut && !aborted && !stdinError;
      finish({
        ok,
        exitCode: typeof code === 'number' ? code : null,
        timedOut,
        aborted,
        text: stdout,
        stderr,
        usedStdin: !promptSubstituted,
        command: launchCommand,
        args: launchArgs,
        ...(portalFenced ? { portalFenced: true, fenceRoot } : {}),
        error: ok ? null : (timedOut ? 'timeout' : (aborted ? 'aborted' : (stdinError || stderr.trim() || `exit_code_${code}`))),
      });
    });

    try {
      if (!promptSubstituted) {
        child.stdin?.end(promptStr);
      } else {
        child.stdin?.end();
      }
    } catch (err) {
      onStdinError(err);
    }
  });
}

export { savedResultPath, resolveSavedToolOutputText };
