// tesolo-loop-helpers.mjs — extracted verbatim from tesolo-agent.mjs

import { scrubSecrets } from './safety-guard.mjs';
import path from 'node:path';
import { buildOpenShellPromptHint } from './lead-openshell.mjs';
import { CANONICAL_OPENING_BASE, CANONICAL_OPENING_PROMPT, PROMPT_AUTH_HEADER, isLoopbackBaseUrl } from './prompt-auth.mjs';
import { DEFAULT_SEGMENT_DELIMITER } from './response-segments.mjs';
export { CANONICAL_OPENING_BASE, CANONICAL_OPENING_PROMPT };

export function findUnclosedToolCallMarkup(text) {
  if (typeof text !== 'string' || !text) return -1;
  let start = -1;
  const tc = text.lastIndexOf('<tool_call>');
  if (tc >= 0 && !text.includes('</tool_call>', tc)) {
    start = tc;
  } else {
    const fn = text.lastIndexOf('<function=');
    if (fn > tc && !text.includes('</function>', fn)) start = fn;
  }
  if (start < 0) return -1;
  // Prose that quotes the tag inside backticks is not a tool call.
  if (/`[^`\n]*$/.test(text.slice(0, start))) return -1;
  return start;
}

export function findRepeatedReplySection(text) {
  const str = typeof text === 'string' ? text : '';
  const parts = str.split(DEFAULT_SEGMENT_DELIMITER);
  const n = parts.length;
  if (n < 2) return { at: -1, held: str.length };
  const tailStart = str.length - parts[n - 1].length;
  const prev = parts[n - 2].trim();
  if (n >= 3 && prev && prev === parts[n - 3].trim()) {
    return { at: tailStart - parts[n - 2].length - 2 * DEFAULT_SEGMENT_DELIMITER.length, held: tailStart };
  }
  return { at: -1, held: prev && (prev + DEFAULT_SEGMENT_DELIMITER).startsWith(parts[n - 1].trimStart()) ? tailStart : str.length };
}

const DEFAULT_HISTORY_MAX_TURNS = 16;

const DEFAULT_HISTORY_MAX_CHARS = 32_000;

const MAX_SINGLE_HISTORY_MSG_CHARS = 8_000;

const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 4;

const MAX_CONCURRENT_SUBAGENTS = 16;

const DEFAULT_SUBAGENT_MAX_STEPS = 24;

const MAX_SUBAGENT_STEPS = 80;

const DEFAULT_SUBAGENT_SOFT_BUDGET_SEC = 240;

const MAX_SUBAGENT_SOFT_BUDGET_SEC = 900;

const DEFAULT_COMPACT_THRESHOLD_CHARS = 209_712;

const COMPACT_MIN_TOOL_CHARS = 1_400;

const COMPACT_HEAD_CHARS = 700;

const COMPACT_TAIL_CHARS = 400;

const COMPACT_KEEP_RECENT_MESSAGES = 4;

export function resolveAgentApiUrl(baseUrl, protocol = 'openai') {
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

export function isToolsUnsupportedError(httpStatus, errorBody = '') {
  if (![400, 422, 501].includes(Number(httpStatus))) return false;
  const text = String(errorBody || '');
  if (!text) return false;
  return (
    /\b(?:tools?|tool_choice|tool_use|function_call(?:ing)?|functions)\b/i.test(text)
    || /does not support.*(?:tool|function)/i.test(text)
    || /not supported.*(?:tool|function)/i.test(text)
    || /unsupported.*(?:tool|function)/i.test(text)
    || /(?:unknown|unrecognized|extra|invalid)\s+(?:field|parameter|key|property).*(?:tools|tool_choice)/i.test(text)
  );
}

export function parseOpenAiSseData(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || !line.startsWith('data:')) return [];
  const data = line.slice(5).trim();
  if (!data) return [];
  if (data === '[DONE]') {
    return [{ type: 'done' }];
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
    events.push({ type: 'text_delta', text: choice.delta.content });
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
    events.push({ type: 'refusal', payload: parsed });
  } else if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
    events.push({ type: 'finish', reason: choice.finish_reason });
  }
  return events;
}

export function globToRegExp(pattern) {
  const norm = String(pattern || '').replace(/\\/g, '/').trim();
  if (!norm) return /^$/;
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (ch === '{') {
      const end = norm.indexOf('}', i + 1);
      if (end > i + 1) {
        const alts = norm.slice(i + 1, end).split(',').map((s) =>
          s.replace(/[.+^$|()[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]'));
        re += `(?:${alts.join('|')})`;
        i = end + 1;
      } else {
        re += '\\{';
        i += 1;
      }
    } else if (ch === '[') {
      const end = norm.indexOf(']', i + 1);
      if (end > i + 1) {
        let inner = norm.slice(i + 1, end);
        if (inner.startsWith('!')) inner = '^' + inner.slice(1);
        re += `[${inner}]`;
        i = end + 1;
      } else {
        re += '\\[';
        i += 1;
      }
    } else if ('.+^$|()\\'.includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

export function getAgentToolDefinitions({
  mode = 'ACT',
  mcpServers = [],
  allowSubagents = false,
  maxConcurrentSubagents = DEFAULT_MAX_CONCURRENT_SUBAGENTS,
} = {}) {
  const isAct = String(mode || 'ACT').trim().toUpperCase() === 'ACT';
  const hasMcp = Array.isArray(mcpServers) && mcpServers.length > 0;
  const serverListHint = hasMcp ? ` Configured servers: ${mcpServers.join(', ')}.` : '';

  const defs = [
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file with 1-based line numbers. Use start_line and end_line for large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root or absolute path.' },
          start_line: { type: 'integer', description: '1-based inclusive start line (default 1).' },
          end_line: { type: 'integer', description: '1-based inclusive end line (optional).' },
        },
        required: ['path'],
      },
    },
    {
      name: 'list_dir',
      description: 'List directory entries up to a bounded depth (ignores .git and node_modules by default).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (defaults to workspace root ".").' },
          depth: { type: 'integer', description: 'Traversal depth 1..4 (default 2).' },
        },
      },
    },
    {
      name: 'glob_files',
      description: 'Find workspace files matching a glob pattern such as "**/*.mjs" or "src/*.ts".',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match.' },
          path: { type: 'string', description: 'Optional base directory (defaults to ".").' },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'grep_search',
      description: 'Search files for a regex or literal text pattern with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression or literal string to search for.' },
          path: { type: 'string', description: 'Optional file or directory to search (defaults to ".").' },
          glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.mjs").' },
          max_results: { type: 'integer', description: 'Maximum matches to return (default 50, max 200).' },
          case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default true).' },
        },
        required: ['pattern'],
      },
    },
  ];

  if (hasMcp) {
    defs.push(
      {
        name: 'mcp_list_tools',
        description: `Discover tools exposed by configured MCP servers (returns names, descriptions, and input schemas).${serverListHint}`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'Optional MCP server name to inspect (omit to inspect all).' },
            query: { type: 'string', description: 'Optional keyword filter across server, tool name, and description.' },
            limit: { type: 'integer', description: 'Maximum tools to return (default 30).' },
            offset: { type: 'integer', description: 'Continue discovery at nextOffset from a previous page.' },
          },
        },
      },
      {
        name: 'mcp_call_tool',
        description: `Invoke a tool on a configured MCP server.${serverListHint}${isAct ? '' : ' READ-ONLY MODE: invoke only read-only/query MCP tools; do not mutate external state.'}`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'Target MCP server name.' },
            name: { type: 'string', description: 'Exact MCP tool name (from mcp_list_tools).' },
            arguments: { type: 'object', description: 'JSON object of tool arguments matching the tool inputSchema.' },
          },
          required: ['server', 'name'],
        },
      },
    );
  }

  if (isAct) {
    defs.push(
      {
        name: 'write_file',
        description: 'Create or overwrite a UTF-8 file (creates parent directories automatically).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path relative to workspace root or absolute path.' },
            content: { type: 'string', description: 'Complete file content to write.' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description: 'Perform an exact string replacement in an existing UTF-8 file. Fails if target is missing or ambiguous unless replace_all is true.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path to edit.' },
            target: { type: 'string', description: 'Exact existing text to replace.' },
            replacement: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence if true (default false).' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
      {
        name: 'run_command',
        description: 'Run a non-interactive shell command in the workspace directory and return exit code, stdout, and stderr.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute.' },
            timeout_sec: { type: 'integer', description: 'Timeout in seconds (default 30, max 240).' },
            cwd: { type: 'string', description: 'Optional working subdirectory.' },
          },
          required: ['command'],
        },
      },
    );
  }

  if (allowSubagents) {
    const subCap = Math.max(1, Math.min(MAX_CONCURRENT_SUBAGENTS, Math.round(Number(maxConcurrentSubagents) || DEFAULT_MAX_CONCURRENT_SUBAGENTS)));
    defs.push({
      name: 'spawn_subagent',
      description: isAct
        ? `Spawn an isolated parallel subagent with its own clean context window to research files, inspect code, or handle an independent subtask. Emit multiple spawn_subagent calls in the same assistant turn to run up to ${subCap} in parallel.`
        : `Spawn an isolated parallel read-only subagent with its own clean context window to inspect files, search code, or answer a focused question. Emit multiple spawn_subagent calls in the same assistant turn to run up to ${subCap} in parallel.`, 
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short descriptive role or label (e.g. "API Auditor", "Test Reader").' },
          task: { type: 'string', description: 'Complete, self-contained task prompt specifying exact paths/questions and what to return.' },
          read_only: {
            type: 'boolean',
            description: isAct
              ? 'Set true to keep the subagent strictly read-only; omit or set false to inherit ACT mode.'
              : 'Always true in READ mode (subagents strictly inherit read-only mode).',
          },
          max_steps: { type: 'integer', description: `Optional tool-step budget for this subagent (1..${MAX_SUBAGENT_STEPS}, default ${DEFAULT_SUBAGENT_MAX_STEPS}).` },
          time_budget_sec: { type: 'integer', description: `Optional wall-clock soft budget in seconds (60..${MAX_SUBAGENT_SOFT_BUDGET_SEC}, default ${DEFAULT_SUBAGENT_SOFT_BUDGET_SEC}) before graceful final synthesis.` },
          cwd: { type: 'string', description: 'Optional working subdirectory inside the workspace.' },
        },
        required: ['task'],
      },
    });
  }

  return defs;
}

const MCP_SERVER_HINTS = Object.freeze({
  knowledge: 'knowledge(project_list/brief/update)',
  tevault: 'tevault(vault_list/sign_in/capture)',
  computer: 'computer(computer_open/sign_in)',
  workstations: 'workstations(workstation_run)',
  toolsengine: 'toolsengine(workspace_read_file/web_fetch)',
  telogins: 'telogins(telogins_accounts_health)',
  'shared-board': 'shared-board(board.read/post)',
  teci: 'teci(digest/verify)',
});

const BARE_MCP_SERVER_PATTERNS = Object.freeze([
  ['knowledge', /^(?:knowledge_|project_|graveyard_|memory_|action_query$|entry_check$|set_current$|scope_packet$|lead_record$)/i],
  ['tevault', /^vault_/i],
  ['computer', /^(?:computer_|tevault_request_)/i],
  ['workstations', /^workstation_/i],
  ['telogins', /^telogins_/i],
  ['shared-board', /^board[._]/i],
  ['teci', /^teci_/i],
  ['microvm', /^microvm_/i],
  ['toolsengine', /^(?:workspace[._]|web_(?:fetch|extract)$|system_status$|capability_find$)/i],
]);

export function resolveMcpToolRoute(rawName, mcpServers = []) {
  const name = String(rawName || '').trim();
  if (!name || !Array.isArray(mcpServers) || mcpServers.length === 0) return null;
  const byLower = new Map(mcpServers.map((s) => [String(s).toLowerCase(), String(s)]));
  const prefixed = /^(?:mcp__)?([a-zA-Z0-9_-]+)(?:__|\.|\/)(.+)$/.exec(name);
  if (prefixed) {
    const srv = byLower.get(prefixed[1].toLowerCase());
    if (srv && prefixed[2].trim()) {
      return { server: srv, name: prefixed[2].trim(), explicit: true };
    }
  }
  for (const [serverKey, re] of BARE_MCP_SERVER_PATTERNS) {
    const srv = byLower.get(serverKey);
    if (srv && re.test(name)) {
      return { server: srv, name, explicit: false };
    }
  }
  return null;
}

export function buildAgentSystemPrompt({
  cwd = process.cwd(),
  mode = 'ACT',
  mcpServers = [],
  extraSystemPrompt = '',
  toolsEnabled = true,
  allowSubagents = false,
  maxConcurrentSubagents = DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  openShell = null,
  includePromptAuthReinforcement = true,
} = {}) {
  const isAct = String(mode || 'ACT').trim().toUpperCase() === 'ACT';
  // Byte-0 static canonical preamble shared across TEHarness, standalone TESolo, and Fleet V6
  // local workers so every agent hits the same KV prefix cache before volatile session details.
  const opening = includePromptAuthReinforcement ? CANONICAL_OPENING_PROMPT : CANONICAL_OPENING_BASE;
  const tailLines = [];
  if (toolsEnabled) {
    tailLines.push(
      `Workspace directory: ${cwd}`,
      `Mode: ${isAct ? 'ACT (Work — file reads, edits, writes, and commands allowed)' : 'READ (Read-only — inspection and read-only queries only; file edits, writes, and shell execution are disabled)'}`,
    );
    const workspaceTools = isAct
      ? 'read_file, list_dir, glob_files, grep_search, write_file, edit_file, run_command'
      : 'read_file, list_dir, glob_files, grep_search';
    tailLines.push(`Available workspace tools: ${workspaceTools}.`);
    if (allowSubagents) {
      tailLines.push(
        `Parallel subagents: spawn_subagent is available (emit up to ${Math.max(1, Math.min(MAX_CONCURRENT_SUBAGENTS, Math.round(Number(maxConcurrentSubagents) || DEFAULT_MAX_CONCURRENT_SUBAGENTS)))} independent spawn_subagent calls in the same assistant turn to run them concurrently across parallel GPU slots with clean isolated context windows${isAct ? '; for complex tasks, launch 3-6 parallel workers exploring distinct strategies or non-overlapping deliverables in ONE turn rather than working strictly one-at-a-time; set read_only: true for independent verification/QA tasks' : '; subagents strictly inherit READ-only mode'}).`,
      );
    }
    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      const serverHints = mcpServers.map((srv) => MCP_SERVER_HINTS[srv]).filter(Boolean);
      const hintPart = serverHints.length ? ` Key tools: ${serverHints.join(', ')}.` : '';
      tailLines.push(
        `Available MCP servers: ${mcpServers.join(', ')}.${hintPart} Call via mcp_call_tool({ server, name, arguments }) or directly as <server>__<tool> / tool name; use mcp_list_tools for full schemas.${isAct ? '' : ' In READ mode, only call read-only MCP query tools.'}`,
      );
      if (mcpServers.includes('toolsengine')) {
        tailLines.push('Use the Computer Card for browser interactions.');
      }
    }
    tailLines.push('Use tools to inspect files and verify facts directly before answering. Keep tool inputs precise and verify edits after making changes.');
  }

  const openShellHint = buildOpenShellPromptHint(openShell);
  if (openShellHint) {
    tailLines.push('', openShellHint);
  }
  const extra = typeof extraSystemPrompt === 'string' ? extraSystemPrompt.trim() : '';
  if (extra) {
    tailLines.push('', extra);
  }
  const tail = tailLines.join('\n').trim();
  return tail ? `${opening}\n\n${tail}` : opening;
}

const HISTORY_COMPACT_LOW_WATERMARK = 0.65;

const HISTORY_BLOCK_STRIDE = 8;

function measureHistoryItemChars(item) {
  return (item?.content?.length || 0) + (typeof item?.reasoning_content === 'string' ? item.reasoning_content.length : 0);
}

export function buildHistoryMessages(
  historyMessages = [],
  {
    protocol = 'openai',
    maxTurns = DEFAULT_HISTORY_MAX_TURNS,
    maxChars = DEFAULT_HISTORY_MAX_CHARS,
    preserveReasoning = true,
  } = {},
) {
  if (!Array.isArray(historyMessages) || historyMessages.length === 0) return [];
  const raw = [];
  for (const m of historyMessages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = typeof m.content === 'string'
      ? m.content
      : (typeof m.text === 'string' ? m.text : '');
    const trimmed = text.trim();
    if (!trimmed) continue;
    const clipped = trimmed.length > MAX_SINGLE_HISTORY_MSG_CHARS
      ? `${trimmed.slice(0, MAX_SINGLE_HISTORY_MSG_CHARS)}\n... [truncated]`
      : trimmed;
    const rawReason = m.role === 'assistant' && protocol !== 'anthropic' && preserveReasoning
      ? (typeof m.reasoning_content === 'string' ? m.reasoning_content : (typeof m.thinking === 'string' ? m.thinking : ''))
      : '';
    const trimmedReason = rawReason.trim();
    const clippedReason = trimmedReason.length > MAX_SINGLE_HISTORY_MSG_CHARS
      ? `${trimmedReason.slice(0, MAX_SINGLE_HISTORY_MSG_CHARS)}\n... [truncated]`
      : trimmedReason;
    const message = {
      role: m.role,
      content: clipped,
      ...(clippedReason ? { reasoning_content: clippedReason } : {}),
    };
    if (m.result) loopNotes.add(message);
    else if (m.role === 'user') userWords.add(message);
    raw.push(message);
  }

  // KV-cache-friendly watermark block compaction (replaces per-turn front-chopping):
  // Below high watermark, keep the full prefix untouched (100% KV prefix hit).
  // Only when exceeding maxMsgs or maxChars, fold a quantized prefix block down to
  // the low watermark so subsequent turns remain prefix-identical until the next boundary.
  const maxMsgs = Math.max(0, maxTurns * 2);
  let totalChars = 0;
  for (const item of raw) totalChars += measureHistoryItemChars(item);

  let selected;
  if (raw.length <= maxMsgs && totalChars <= maxChars) {
    selected = raw;
  } else if (maxMsgs === 0) {
    selected = [];
  } else {
    const lowMsgs = Math.max(2, Math.floor(maxMsgs * HISTORY_COMPACT_LOW_WATERMARK));
    const lowChars = Math.max(4_000, Math.floor(maxChars * HISTORY_COMPACT_LOW_WATERMARK));
    let keepCount = 0;
    let keptChars = 0;
    for (let i = raw.length - 1; i >= 0 && keepCount < lowMsgs; i -= 1) {
      const sz = measureHistoryItemChars(raw[i]);
      if (sz > lowChars && keepCount > 0) break;
      keptChars += sz;
      keepCount += 1;
      if (keptChars >= lowChars) break;
    }
    const rawCut = Math.max(0, raw.length - keepCount);
    // Quantize block cut to a multiple of HISTORY_BLOCK_STRIDE so consecutive turns
    // between watermark crossings preserve the exact same cut point and KV prefix.
    let cut = rawCut > 0 ? Math.min(raw.length - 1, Math.ceil(rawCut / HISTORY_BLOCK_STRIDE) * HISTORY_BLOCK_STRIDE) : 0;
    while (cut > 0 && raw.length - cut > maxMsgs) cut = Math.min(raw.length - 1, cut + HISTORY_BLOCK_STRIDE);
    if (cut > 0) {
      const dropped = raw.slice(0, cut);
      const tail = raw.slice(cut);
      // Trim individual tail head only if still strictly above hard maxChars
      let tailChars = tail.reduce((acc, it) => acc + measureHistoryItemChars(it), 0);
      while (tail.length > 1 && tailChars > maxChars) {
        const extra = tail.shift();
        dropped.push(extra);
        tailChars -= measureHistoryItemChars(extra);
      }
      const marker = {
        role: 'user',
        content: `[Context compacted: omitted ${dropped.length} earlier message(s) from the opening block to preserve KV prefix stability.]`,
      };
      loopNotes.add(marker);
      selected = [marker, ...tail];
    } else {
      selected = raw;
    }
  }

  if (protocol !== 'anthropic') {
    return selected;
  }

  // Anthropic Messages API requires alternating user/assistant messages starting with user,
  // and ending on assistant before we append the new user prompt.
  const merged = [];
  for (const item of selected) {
    if (merged.length === 0 && item.role !== 'user') continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.role === item.role) {
      prev.content = `${prev.content}\n\n${item.content}`;
    } else {
      merged.push({ role: item.role, content: item.content });
    }
  }
  // If history ends with a user turn (e.g. unanswered prior message), fold it cleanly or drop trailing orphan
  // so the current user prompt stays a standalone final user message.
  while (merged.length > 0 && merged[merged.length - 1].role === 'user') {
    merged.pop();
  }
  return merged;
}

function estimateConversationChars(conversation) {
  let total = 0;
  for (const msg of conversation) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content === 'string') {
      total += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (typeof block.text === 'string') total += block.text.length;
        else if (typeof block.content === 'string') total += block.content.length;
        else if (block.input && typeof block.input === 'object') {
          try { total += JSON.stringify(block.input).length; } catch {}
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        total += String(tc?.function?.name || '').length + String(tc?.function?.arguments || '').length;
      }
    }
  }
  return total;
}

function compactToolText(rawText, label = 'tool') {
  const str = String(rawText || '');
  if (str.length <= COMPACT_MIN_TOOL_CHARS) return str;
  const head = str.slice(0, COMPACT_HEAD_CHARS).trimEnd();
  const tail = str.slice(-COMPACT_TAIL_CHARS).trimStart();
  const omitted = Math.max(0, str.length - head.length - tail.length);
  return `${head}\n... [compacted ${omitted} chars of earlier ${label} output to preserve context window] ...\n${tail}`;
}

export function compactConversationIfNeeded(conversation, {
  protocol = 'openai',
  thresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
  keepRecent = COMPACT_KEEP_RECENT_MESSAGES,
} = {}) {
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return { compacted: false, compactedCount: 0, beforeChars: 0, afterChars: 0 };
  }
  const threshold = Number(thresholdChars);
  const beforeChars = estimateConversationChars(conversation);
  if (!Number.isFinite(threshold) || threshold <= 0 || beforeChars <= threshold) {
    return { compacted: false, compactedCount: 0, beforeChars, afterChars: beforeChars };
  }
  const keepCount = Math.max(2, Math.floor(Number(keepRecent) || COMPACT_KEEP_RECENT_MESSAGES));
  const stopIdx = Math.max(0, conversation.length - keepCount);
  let compactedCount = 0;

  for (let i = 0; i < stopIdx; i += 1) {
    const msg = conversation[i];
    if (!msg || typeof msg !== 'object') continue;
    if (loopNotes.has(msg)) {
      if (msg.content.length > COMPACT_MIN_TOOL_CHARS) {
        msg.content = compactToolText(msg.content, 'notes and background');
        compactedCount += 1;
      }
    } else if (protocol === 'anthropic') {
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && block.type === 'tool_result' && typeof block.content === 'string' && block.content.length > COMPACT_MIN_TOOL_CHARS) {
            block.content = compactToolText(block.content, 'tool_result');
            compactedCount += 1;
          }
        }
      }
    } else if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > COMPACT_MIN_TOOL_CHARS) {
      msg.content = compactToolText(msg.content, msg.name || 'tool');
      compactedCount += 1;
    }
  }
  const afterChars = estimateConversationChars(conversation);
  return { compacted: compactedCount > 0, compactedCount, beforeChars, afterChars };
}

export function stripThinkingBlocks(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

export function buildNoThinkSummaryRequestBody({
  model,
  messages,
  maxTokens = 2048,
} = {}) {
  const cap = Math.max(2048, Math.floor(Number(maxTokens) || 2048));
  return {
    model,
    messages,
    max_tokens: cap,
    stream: false,
    temperature: 0.2,
    chat_template_kwargs: { enable_thinking: false },
    reasoning_budget: 0,
  };
}

function messageTextSnippet(msg, maxChars = 220) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content.replace(/\s+/g, ' ').trim().slice(0, maxChars);
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.text === 'string') parts.push(b.text);
      else if (typeof b.content === 'string') parts.push(b.content);
      else if (b.type === 'tool_use' && b.name) parts.push(`[tool:${b.name}]`);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    return `[tool_calls: ${msg.tool_calls.map((tc) => tc?.function?.name || 'tool').join(', ')}]`;
  }
  return '';
}

export function buildDeterministicConversationDigest(droppedMessages, { maxDigestChars = 3600 } = {}) {
  const lines = ['[Context compacted — deterministic digest of earlier turns]'];
  let total = lines[0].length;
  const budget = Math.max(600, Math.floor(Number(maxDigestChars) || 3600));
  for (const msg of (Array.isArray(droppedMessages) ? droppedMessages : [])) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'tool' ? `tool:${msg.name || 'result'}` : (msg.role || 'msg');
    const snip = messageTextSnippet(msg, 200);
    if (!snip) continue;
    const line = `- (${role}) ${snip}`;
    if (total + line.length + 1 > budget) {
      lines.push(`- ... (${droppedMessages.length} earlier messages summarized)`);
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

export function isContextLengthExceededError(status, errBody = '') {
  const code = Number(status);
  if (![400, 413, 422, 500, 502].includes(code)) return false;
  return /context_length_exceeded|context size has been exceeded|exceed_context_size|max_ctx_per_slot|longer than context(?:\/pool)?|exceeds?\s+(?:the\s+)?(?:available\s+|maximum\s+)?context|maximum context length|prompt is too long|too many tokens|n_ctx/i.test(String(errBody || ''));
}

export function emergencyShrinkOversizedMessages(conversation, {
  maxMessageChars = 2500,
  headChars = 900,
  tailChars = 600,
  keepMidTurn = false,
} = {}) {
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return { shrunkCount: 0, beforeChars: 0, afterChars: 0 };
  }
  const beforeChars = estimateConversationChars(conversation);
  const limit = Math.max(400, Number(maxMessageChars) || 2500);
  const hLen = Math.max(160, Number(headChars) || 900);
  const tLen = Math.max(120, Number(tailChars) || 600);
  let shrunkCount = 0;

  const shrinkText = (text) => {
    const s = String(text || '');
    if (s.length <= limit) return null;
    const omitted = Math.max(0, s.length - hLen - tLen);
    return `[Emergency compacted message: ${s.length} -> ${hLen + tLen} chars]\n${s.slice(0, hLen)}\n... [${omitted} chars omitted for context recovery] ...\n${s.slice(-tLen)}`;
  };

  for (let i = 0; i < conversation.length; i += 1) {
    const msg = conversation[i];
    if (!msg || msg.role === 'system' || (keepMidTurn && midTurnMessages.has(msg))) continue;
    if (typeof msg.content === 'string') {
      const next = shrinkText(msg.content);
      if (next !== null) {
        msg.content = next;
        shrunkCount += 1;
      }
    } else if (Array.isArray(msg.content)) {
      let changed = false;
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (typeof block.text === 'string') {
          const next = shrinkText(block.text);
          if (next !== null) {
            block.text = next;
            changed = true;
          }
        } else if (typeof block.content === 'string') {
          const next = shrinkText(block.content);
          if (next !== null) {
            block.content = next;
            changed = true;
          }
        }
      }
      if (changed) shrunkCount += 1;
    }
  }
  return { shrunkCount, beforeChars, afterChars: estimateConversationChars(conversation) };
}

const loopNotes = new WeakSet();

const userWords = new WeakSet();

const midTurnMessages = new WeakSet();

const MID_TURN_KEEP_SHARE = 0.3;

const turnRequests = new WeakSet();

function isToolResultMessage(message) {
  return message?.role === 'tool'
    || (Array.isArray(message?.content) && message.content.some((block) => block?.type === 'tool_result'));
}

function newestMidTurnMessages(messages, maxChars) {
  const kept = new Set();
  let chars = 0;
  for (const message of messages.filter((m) => midTurnMessages.has(m)).reverse()) {
    chars += message.content.length;
    if (chars > maxChars) break;
    kept.add(message);
  }
  return kept;
}

export async function compactConversationWithNeverStallSummary(conversation, {
  protocol = 'openai',
  endpoint = null,
  headers = null,
  model = null,
  thresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
  keepRecent = COMPACT_KEEP_RECENT_MESSAGES,
  force = false,
  fetchImpl = null,
  signal = null,
  summaryMaxTokens = 2048,
  summaryTimeoutMs = 15_000,
  promptAuthSession = null,
} = {}) {
  const beforeChars = estimateConversationChars(conversation);
  const threshold = Number(thresholdChars);
  if (!Array.isArray(conversation) || conversation.length === 0 || (!force && (!Number.isFinite(threshold) || threshold <= 0 || beforeChars <= threshold))) {
    return { compacted: false, mode: 'none', finishReason: null, beforeChars, afterChars: beforeChars, toolCompactedCount: 0, droppedCount: 0 };
  }

  // Pass 1: fast in-place tool-output compaction
  const pass1 = compactConversationIfNeeded(conversation, { protocol, thresholdChars: Math.max(1, threshold || 1), keepRecent });
  if (!force && pass1.afterChars <= threshold) {
    return {
      compacted: pass1.compacted,
      mode: 'tool-trim',
      finishReason: null,
      beforeChars,
      afterChars: pass1.afterChars,
      toolCompactedCount: pass1.compactedCount,
      droppedCount: 0,
    };
  }

  // Pass 2: summarize & collapse middle slice while preserving pinned prefix + recent tail
  const prefixCount = (protocol === 'openai' && conversation[0]?.role === 'system')
    ? Math.min(force ? 1 : 2, conversation.length)
    : Math.min(1, conversation.length);
  const keepCount = Math.max(force ? 1 : 2, Math.floor(Number(keepRecent) || COMPACT_KEEP_RECENT_MESSAGES));
  let tailStart = Math.max(prefixCount, conversation.length - keepCount);
  // Avoid stranding a leading tool result at tailStart without its matching assistant tool_calls
  while (tailStart > prefixCount && isToolResultMessage(conversation[tailStart])) {
    tailStart -= 1;
  }
  const span = conversation.slice(prefixCount, tailStart);
  const midTurn = newestMidTurnMessages(span, force ? MID_TURN_KEEP_CHARS_FORCED : threshold * MID_TURN_KEEP_SHARE);
  const preserved = new Set(midTurn);
  for (const m of span) {
    if (turnRequests.has(m)) preserved.add(m);
  }
  const hasVerifiedOutsideSpan =
    conversation.slice(0, prefixCount).some((m) => userWords.has(m))
    || conversation.slice(tailStart).some((m) => userWords.has(m));
  if (!hasVerifiedOutsideSpan && ![...preserved].some((m) => userWords.has(m))) {
    for (let i = span.length - 1; i >= 0; i -= 1) {
      if (userWords.has(span[i])) {
        preserved.add(span[i]);
        break;
      }
    }
  }
  const middle = span.filter((m) => !preserved.has(m));
  if (middle.length < 2) {
    return {
      compacted: pass1.compacted,
      mode: pass1.compacted ? 'tool-trim' : 'none',
      finishReason: null,
      beforeChars,
      afterChars: pass1.afterChars,
      toolCompactedCount: pass1.compactedCount,
      droppedCount: 0,
    };
  }

  let summaryText = null;
  let mode = 'deterministic-fallback';
  let finishReason = null;

  if (protocol === 'openai' && endpoint && model && typeof fetchImpl === 'function') {
    const transcriptForSummary = middle
      .map((m) => `${m.role === 'tool' ? `tool(${m.name || 'result'})` : (m.role || 'msg')}: ${messageTextSnippet(m, 500)}`)
      .filter(Boolean)
      .join('\n')
      .slice(0, 24_000);
    const summaryMessages = [
      {
        role: 'system',
        content: 'Summarize the earlier conversation concisely for seamless continuation. Preserve goals, decisions, modified file paths, exact identifiers, errors, and open next steps. Plain text only; no reasoning preamble.',
      },
      {
        role: 'user',
        content: `Summarize these ${middle.length} earlier turns:\n\n${transcriptForSummary}`,
      },
    ];
    const reqBody = buildNoThinkSummaryRequestBody({
      model,
      messages: summaryMessages,
      maxTokens: summaryMaxTokens,
    });
    const sumCtrl = new AbortController();
    const onAbort = () => sumCtrl.abort();
    if (signal?.aborted) sumCtrl.abort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    const sumTimer = setTimeout(() => sumCtrl.abort(), Math.max(2000, Number(summaryTimeoutMs) || 15_000));
    sumTimer?.unref?.();
    try {
      const reqHeaders = {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(headers && typeof headers === 'object' ? headers : {}),
      };
      delete reqHeaders['x-te-depth'];
      let skipSummaryFetch = false;
      if (promptAuthSession && isLoopbackBaseUrl(endpoint)) {
        const reg = await promptAuthSession.ensureRegistered(endpoint, { fetchImpl }).catch(() => null);
        if (reg?.ok) {
          const summaryVerified = new WeakSet([summaryMessages[1]]);
          const authHdr = promptAuthSession.buildHeaderForConversation(summaryMessages, summaryVerified);
          if (authHdr) reqHeaders[PROMPT_AUTH_HEADER] = authHdr;
        } else if (!reg?.unsupported && !reg?.skipped) {
          // Do not send an unsigned summary request to a strict loopback proxy after transient registration failure.
          skipSummaryFetch = true;
        }
      }
      const res = skipSummaryFetch ? null : await fetchImpl(endpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(reqBody),
        signal: sumCtrl.signal,
      });
      if (res && res.ok) {
        const data = await res.json().catch(() => null);
        const choice = data?.choices?.[0];
        finishReason = choice?.finish_reason || null;
        const rawContent = typeof choice?.message?.content === 'string'
          ? choice.message.content
          : (typeof choice?.text === 'string' ? choice.text : '');
        const cleaned = stripThinkingBlocks(rawContent);
        if (finishReason === 'length') {
          if (cleaned.length >= 120) {
            summaryText = `[Context compacted — partial summary]\n${cleaned}`;
            mode = 'llm-partial-summary';
          }
        } else if (cleaned.length >= 40) {
          summaryText = `[Context compacted — summary of ${middle.length} earlier messages]\n${cleaned}`;
          mode = 'llm-summary';
        }
      }
    } catch {
      // Never stall on compaction errors — fall through to deterministic digest
    } finally {
      clearTimeout(sumTimer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  if (!summaryText) {
    summaryText = buildDeterministicConversationDigest(middle);
    mode = 'deterministic-fallback';
  }

  const keptUserTexts = middle
    .filter((m) => m && m.role === 'user' && typeof m.content === 'string' && !loopNotes.has(m)
      && !m.content.startsWith('[Context compacted') && !m.content.startsWith('[Emergency compacted'))
    .map((m) => m.content);
  if (keptUserTexts.length) {
    summaryText = `${summaryText}\n\n[User messages from this span, verbatim, in order]\n${keptUserTexts.map((t, i) => `--- user message ${i + 1} ---\n${t}`).join('\n')}`;
  }
  const compactMsg = protocol === 'anthropic'
    ? { role: 'user', content: summaryText }
    : { role: 'user', content: summaryText };
  conversation.splice(prefixCount, span.length, compactMsg, ...span.filter((m) => preserved.has(m)));
  const afterChars = estimateConversationChars(conversation);
  return {
    compacted: true,
    mode,
    finishReason,
    beforeChars,
    afterChars,
    toolCompactedCount: pass1.compactedCount,
    droppedCount: middle.length,
  };
}

export function computeScaledChildSoftBudgetSec(effectiveSoftBudgetMs = 0, requestedSec = null) {
  const scaledDefault = Number(effectiveSoftBudgetMs) > 0
    ? Math.min(MAX_SUBAGENT_SOFT_BUDGET_SEC, Math.max(DEFAULT_SUBAGENT_SOFT_BUDGET_SEC, Math.round((Number(effectiveSoftBudgetMs) / 1000) * 0.35)))
    : DEFAULT_SUBAGENT_SOFT_BUDGET_SEC;
  const parsedReq = (requestedSec === null || requestedSec === undefined || requestedSec === '' || typeof requestedSec === 'boolean')
    ? NaN
    : Number(requestedSec);
  const rawSec = Number.isFinite(parsedReq) && parsedReq > 0 ? parsedReq : scaledDefault;
  return Math.max(60, Math.min(MAX_SUBAGENT_SOFT_BUDGET_SEC, Math.round(rawSec)));
}

const RETRYABLE_TRANSPORT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
  'ERR_SOCKET_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
const RETRYABLE_TRANSPORT_MSG_RE = /\b(?:fetch failed|econnrefused|econnreset|etimedout|epipe|enetunreach|ehostunreach|eai_again|enotfound|econnaborted|socket hang up|terminated|network error|connection refused|connection reset|premature close|other side closed)\b/i;

const SOCKET_RESET_ERROR_CODES = new Set([
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ERR_SOCKET_CLOSED',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_ABORTED',
]);
const SOCKET_RESET_MSG_RE = /\b(?:socket hang up|other side closed|terminated|connection reset|premature close|und_err_socket)\b/i;

export function extractTransportErrorCode(err) {
  const raw = err?.cause?.code ?? err?.code ?? err?.cause?.errno ?? null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().toUpperCase();
}

export function isRetryableTransportError(err) {
  if (!err) return false;
  if (err?.name === 'AbortError') return false;
  const code = extractTransportErrorCode(err);
  if (code === 'INVALID_BASE_URL' || code === 'MISSING_MODEL') return false;
  if (code && RETRYABLE_TRANSPORT_CODES.has(code)) return true;
  if (RETRYABLE_TRANSPORT_MSG_RE.test(String(err?.message || ''))) return true;
  if (RETRYABLE_TRANSPORT_MSG_RE.test(String(err?.cause?.message || ''))) return true;
  return false;
}

export function formatTransportError(err, apiKey = null) {
  const base = redactStreamChunk(err?.message || 'api_request_failed', apiKey);
  const code = extractTransportErrorCode(err);
  if (code && !base.toUpperCase().includes(code)) {
    return `${base} (${code})`;
  }
  return base;
}
// Transient HTTP status responses (408/429/502/503/504) or pre-output stream errors retry in-turn so
// multi-step tool sessions do not lose accumulated conversation state on a single upstream hiccup.
export const MAX_TRANSIENT_HTTP_RETRIES = 4;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);


function redactStreamChunk(text, apiKey) {
  let out = scrubSecrets(String(text ?? ''));
  if (typeof apiKey === 'string' && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join('[REDACTED]');
  }
  return out;
}


export function isRetryableHttpStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(Number(status));
}


export function isRetryableStreamError(message) {
  return typeof message === 'string' && TRANSIENT_STREAM_ERROR_RE.test(message);
}


export function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}



export const MAX_TRANSPORT_RETRIES = 2;
