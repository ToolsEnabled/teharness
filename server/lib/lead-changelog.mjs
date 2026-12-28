import { scrubSecrets } from './safety-guard.mjs';

const MUTATING_TOOLS = new Set([
  'edit_file', 'write_file', 'patch_file', 'apply_patch', 'multi_edit',
  'replace_file_content', 'multi_replace_file_content', 'write_to_file',
  'edit', 'write', 'multiedit', 'notebookedit', 'create_file', 'delete_file',
  'str_replace_editor', 'str_replace_based_edit_tool',
]);

const SHELL_TOOLS = new Set([
  'run_command', 'bash', 'shell', 'exec_command', 'execute_command', 'terminal', 'run_shell',
]);

const READ_TOOLS = new Set([
  'read_file', 'view_file', 'read', 'glob', 'glob_files', 'grep', 'grep_search',
  'find_by_name', 'list_dir', 'ls', 'search', 'view_file_outline', 'view_code_item',
]);

const FILLER_LINE_RE = /^(?:(?:sure|ok(?:ay)?|got it|understood|certainly|absolutely|alright|great|thanks?|thank you|yes|yep|done)[,!.:;\s-]*$|let me\b.{0,70}$|i['’]ll\b.{0,70}$|i will\b.{0,70}$)/i;

function safeText(raw, maxLen = 180) {
  const cleaned = scrubSecrets(String(raw || ''))
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : cleaned;
}

function stripMarkdownLine(line) {
  return String(line || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '')
    .replace(/^\s*>\s*/, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)\*([^*\s][^*]*?)\*(?=\s|[.,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNoiseLine(line) {
  if (!line) return true;
  if (/^[-=*_~|`]{3,}$/.test(line)) return true;
  if (/^\|[\s:|-]+\|$/.test(line)) return true;
  if (/^[0-9a-f]{32,}$/i.test(line)) return true;
  return false;
}

function extractLinesFromMarkdown(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  const lines = [];
  let inFence = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^`{3,}|^~{3,}/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const stripped = stripMarkdownLine(trimmed);
    if (!stripped || isNoiseLine(stripped)) continue;
    lines.push(stripped);
  }
  return lines;
}

function parseToolInput(rawInput) {
  if (!rawInput) return null;
  if (typeof rawInput === 'object') return rawInput;
  if (typeof rawInput !== 'string') return null;
  const s = rawInput.trim();
  if (!s) return null;
  if (s.startsWith('{') || s.startsWith('[')) {
    try { return JSON.parse(s); } catch { /* malformed JSON tool input falls back to raw string */ }
  }
  return { _raw: s };
}

function normalizeToolCall(ev) {
  if (!ev || typeof ev !== 'object') return null;
  let toolName = String(ev.name || ev.tool || ev.toolName || '').trim();
  let serverName = '';
  let args = parseToolInput(ev.input ?? ev.args ?? ev.arguments);
  if (toolName.toLowerCase() === 'call_mcp_tool' && args && typeof args === 'object') {
    const innerTool = String(args.ToolName || args.toolName || args.tool || '').trim();
    const innerServer = String(args.ServerName || args.serverName || args.server || '').trim();
    if (innerTool) toolName = innerTool;
    if (innerServer) serverName = innerServer;
    if (args.Arguments && typeof args.Arguments === 'object') args = args.Arguments;
    else if (args.arguments && typeof args.arguments === 'object') args = args.arguments;
  }
  const low = toolName.toLowerCase();
  const baseTool = low.includes('/') ? low.split('/').pop() : (low.includes('.') ? low.split('.').pop() : low);
  const status = String(ev.status || '').toLowerCase();
  const output = String(ev.output || ev.result || '');
  const failed = status === 'error' || status === 'failed' || /\bexit_code:\s*[1-9]\d*/i.test(output);

  let filePath = '';
  if (args && typeof args === 'object') {
    const cand = args.Path || args.path || args.file_path || args.filePath || args.TargetFile || args.target_file || args.file || args.filename;
    if (typeof cand === 'string' && cand.trim()) filePath = cand.trim();
  }
  if (!filePath && typeof ev.detail === 'string') {
    const m = /(?:^|\s)((?:\/|\.{1,2}\/)?[\w./-]+\.[a-zA-Z0-9]{1,10})(?:\s|$|:)/.exec(ev.detail);
    if (m) filePath = m[1];
  }

  let command = '';
  if (args && typeof args === 'object') {
    const cmdCand = args.CommandLine || args.command || args.cmd || args.script || '';
    if (typeof cmdCand === 'string' && cmdCand.trim()) {
      command = cmdCand.trim().split(/\r?\n/)[0].trim();
    }
    const summaryCand = args.toolSummary || args.description || '';
    if (typeof summaryCand === 'string' && summaryCand.trim()) {
      command = summaryCand.trim();
    }
  }
  if (!command && typeof ev.detail === 'string' && SHELL_TOOLS.has(baseTool)) {
    command = ev.detail.trim().split(/\r?\n/)[0].trim();
  }

  let kind = 'other';
  if (MUTATING_TOOLS.has(baseTool) || /(?:edit|write|patch|create_file|delete_file)/i.test(baseTool)) {
    kind = 'edit';
  } else if (SHELL_TOOLS.has(baseTool)) {
    kind = 'shell';
  } else if (READ_TOOLS.has(baseTool)) {
    kind = 'read';
  } else if (serverName && serverName !== 'tesolo') {
    kind = 'mcp';
  } else if (low.includes('knowledge') || low.includes('vault') || low.includes('fleet') || low.includes('web')) {
    kind = 'mcp';
  }

  return {
    toolName: toolName || 'tool',
    baseTool,
    serverName,
    kind,
    filePath,
    command,
    failed,
    running: status === 'running',
  };
}

function shortFileLabel(p) {
  const clean = safeText(p, 160);
  if (!clean) return '';
  const parts = clean.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function summarizeToolEvents(msg) {
  const rawEvents = Array.isArray(msg?.toolEvents) ? msg.toolEvents : [];
  const files = [];
  const seenFiles = new Set();
  const commands = [];
  const seenCmds = new Set();
  const mcpCounts = new Map();
  let editCount = 0;
  let shellCount = 0;
  let shellFailed = 0;
  let readCount = 0;
  let latestActive = null;

  for (const ev of rawEvents) {
    const norm = normalizeToolCall(ev);
    if (!norm) continue;
    if (norm.running || !latestActive) latestActive = norm;
    if (norm.kind === 'edit') {
      editCount += 1;
      if (norm.filePath) {
        const lbl = shortFileLabel(norm.filePath);
        if (lbl && !seenFiles.has(lbl)) {
          seenFiles.add(lbl);
          files.push(lbl);
        }
      }
    } else if (norm.kind === 'shell') {
      shellCount += 1;
      if (norm.failed) shellFailed += 1;
      if (norm.command) {
        const c = safeText(norm.command, 84);
        if (c && !seenCmds.has(c) && commands.length < 4) {
          seenCmds.add(c);
          commands.push({ text: c, failed: norm.failed });
        }
      }
    } else if (norm.kind === 'read') {
      readCount += 1;
    } else if (norm.kind === 'mcp') {
      const grp = norm.serverName
        ? norm.serverName
        : (norm.toolName.includes('/') ? norm.toolName.split('/')[0] : norm.toolName);
      const label = safeText(grp, 24) || 'tool';
      mcpCounts.set(label, (mcpCounts.get(label) || 0) + 1);
    }
  }

  const toolCallCount = Math.max(Number(msg?.toolCallCount) || 0, Number(msg?.toolEventCount) || 0, rawEvents.length);
  const parts = [];
  if (files.length > 0) parts.push(`Edited ${files.length} file${files.length === 1 ? '' : 's'}`);
  else if (editCount > 0) parts.push(`${editCount} edit${editCount === 1 ? '' : 's'}`);
  if (shellCount > 0) parts.push(`${shellCount} cmd${shellCount === 1 ? '' : 's'}${shellFailed ? ` (${shellFailed} err)` : ''}`);
  for (const [grp, cnt] of [...mcpCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2)) {
    parts.push(`${grp} ×${cnt}`);
  }
  if (!parts.length && readCount > 0) parts.push(`${readCount} read${readCount === 1 ? '' : 's'}`);
  if (!parts.length && toolCallCount > 0) parts.push(`${toolCallCount} tool${toolCallCount === 1 ? '' : 's'}`);

  return {
    files,
    commands,
    editCount,
    shellCount,
    shellFailed,
    readCount,
    toolCallCount,
    toolSummary: parts.join(' · '),
    latestActive,
  };
}

function deriveHeadlineAndHighlights(msg, tools, fallbackStatusLine = '') {
  const lines = extractLinesFromMarkdown(msg?.text || '');
  let titleIdx = 0;
  while (titleIdx < lines.length - 1 && titleIdx < 4 && FILLER_LINE_RE.test(lines[titleIdx])) {
    titleIdx += 1;
  }
  let title = lines[titleIdx] ? safeText(lines[titleIdx], 136) : '';
  if (!title) {
    const la = tools.latestActive;
    if (la?.kind === 'edit' && la.filePath) {
      title = `${la.running ? 'Editing' : 'Edited'} ${shortFileLabel(la.filePath)}`;
    } else if (la?.kind === 'shell' && la.command) {
      title = `${la.running ? 'Running' : 'Ran'} ${safeText(la.command, 110)}`;
    } else if (tools.files.length) {
      title = `Updated ${tools.files.slice(0, 3).join(', ')}`;
    } else if (msg?.statusLine) {
      title = safeText(msg.statusLine, 136);
    } else if (fallbackStatusLine) {
      title = safeText(fallbackStatusLine, 136);
    } else if (msg?.streaming) {
      title = 'Working on current turn…';
    } else if (msg?.turnFailed) {
      title = 'Turn failed before producing output';
    } else {
      title = 'Completed turn';
    }
  }

  const highlights = [];
  const seen = new Set([title.toLowerCase()]);
  for (let i = 0; i < lines.length && highlights.length < 6; i += 1) {
    if (i === titleIdx) continue;
    const item = safeText(lines[i], 180);
    if (!item || item.length < 6) continue;
    if (FILLER_LINE_RE.test(item)) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    highlights.push(item);
  }

  return { title, highlights };
}

function summarizeTrigger(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const text = String(msg.text || '').trim();
  if (!text) return '';
  if (msg.goalTurn) return safeText(`Goal: ${text.split(/\r?\n/)[0]}`, 110);
  if (msg.schedulerTurn) return safeText(`Scheduler: ${text.split(/\r?\n/)[0]}`, 110);
  if (msg.workerResultIds?.length || msg.workerResult) return safeText(`Worker update: ${text.split(/\r?\n/)[0]}`, 110);
  const firstLine = extractLinesFromMarkdown(text)[0] || text.split(/\r?\n/)[0];
  return safeText(firstLine, 110);
}

function mergeMessages(historyMessages, liveMessages) {
  const out = [];
  const byId = new Map();
  const push = (m) => {
    if (!m || typeof m !== 'object') return;
    const id = typeof m.id === 'string' && m.id ? m.id : null;
    if (id && byId.has(id)) {
      out[byId.get(id)] = m;
      return;
    }
    if (id) byId.set(id, out.length);
    out.push(m);
  };
  if (Array.isArray(historyMessages)) {
    for (const m of historyMessages) push(m);
  }
  if (Array.isArray(liveMessages)) {
    for (const m of liveMessages) push(m);
  }
  return out;
}

function turnStatus(msg, isLast, leadStatus) {
  if (msg?.streaming || (isLast && String(leadStatus || '').toLowerCase() === 'working' && !msg?.completedAt && !msg?.turnFailed)) {
    return 'working';
  }
  if (msg?.turnFailed) return 'failed';
  if (/stopped|interrupt|cancel/i.test(String(msg?.statusLine || ''))) return 'stopped';
  return 'done';
}

function findTriggerBefore(msgs, idx) {
  for (let j = idx - 1; j >= 0; j -= 1) {
    const m = msgs[j];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '').toLowerCase();
    if (role === 'user') return summarizeTrigger(m);
    if (role === 'assistant') return '';
  }
  return '';
}

export function extractLeadChangelogEntries(lead, historyMessages = null, { limit = 60 } = {}) {
  if (!lead || typeof lead !== 'object') return [];
  const msgs = mergeMessages(historyMessages, lead.messages);
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 60;
  const rawEntries = [];

  // Iterate newest-first and stop as soon as `cap` entries are collected so multi-hundred-turn
  // histories never parse or scrub older turns that would immediately be sliced off.
  for (let i = msgs.length - 1; i >= 0 && rawEntries.length < cap; i -= 1) {
    const m = msgs[i];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '').toLowerCase();
    if (role === 'system') {
      const kind = String(m.kind || '').toLowerCase();
      if (['pr-staged', 'worktree', 'goal-status', 'handoff'].includes(kind)) {
        const text = safeText(m.text || '', 136);
        if (text) {
          rawEntries.push({
            id: m.id || `sys-${i}`,
            kind: 'milestone',
            at: m.at || m.ts || '',
            startedAt: m.at || m.ts || '',
            elapsedSec: null,
            status: 'done',
            model: safeText(m.model || lead.modelShort || lead.modelLabel || lead.model || '', 40),
            provider: String(m.toProvider || lead.provider || ''),
            trigger: '',
            title: text,
            highlights: [],
            files: [],
            commands: [],
            toolCallCount: 0,
            toolSummary: kind === 'handoff' ? 'Model switch' : (kind === 'pr-staged' ? 'PR staged' : kind),
          });
        }
      }
      continue;
    }
    if (role !== 'assistant') continue;

    const isLast = i === msgs.length - 1;
    const status = turnStatus(m, isLast, lead.status);
    const tools = summarizeToolEvents(m);
    const { title, highlights } = deriveHeadlineAndHighlights(m, tools, isLast ? lead.statusLine : '');
    const elapsedRaw = Number(m.elapsedSec);
    const elapsedSec = Number.isFinite(elapsedRaw) && elapsedRaw >= 0 ? Math.round(elapsedRaw) : null;
    rawEntries.push({
      id: m.id || `turn-${i}`,
      kind: 'turn',
      at: m.completedAt || m.at || m.ts || '',
      startedAt: m.at || m.ts || '',
      elapsedSec,
      status,
      model: safeText(m.modelShort || m.modelLabel || m.model || lead.modelShort || lead.modelLabel || lead.model || '', 40),
      provider: String(m.provider || lead.provider || ''),
      trigger: findTriggerBefore(msgs, i),
      title,
      highlights,
      files: tools.files,
      commands: tools.commands,
      toolCallCount: tools.toolCallCount,
      toolSummary: tools.toolSummary,
    });
  }

  return rawEntries;
}

export function summarizeLeadChangelog(lead, historyMessages = null) {
  const entries = extractLeadChangelogEntries(lead, historyMessages, { limit: 25 });
  const latestTurn = entries.find((e) => e.kind === 'turn') || entries[0] || null;
  const recentFiles = new Set();
  for (const e of entries.slice(0, 5)) {
    for (const f of e.files || []) recentFiles.add(f);
  }
  const diffCount = Array.isArray(lead?.diffs) ? lead.diffs.length : 0;
  return {
    count: entries.length,
    latestAt: latestTurn?.at || null,
    latestTitle: latestTurn?.title || '',
    latestStatus: latestTurn?.status || (String(lead?.status || '').toLowerCase() === 'working' ? 'working' : 'idle'),
    latestActions: latestTurn?.toolSummary || '',
    recentFilesCount: recentFiles.size,
    diffCount,
  };
}
