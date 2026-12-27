/**
 * native-commands.mjs — Dynamic Discovery & Pass-Through Registry for Native Provider Slash Commands.
 *
 * Exposes each wrapped CLI's native slash commands & skills directly in TEHarness (TUI + GUI + Server)
 * so operators can invoke e.g. `/swarm` on Antigravity (Gemini), `/code-review` on Claude Code,
 * `/review` or `/compact` on Codex, `/deep-research` on Grok, plus user-installed skills/commands.
 *
 * Discovery is zero-token (uses official CLI protocol handshakes only, never sends an LLM turn):
 *   - antigravity (`agy`):   `agy acp` -> initialize + session/new -> `available_commands_update`
 *   - claude (`claude`):     `claude --print --input-format stream-json --output-format stream-json --verbose`
 *                            -> control_request `initialize` -> `control_response.response.response.commands`
 *   - codex (`codex`):       `codex app-server` -> initialize + `skills/list` + native app-server RPC controls
 *   - grok (`grok`):         `grok --no-auto-update agent --no-leader stdio` -> ACP `available_commands_update`
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createNdjsonLineSplitter } from './engine-drivers.mjs';
import { scrubEnvForSubscriptionCli, killTree } from './safety-guard.mjs';
import { spawnLocalCommand } from './local-command.mjs';
import { effectiveUserHomeDir, isIsolatedSeatPath } from './state-migration.mjs';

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

function normalizeNativeCliProvider(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'agy' || s === 'gemini') return 'antigravity';
  return s;
}

function isExistingLocalDirectory(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  try {
    return fs.statSync(candidate.trim()).isDirectory();
  } catch {
    return false;
  }
}

export function resolveLocalProbeCwd(cwd) {
  if (isExistingLocalDirectory(cwd)) return cwd.trim();
  for (const fallback of [effectiveUserHomeDir(), os.homedir(), process.cwd(), os.tmpdir()]) {
    if (isExistingLocalDirectory(fallback)) return fallback;
  }
  return process.cwd();
}

export const NATIVE_CLI_PROVIDERS = Object.freeze(['antigravity', 'claude', 'codex', 'grok']);

// Short slash names owned by TEHarness itself for cross-provider lead management.
// Users can still invoke a provider's native command of the same name via `/native /<cmd>` or `//<cmd>`.
export const TEHARNESS_OWNED_COMMANDS = new Set([
  '/spawn', '/new', '/resume', '/fork', '/rename', '/model', '/use',
  '/add-api', '/add-cli', '/stop', '/interrupt', '/queue', '/close', '/delete',
  '/accounts', '/telogins', '/logins', '/vault', '/settings', '/theme',
  '/effort', '/size', '/parallel', '/parallelism', '/fast', '/ultrafast', '/sidebar', '/rail',
  '/worker', '/files', '/workspace', '/workspaces', '/feedback', '/pin', '/unpin',
  '/pause', '/unpause', '/copy', '/select', '/trace', '/board', '/away', '/needs', '/tx', '/mode', '/live',
  '/side', '/pr', '/hero', '/offload', '/fleet', '/doctor', '/changes', '/changelogs', '/diffs', '/workers',
  '/routing', '/shortcuts', '/help', '/native', '/goal', '/loop', '/delay', '/schedule', '/schedules', '/scheduler', '/sheduler', '/hillclimb', '/hillcimb',
  '/monitor', '/workflows', '/hooks', '/retry', '/compact', '/clear', '/busy', '/thinking', '/cot', '/timeout',
  '/agents.md', '/agentsmd', '/nebius', '/vast', '/rentals', '/gpu-rentals',
  '/builder', '/toolbuilder', '/runtimebuilder', '/toolsengine', '/toolsenege',
  '/screen-control', '/voice',
  '/event-owner', '/eventowner', '/task-owner', '/taskowner', '/event-planner', '/eventplanner',
  '/join-teharness', '/detach-teharness', '/dock-teharness', '/pop-out', '/popout', '/pop-in', '/popin', '/tesolo', '/orch',
]);

// Commands that take a prompt/task argument by default when picked from autocomplete.
const ARG_TAKING_COMMANDS = new Set([
  'swarm', 'plan', 'goal', 'loop', 'delay', 'schedule', 'hillclimb', 'event-owner', 'task-owner', 'event-planner', 'browser', 'grill-me', 'teamwork',
  'boost', 'batch', 'deep-research', 'design', 'execute-plan', 'implement',
  'workflow', 'advisor', 'debug', 'run', 'create-skill', 'create-workflow',
]);

// Instant curated baselines (matching real live probes on agy 1.5.22, claude 2.1.335, codex 0.173.0, grok 1.0.100).
// Replaced/merged automatically whenever live zero-token discovery succeeds.
const BASELINE_COMMANDS = Object.freeze({
  antigravity: [
    { name: 'swarm', args: '<task>', desc: 'Run a native Antigravity multi-agent swarm on a shared board', kind: 'slash' },
    { name: 'plan', args: '<task>', desc: 'Plan carefully before executing a task', kind: 'slash' },
    { name: 'goal', args: '<goal>', desc: 'Run until the specified goal is completely finished', kind: 'slash' },
    { name: 'compact', args: '', desc: 'Compact the saved Antigravity conversation', kind: 'cli-subcommand' },
    { name: 'schedule', args: '<spec>', desc: 'Run an instruction on a recurring schedule or timer', kind: 'slash' },
    { name: 'browser', args: '<task>', desc: 'Invoke a browser agent for web tasks', kind: 'slash' },
    { name: 'grill-me', args: '[topic]', desc: 'Interview me to align on a plan', kind: 'slash' },
    { name: 'teamwork', args: '<task>', desc: 'Invoke a team of agents to tackle a large project', kind: 'slash' },
    { name: 'learn', args: '[notes]', desc: 'Capture reusable skills or rules from recent work', kind: 'slash' },
    { name: 'boost', args: '<task>', desc: 'Invoke the Boost multi-agent orchestrator', kind: 'slash' },
    { name: 'run-workflow', args: '<task>', desc: 'Write and run a dynamic multi-agent workflow script', kind: 'slash' },
  ],
  claude: [
    { name: 'code-review', args: '[--fix] [target]', desc: 'Review current diff, PR, branch, or path for correctness bugs', kind: 'slash' },
    { name: 'simplify', args: '[target]', desc: 'Review changed code for reuse, simplification, and efficiency', kind: 'slash' },
    { name: 'security-review', args: '', desc: 'Complete a security review of pending changes on current branch', kind: 'slash' },
    { name: 'ultrareview', args: '', desc: 'Start a cloud review agent that finds and verifies bugs in your branch', kind: 'slash' },
    { name: 'batch', args: '<instruction>', desc: 'Plan and execute a large-scale change in parallel', kind: 'slash' },
    { name: 'deep-research', args: '<topic>', desc: 'Deep research harness with parallel search and verification', kind: 'slash' },
    { name: 'verify', args: '[target]', desc: 'Verify a code change works by exercising it end to end', kind: 'slash' },
    { name: 'debug', args: '[issue]', desc: 'Enable debug logging and diagnose session issues', kind: 'slash' },
    { name: 'compact', args: '[instructions]', desc: 'Free up context by summarizing the conversation so far', kind: 'slash' },
    { name: 'clear', args: '[name]', desc: 'Start a fresh Claude session with empty context', kind: 'slash' },
    { name: 'context', args: '', desc: 'Show current Claude context window usage breakdown', kind: 'slash' },
    { name: 'init', args: '', desc: 'Initialize a CLAUDE.md file with codebase documentation', kind: 'slash' },
    { name: 'insights', args: '', desc: 'Generate a report analyzing your Claude Code sessions', kind: 'slash' },
    { name: 'recap', args: '', desc: 'Generate a one-line session recap now', kind: 'slash' },
    { name: 'loop', args: '[interval] [prompt]', desc: 'Run a prompt or slash command on a recurring interval', kind: 'slash' },
    { name: 'goal', args: '[goal]', desc: 'Set a goal — keep working until the condition is met', kind: 'slash' },
    { name: 'schedule', args: '[spec]', desc: 'Create, list, or run cloud scheduled tasks', kind: 'slash' },
    { name: 'advisor', args: '[opus|sonnet|off]', desc: 'Let Claude consult a stronger model at key moments', kind: 'slash' },
    { name: 'mcp', args: '[reconnect|enable|disable]', desc: 'Manage Claude MCP servers', kind: 'slash' },
    { name: 'usage', args: '', desc: 'Show Claude session cost and plan usage', kind: 'slash' },
    { name: 'skill-doctor', args: '', desc: 'Show unused loaded skills costing context', kind: 'slash' },
    { name: 'list-agents', args: '', desc: 'List subagents, teammates, and sessions', kind: 'slash' },
  ],
  codex: [
    { name: 'review', args: '[--base <br>|--commit <sha>|notes]', desc: 'Run native Codex code review on uncommitted changes, branch, or commit', kind: 'rpc' },
    { name: 'compact', args: '', desc: 'Compact the active Codex thread history', kind: 'rpc' },
    { name: 'goal', args: '[clear|<objective>]', desc: 'Get, set, or clear the native Codex thread goal', kind: 'rpc' },
    { name: 'revert', args: '[turnId]', desc: 'Revert persisted Codex conversation history before a turn', kind: 'rpc' },
    { name: 'plan', args: '<task>', desc: 'Run a read-only planning pass on the active Codex thread', kind: 'rpc' },
  ],
  grok: [
    { name: 'compact', args: '', desc: 'Compress Grok conversation history to save context window', kind: 'slash' },
    { name: 'code-review', args: '[target]', desc: 'Run strict maintainability code review', kind: 'slash' },
    { name: 'review', args: '[target]', desc: 'Run a reviewer subagent against your branch vs main', kind: 'slash' },
    { name: 'deep-research', args: '<topic>', desc: 'Research with bounded parallel agents and cross-checked evidence', kind: 'slash' },
    { name: 'design', args: '<topic>', desc: 'Run design-doc writer and reviewer loop', kind: 'slash' },
    { name: 'execute-plan', args: '<doc>', desc: 'Execute a PR Plan DAG from a design document', kind: 'slash' },
    { name: 'implement', args: '<task>', desc: 'Run implement-review-fix loop with subagents', kind: 'slash' },
    { name: 'goal', args: '[goal]', desc: 'Set, manage, or check an autonomous Grok goal', kind: 'slash' },
    { name: 'loop', args: '[interval] [prompt]', desc: 'Run a prompt on a recurring interval', kind: 'slash' },
    { name: 'workflow', args: '[action]', desc: 'Launch or manage a saved Grok workflow', kind: 'slash' },
    { name: 'pr-babysit', args: '[pr]', desc: 'Monitor PRs, fix CI failures, and address review comments', kind: 'slash' },
    { name: 'context', args: '', desc: 'Show Grok context window usage and session stats', kind: 'slash' },
    { name: 'memory', args: '', desc: 'Browse, view, and manage Grok memories', kind: 'slash' },
    { name: 'dream', args: '', desc: 'Run Grok memory consolidation', kind: 'slash' },
    { name: 'flush', args: '', desc: 'Flush conversation memory to disk now', kind: 'slash' },
    { name: 'session-info', args: '', desc: 'Show Grok session details (model, turns, context)', kind: 'slash' },
    { name: 'learn', args: '', desc: 'Learn from recent Grok sessions and tune setup', kind: 'slash' },
  ],
});

const BASELINE_COMMAND_NAMES_BY_PROVIDER = Object.freeze(
  Object.fromEntries(
    Object.entries(BASELINE_COMMANDS).map(([prov, list]) => [
      prov,
      new Set(list.map((c) => String(c.name || '').trim().toLowerCase()).filter(Boolean)),
    ]),
  ),
);

const KNOWN_BUILTIN_CONTROL_SLASH_NAMES = new Set([
  'compact', 'clear', 'reset', 'new', 'context', 'cost', 'usage', 'stats', 'status', 'info',
  'session-info', 'version', 'about', 'help', 'exit', 'quit', 'logout', 'login', 'auth',
  'sign-in', 'signin', 'signout', 'model', 'models', 'advisor', 'effort', 'fast', 'ultrafast',
  'vim', 'emacs', 'keybindings', 'theme', 'color', 'config', 'settings', 'permissions',
  'approvals', 'sandbox', 'trust', 'mcp', 'hooks', 'agents', 'list-agents', 'subagents',
  'plugin', 'plugins', 'ide', 'terminal-setup', 'doctor', 'skill-doctor', 'bug', 'feedback',
  'release-notes', 'changelog', 'upgrade', 'update', 'memory', 'dream', 'flush', 'undo',
  'revert', 'diff', 'fork', 'export', 'copy', 'share', 'rename', 'tag', 'resume', 'continue',
  'history', 'sessions', 'conversations', 'tasks', 'bashes', 'background', 'ps', 'kill',
  'stop', 'cancel', 'pause', 'schedule', 'loop', 'goal', 'workflow', 'add-dir', 'cwd', 'dir',
  'files', 'rate-limit-options', 'passes', 'privacy-settings', 'extra-usage', 'billing',
  'account', 'org', 'team', 'desktop', 'web', 'mobile', 'remote-control', 'install-github-app',
  'install-slack-app', 'stickers',
]);

function inferDiscoveredEntryKind(provider, name, item, source) {
  if (item?.kind && item.kind !== 'slash') return item.kind;
  if (item?.skillPath) return 'skill';
  return item?.kind || 'slash';
}

function resolveFilesystemSkillPath(provider, rawName, cwd) {
  if (typeof cwd !== 'string' || !cwd.trim() || !['antigravity', 'claude', 'grok'].includes(provider)) return null;
  const name = normalizeName(rawName);
  if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) return null;
  const low = name.toLowerCase();
  if (
    BASELINE_COMMAND_NAMES_BY_PROVIDER[provider]?.has(low)
    || TEHARNESS_OWNED_COMMANDS.has(`/${low}`)
    || KNOWN_BUILTIN_CONTROL_SLASH_NAMES.has(low)
  ) {
    return null;
  }
  const relParts = name.split(':').filter(Boolean);
  if (!relParts.length || relParts.some((p) => p === '.' || p === '..')) return null;
  const root = cwd.trim();
  const candidates = provider === 'claude'
    ? [
        `${path.join(root, '.claude', 'commands', ...relParts)}.md`,
        path.join(root, '.claude', 'skills', name, 'SKILL.md'),
        path.join(root, '.agents', 'skills', name, 'SKILL.md'),
      ]
    : provider === 'antigravity'
      ? [
          path.join(root, '.gemini', 'antigravity-cli', 'skills', name, 'SKILL.md'),
          path.join(root, '.gemini', 'skills', name, 'SKILL.md'),
          path.join(root, '.agents', 'skills', name, 'SKILL.md'),
          `${path.join(root, '.agent', 'workflows', ...relParts)}.md`,
        ]
      : [
          path.join(root, '.grok', 'skills', name, 'SKILL.md'),
          `${path.join(root, '.grok', 'commands', ...relParts)}.md`,
          path.join(root, '.agents', 'skills', name, 'SKILL.md'),
        ];
  for (const cand of candidates) {
    try {
      if (!fs.statSync(cand).isFile()) continue;
      // Only a file that really lies inside the workspace counts (no links out of it).
      const realRoot = fs.realpathSync(root);
      if (fs.realpathSync(cand).startsWith(realRoot + path.sep)) return cand;
    } catch {}
  }
  return null;
}

function cleanDesc(text, maxLen = 140) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function normalizeName(raw) {
  return String(raw || '').trim().replace(/^\/+/, '');
}

function normalizeEntry(provider, item, source = 'builtin') {
  const name = normalizeName(item?.name || item?.cmd);
  if (!name || name.startsWith('__') || /\s/.test(name)) return null;
  const cmd = `/${name}`;
  const args = String(item?.args || item?.argumentHint || '').trim().slice(0, 64);
  const desc = cleanDesc(item?.desc || item?.description || `Native ${provider} command`);
  const lowName = name.toLowerCase();
  const needsArg = typeof item?.needsArg === 'boolean'
    ? item.needsArg
    : (ARG_TAKING_COMMANDS.has(lowName) || /<[^>]+>/.test(args));
  return {
    cmd,
    name,
    provider,
    args,
    desc,
    kind: inferDiscoveredEntryKind(provider, name, item, source),
    ...(item?.skillPath ? { skillPath: String(item.skillPath) } : {}),
    needsArg,
    teharnessOwned: TEHARNESS_OWNED_COMMANDS.has(cmd.toLowerCase()),
    source,
  };
}

/**
 * Parse a user message to see if it invokes a native slash command.
 * Recognizes:
 *   - `/native /cmd args` or `/native cmd args`  -> explicit pass-through (bypasses TEHarness collisions!)
 *   - `//cmd args`                               -> explicit pass-through escape hatch
 *   - `/cmd args`                                -> direct slash invocation
 */
export function parseNativeSlashInvocation(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed.startsWith('/')) return null;

  // Explicit `/native <cmd> [args]`
  const nativeMatch = trimmed.match(/^\/native(?:\s+([\s\S]+))?$/i);
  if (nativeMatch) {
    const rest = String(nativeMatch[1] || '').trim();
    if (!rest) return { explicit: true, empty: true, cmd: '', name: '', args: '', passThroughText: '' };
    const normalized = rest.startsWith('/') ? rest : `/${rest}`;
    const m = normalized.match(/^\/([a-zA-Z0-9:._-]+)(?:\s+([\s\S]*))?$/);
    if (!m) return null;
    const name = m[1];
    const args = String(m[2] || '').trim();
    return {
      explicit: true,
      empty: false,
      cmd: `/${name}`,
      name,
      args,
      passThroughText: args ? `/${name} ${args}` : `/${name}`,
    };
  }

  // Explicit `//cmd [args]` escape hatch
  if (trimmed.startsWith('//')) {
    const m = trimmed.match(/^\/\/([a-zA-Z0-9:._-]+)(?:\s+([\s\S]*))?$/);
    if (!m) return null;
    const name = m[1];
    const args = String(m[2] || '').trim();
    return {
      explicit: true,
      empty: false,
      cmd: `/${name}`,
      name,
      args,
      passThroughText: args ? `/${name} ${args}` : `/${name}`,
    };
  }

  // Standard `/cmd [args]`
  const m = trimmed.match(/^\/([a-zA-Z0-9:._-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const name = m[1];
  const args = String(m[2] || '').trim();
  return {
    explicit: false,
    empty: false,
    cmd: `/${name}`,
    name,
    args,
    passThroughText: args ? `/${name} ${args}` : `/${name}`,
  };
}

/**
 * Zero-token protocol probes to fetch live native commands from installed CLIs.
 */
export async function probeAgyCommands({ cwd, profileDir, env: sourceEnv = process.env, timeoutMs = 8000, spawnImpl = spawn } = {}) {
  const probeCwd = resolveLocalProbeCwd(cwd);
  const env = scrubEnvForSubscriptionCli(sourceEnv);
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  const realHome = effectiveUserHomeDir(sourceEnv);
  if (realHome) env.TEHARNESS_REAL_HOME = realHome;
  if (profileDir) {
    env.HOME = profileDir;
    for (const key of SEAT_XDG_ENV_KEYS) {
      if (env[key] && !isInsideHomePrefix(env[key], profileDir)) delete env[key];
    }
    if (realHome) {
      const localBin = path.join(realHome, '.local', 'bin');
      const delim = process.platform === 'win32' ? ';' : ':';
      try {
        if (fs.existsSync(localBin)) {
          const parts = String(env.PATH || '').split(delim).filter(Boolean);
          if (!parts.includes(localBin)) env.PATH = [...parts, localBin].join(delim);
        }
      } catch {}
    }
  } else {
    if (realHome && isIsolatedSeatPath(env.HOME)) env.HOME = realHome;
    for (const key of SEAT_XDG_ENV_KEYS) {
      if (env[key] && isIsolatedSeatPath(env[key]) && !isInsideHomePrefix(env[key], env.HOME || '')) {
        delete env[key];
      }
    }
  }
  const cmd = env.TEHARNESS_AGY_BIN || 'agy';
  return new Promise((resolve) => {
    let settled = false;
    let proc = null;
    let timer = null;
    const finish = (list) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc) try { killTree(proc, { graceMs: 500 }); } catch {}
      resolve(list);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try {
      proc = spawnLocalCommand(cmd, ['acp'], { cwd: probeCwd, env, stdio: ['pipe', 'pipe', 'ignore'] }, spawnImpl);
    } catch {
      return finish(null);
    }
    let sentSession = false;
    const splitter = createNdjsonLineSplitter({
      onMessage(msg) {
        if (msg?.id === 1 && !sentSession) {
          sentSession = true;
          try {
            proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: probeCwd, mcpServers: [] } })}\n`);
          } catch { finish(null); }
        } else if (msg?.method === 'session/update' && msg?.params?.update?.sessionUpdate === 'available_commands_update') {
          const raw = Array.isArray(msg.params.update.availableCommands) ? msg.params.update.availableCommands : [];
          finish(raw.map((c) => normalizeEntry('antigravity', {
            name: c?.name,
            args: c?.input?.hint || '',
            desc: c?.description,
            kind: normalizeName(c?.name).toLowerCase() === 'compact' ? 'cli-subcommand' : 'slash',
          }, 'live')).filter(Boolean));
        } else if (msg?.id === 2 && msg?.error) {
          finish(null);
        }
      },
    });
    proc.stdout?.on('data', (chunk) => splitter.push(chunk));
    proc.on('error', () => finish(null));
    // A child that exits or closes stdin mid-handshake makes the next write fail
    // asynchronously (EPIPE); without a listener that error would crash the hub.
    proc.stdin?.on('error', () => finish(null));
    proc.on('close', () => finish(null));
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
    } catch {
      finish(null);
    }
  });
}

async function probeClaudeCommands({ cwd, profileDir, timeoutMs = 10000, spawnImpl = spawn } = {}) {
  const probeCwd = resolveLocalProbeCwd(cwd);
  const env = scrubEnvForSubscriptionCli(process.env);
  if (profileDir) env.CLAUDE_CONFIG_DIR = profileDir;
  return new Promise((resolve) => {
    let settled = false;
    let proc = null;
    let timer = null;
    const finish = (list) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc) try { killTree(proc, { graceMs: 500 }); } catch {}
      resolve(list);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try {
      proc = spawnLocalCommand('claude', [
        '--print',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--strict-mcp-config',
        '--mcp-config', '{"mcpServers":{}}',
      ], {
        cwd: probeCwd, env, stdio: ['pipe', 'pipe', 'ignore'],
      }, spawnImpl);
    } catch {
      return finish(null);
    }
    const splitter = createNdjsonLineSplitter({
      onMessage(msg) {
        if (msg?.type === 'control_response') {
          const raw = msg?.response?.response?.commands;
          if (Array.isArray(raw)) {
            finish(raw.map((c) => normalizeEntry('claude', {
              name: c?.name,
              args: c?.argumentHint || '',
              desc: c?.description,
              kind: 'slash',
            }, 'live')).filter(Boolean));
          } else {
            finish(null);
          }
        }
      },
    });
    proc.stdout?.on('data', (chunk) => splitter.push(chunk));
    proc.on('error', () => finish(null));
    // A child that exits or closes stdin mid-handshake makes the next write fail
    // asynchronously (EPIPE); without a listener that error would crash the hub.
    proc.stdin?.on('error', () => finish(null));
    proc.on('close', () => finish(null));
    try {
      proc.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } })}\n`);
    } catch {
      finish(null);
    }
  });
}

async function probeCodexCommands({ cwd, profileDir, timeoutMs = 8000, spawnImpl = spawn } = {}) {
  const probeCwd = resolveLocalProbeCwd(cwd);
  const env = scrubEnvForSubscriptionCli(process.env);
  if (profileDir) env.CODEX_HOME = profileDir;
  const base = BASELINE_COMMANDS.codex.map((c) => normalizeEntry('codex', c, 'live')).filter(Boolean);
  return new Promise((resolve) => {
    let settled = false;
    let proc = null;
    let timer = null;
    const finish = (list) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc) try { killTree(proc, { graceMs: 500 }); } catch {}
      resolve(list);
    };
    timer = setTimeout(() => finish(base), timeoutMs);
    timer.unref?.();
    try {
      proc = spawnLocalCommand('codex', ['app-server'], { cwd: probeCwd, env, stdio: ['pipe', 'pipe', 'ignore'] }, spawnImpl);
    } catch {
      return finish(base);
    }
    let sentSkills = false;
    const splitter = createNdjsonLineSplitter({
      onMessage(msg) {
        if (msg?.id === 1 && !sentSkills) {
          sentSkills = true;
          try {
            proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
            proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'skills/list', params: { cwds: [probeCwd] } })}\n`);
          } catch { finish(base); }
        } else if (msg?.id === 2) {
          const out = [...base];
          const seen = new Set(out.map((c) => c.cmd.toLowerCase()));
          const groups = Array.isArray(msg?.result?.data) ? msg.result.data : [];
          for (const g of groups) {
            for (const sk of Array.isArray(g?.skills) ? g.skills : []) {
              if (!sk || sk.enabled === false || !sk.name) continue;
              const entry = normalizeEntry('codex', {
                name: sk.name,
                args: '[prompt]',
                desc: sk.interface?.shortDescription || sk.description || `Codex skill: ${sk.name}`,
                kind: 'skill',
                skillPath: sk.path || null,
                needsArg: true,
              }, 'live');
              if (entry && !seen.has(entry.cmd.toLowerCase())) {
                seen.add(entry.cmd.toLowerCase());
                out.push(entry);
              }
            }
          }
          finish(out);
        }
      },
    });
    proc.stdout?.on('data', (chunk) => splitter.push(chunk));
    proc.on('error', () => finish(base));
    // A child that exits or closes stdin mid-handshake makes the next write fail
    // asynchronously (EPIPE); without a listener that error would crash the hub.
    proc.stdin?.on('error', () => finish(base));
    proc.on('close', () => finish(base));
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'teharness', version: '0.2.0' } } })}\n`);
    } catch {
      finish(base);
    }
  });
}

async function probeGrokCommands({ cwd, profileDir, timeoutMs = 8000, spawnImpl = spawn } = {}) {
  const probeCwd = resolveLocalProbeCwd(cwd);
  const env = scrubEnvForSubscriptionCli(process.env);
  if (profileDir) env.GROK_HOME = profileDir;
  return new Promise((resolve) => {
    let settled = false;
    let proc = null;
    let timer = null;
    const finish = (list) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc) try { killTree(proc, { graceMs: 500 }); } catch {}
      resolve(list);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try {
      proc = spawnLocalCommand('grok', ['--no-auto-update', 'agent', '--no-leader', 'stdio'], {
        cwd: probeCwd, env, stdio: ['pipe', 'pipe', 'ignore'],
      }, spawnImpl);
    } catch {
      return finish(null);
    }
    let sentNew = false;
    let initCommands = null;
    const mapGrokCommands = (raw) => (Array.isArray(raw) ? raw : []).map((c) => normalizeEntry('grok', {
      name: c?.name,
      args: c?.input?.hint || '',
      desc: c?.description,
      kind: 'slash',
    }, 'live')).filter(Boolean);
    const splitter = createNdjsonLineSplitter({
      onMessage(msg) {
        if (msg?.id === 1 && !sentNew) {
          sentNew = true;
          const metaCmds = mapGrokCommands(msg?.result?._meta?.availableCommands);
          if (metaCmds.length) initCommands = metaCmds;
          try {
            proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: probeCwd, mcpServers: [] } })}\n`);
          } catch { finish(initCommands); }
        } else if (msg?.method === 'session/update' && msg?.params?.update?.sessionUpdate === 'available_commands_update') {
          const full = mapGrokCommands(msg.params.update.availableCommands);
          finish(full.length ? full : initCommands);
        } else if (msg?.id === 2 && msg?.error) {
          finish(initCommands);
        }
      },
    });
    proc.stdout?.on('data', (chunk) => splitter.push(chunk));
    proc.on('error', () => finish(initCommands));
    // A child that exits or closes stdin mid-handshake makes the next write fail
    // asynchronously (EPIPE); without a listener that error would crash the hub.
    proc.stdin?.on('error', () => finish(initCommands));
    proc.on('close', () => finish(initCommands));
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
    } catch {
      finish(null);
    }
  });
}

function mergeWithBaseline(provider, discovered) {
  const baseList = (BASELINE_COMMANDS[provider] || []).map((c) => normalizeEntry(provider, c, 'builtin')).filter(Boolean);
  if (!Array.isArray(discovered) || !discovered.length) return baseList;
  const byCmd = new Map();
  for (const rawItem of discovered) {
    const item = rawItem?.cmd ? rawItem : normalizeEntry(provider, rawItem, 'live');
    if (!item?.cmd) continue;
    byCmd.set(item.cmd.toLowerCase(), item);
  }
  // Ensure essential built-ins (e.g. Codex RPC controls or AGY /compact) stay present if live probe omitted them.
  for (const item of baseList) {
    const key = item.cmd.toLowerCase();
    if (!byCmd.has(key)) byCmd.set(key, item);
  }
  return [...byCmd.values()];
}

export function createNativeCommandsRegistry({
  ttlMs = 5 * 60 * 1000,
  spawnImpl = spawn,
  resolveProfileDir = null,
  isProviderInstalled = null,
  probeOverride = null,
} = {}) {
  const cache = new Map(); // provider -> { commands, probedAt, cwd }
  const inflight = new Map();

  for (const provider of NATIVE_CLI_PROVIDERS) {
    cache.set(provider, {
      commands: mergeWithBaseline(provider, []),
      probedAt: null,
      cwd: null,
    });
  }

  function getCommands(provider) {
    return cache.get(normalizeNativeCliProvider(provider))?.commands || [];
  }

  function getSnapshot(providerFilter = null) {
    const providers = {};
    const probedAt = {};
    const normFilter = providerFilter ? normalizeNativeCliProvider(providerFilter) : null;
    const list = normFilter && NATIVE_CLI_PROVIDERS.includes(normFilter)
      ? [normFilter]
      : NATIVE_CLI_PROVIDERS;
    for (const p of list) {
      const entry = cache.get(p);
      providers[p] = (entry?.commands || []).map((c) => ({ ...c }));
      probedAt[p] = entry?.probedAt || null;
    }
    return { providers, probedAt };
  }

  function recordPassiveCommands(rawProvider, rawList) {
    const provider = normalizeNativeCliProvider(rawProvider);
    if (!NATIVE_CLI_PROVIDERS.includes(provider) || !Array.isArray(rawList) || !rawList.length) return;
    const normalized = rawList.map((item) => {
      if (typeof item === 'string') return normalizeEntry(provider, { name: item }, 'live');
      return normalizeEntry(provider, item, 'live');
    }).filter(Boolean);
    if (!normalized.length) return;
    const prev = cache.get(provider);
    // Preserve richer descriptions from existing cache/baseline when passive list only gave names (e.g. Claude system.init).
    const prevByCmd = new Map((prev?.commands || []).map((c) => [c.cmd.toLowerCase(), c]));
    const enriched = normalized.map((c) => {
      const old = prevByCmd.get(c.cmd.toLowerCase());
      if (old && (c.desc === `Native ${provider} command` || !c.args) && (old.desc || old.args)) {
        return { ...c, desc: c.desc !== `Native ${provider} command` ? c.desc : old.desc, args: c.args || old.args };
      }
      return c;
    });
    cache.set(provider, {
      commands: mergeWithBaseline(provider, enriched),
      probedAt: new Date().toISOString(),
      cwd: prev?.cwd || null,
    });
  }

  async function refreshProvider(rawProvider, { cwd = null, force = false } = {}) {
    const provider = normalizeNativeCliProvider(rawProvider);
    if (!NATIVE_CLI_PROVIDERS.includes(provider)) return getCommands(provider);
    if (typeof isProviderInstalled === 'function' && !isProviderInstalled(provider)) {
      return getCommands(provider);
    }
    const probeCwd = resolveLocalProbeCwd(cwd);
    const existing = cache.get(provider);
    if (!force && existing?.probedAt && (Date.now() - Date.parse(existing.probedAt)) < ttlMs
      && (!cwd || !existing.cwd || existing.cwd === probeCwd)) {
      return existing.commands;
    }
    if (inflight.has(provider)) return inflight.get(provider);

    const profileDir = typeof resolveProfileDir === 'function' ? resolveProfileDir(provider) : null;
    const run = (async () => {
      try {
        let found = null;
        if (typeof probeOverride === 'function') {
          found = await probeOverride(provider, { cwd: probeCwd, requestedCwd: cwd, profileDir });
        } else if (provider === 'antigravity') {
          found = await probeAgyCommands({ cwd: probeCwd, profileDir, spawnImpl });
        } else if (provider === 'claude') {
          found = await probeClaudeCommands({ cwd: probeCwd, profileDir, spawnImpl });
        } else if (provider === 'codex') {
          found = await probeCodexCommands({ cwd: probeCwd, profileDir, spawnImpl });
        } else if (provider === 'grok') {
          found = await probeGrokCommands({ cwd: probeCwd, profileDir, spawnImpl });
        }
        const hasFound = Array.isArray(found) && found.length > 0;
        const hadLive = Array.isArray(existing?.commands) && existing.commands.some((c) => c.source === 'live');
        const merged = (!hasFound && hadLive)
          ? existing.commands
          : mergeWithBaseline(provider, found);
        cache.set(provider, { commands: merged, probedAt: new Date().toISOString(), cwd: probeCwd });
        return merged;
      } catch {
        return existing?.commands || mergeWithBaseline(provider, []);
      } finally {
        inflight.delete(provider);
      }
    })();
    inflight.set(provider, run);
    return run;
  }

  function triggerBackgroundRefresh({ cwd = null, provider = null } = {}) {
    const normProv = provider ? normalizeNativeCliProvider(provider) : null;
    const targets = normProv && NATIVE_CLI_PROVIDERS.includes(normProv) ? [normProv] : NATIVE_CLI_PROVIDERS;
    for (const p of targets) {
      void refreshProvider(p, { cwd, force: false });
    }
  }

  function resolveForProvider(rawProvider, rawText, { cwd = null } = {}) {
    const provider = normalizeNativeCliProvider(rawProvider);
    const parsed = parseNativeSlashInvocation(rawText);
    if (!parsed || parsed.empty) return null;
    const cmds = getCommands(provider);
    const lowCmd = parsed.cmd.toLowerCase();
    let match = cmds.find((c) => c.cmd.toLowerCase() === lowCmd) || null;
    let resolvedCmd = parsed.cmd;
    let resolvedName = parsed.name;
    let passThroughText = parsed.passThroughText;
    // Allow hyphen-less shortcuts (e.g. `/codereview` -> `/code-review`, `/deepresearch` -> `/deep-research`)
    // when there is a single unambiguous native match on the active provider and no exact match.
    if (!match && !parsed.explicit) {
      const compact = lowCmd.replace(/[-_]/g, '');
      const fuzzy = cmds.filter((c) => !c.teharnessOwned && c.cmd.toLowerCase().replace(/[-_]/g, '') === compact);
      if (fuzzy.length === 1) {
        match = fuzzy[0];
        resolvedCmd = match.cmd;
        resolvedName = match.name;
        passThroughText = parsed.args ? `${match.cmd} ${parsed.args}` : match.cmd;
      }
    }
    // CLIs list workspace skills by name only, so a listed plain command may still be a skill file.
    const fsSkillPath = (!match || (match.kind === 'slash' && !match.skillPath)) ? resolveFilesystemSkillPath(provider, resolvedName, cwd) : null;
    return {
      ...parsed,
      cmd: resolvedCmd,
      name: resolvedName,
      passThroughText,
      known: Boolean(match || fsSkillPath),
      kind: fsSkillPath ? 'skill' : (match?.kind || 'slash'),
      skillPath: match?.skillPath || fsSkillPath || null,
      desc: match?.desc || '',
      argsHint: match?.args || '',
    };
  }

  function providersSupportingCommand(cmdName) {
    const target = `/${normalizeName(cmdName)}`.toLowerCase();
    const out = [];
    for (const p of NATIVE_CLI_PROVIDERS) {
      const hit = getCommands(p).find((c) => c.cmd.toLowerCase() === target);
      if (hit) out.push(p);
    }
    return out;
  }

  return {
    getCommands,
    getSnapshot,
    recordPassiveCommands,
    refreshProvider,
    triggerBackgroundRefresh,
    resolveForProvider,
    providersSupportingCommand,
  };
}
