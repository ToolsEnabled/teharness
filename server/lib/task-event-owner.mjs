import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

import {
  DEFAULT_SCHEDULER_FALLBACK_WAKE_MS,
  MAX_SCHEDULER_DEMAND_RETRIES,
  MAX_SCHEDULER_DURATION_MS,
  MAX_SCHEDULER_TURNS_LIMIT,
  MAX_SCHEDULER_WAKE_MS,
  MIN_SCHEDULER_DURATION_MS,
  MIN_SCHEDULER_WAKE_MS,
  extractToolSchedulerWake,
  formatIntervalMs,
  nextCronTimeMs,
  parseCronExpr,
  parseDurationCompound,
  parseWakeSpec,
} from './goal-loop.mjs';

export const OWNER_KINDS = Object.freeze(['event-owner', 'task-owner', 'event-planner']);
export const MAX_OWNER_STEPS = 8;
export const MAX_OWNER_TRIGGERS = 12;
export const MAX_OWNER_HISTORY = 8;
export const DEFAULT_EVENT_COOLDOWN_SEC = 60;
export const DEFAULT_EVENT_POLL_SEC = 15;
export const DEFAULT_REMOTE_POLL_SEC = 30;
export const MAX_OWNER_DEMAND_RETRIES = MAX_SCHEDULER_DEMAND_RETRIES;
export const DEFAULT_OWNER_FALLBACK_WAKE_MS = DEFAULT_SCHEDULER_FALLBACK_WAKE_MS;

export const OWNER_DONE_MARKER = '<!-- OWNER_DONE -->';
export const OWNER_CANCELLED_MARKER = '<!-- OWNER_CANCELLED -->';

const EVENT_OWNER_SLASH_RE = /^\/event[-_]?owner(?:\s|$)/i;
const TASK_OWNER_SLASH_RE = /^\/task[-_]?owner(?:\s|$)/i;
const EVENT_PLANNER_SLASH_RE = /^\/event[-_]?planner(?:\s|$)/i;

export function isEventOwnerSlashMessage(text) {
  return EVENT_OWNER_SLASH_RE.test(String(text || '').trim());
}

export function isTaskOwnerSlashMessage(text) {
  return TASK_OWNER_SLASH_RE.test(String(text || '').trim());
}

export function isEventPlannerSlashMessage(text) {
  return EVENT_PLANNER_SLASH_RE.test(String(text || '').trim());
}

export function matchOwnerSlashKind(text) {
  const s = String(text || '').trim();
  if (EVENT_OWNER_SLASH_RE.test(s)) return 'event-owner';
  if (TASK_OWNER_SLASH_RE.test(s)) return 'task-owner';
  if (EVENT_PLANNER_SLASH_RE.test(s)) return 'event-planner';
  return null;
}

export function isOwnerSlashMessage(text) {
  return matchOwnerSlashKind(text) !== null;
}

export function ownerKindLabel(kind) {
  if (kind === 'event-owner') return 'Event Owner';
  if (kind === 'event-planner') return 'Event Planner';
  return 'Task Owner';
}

export function ownerKindSlash(kind) {
  if (kind === 'event-owner') return '/event-owner';
  if (kind === 'event-planner') return '/event-planner';
  return '/task-owner';
}

function clampText(val, maxLen = 200) {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : s;
}

function maskCodeForMarkerScan(text) {
  const s = String(text || '');
  return s
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

function stripRangeList(text, ranges) {
  if (!ranges.length) return text;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = '';
  let pos = 0;
  for (const [start, end] of sorted) {
    if (start < pos) continue;
    out += text.slice(pos, start);
    pos = end;
  }
  out += text.slice(pos);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function tokenizePreservingQuotes(input) {
  const tokens = [];
  let i = 0;
  const s = String(input || '');
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    const start = i;
    const quote = s[i] === '"' || s[i] === "'" ? s[i] : null;
    if (quote) {
      i += 1;
      let val = '';
      while (i < s.length && s[i] !== quote) {
        if (s[i] === '\\' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
        } else {
          val += s[i];
          i += 1;
        }
      }
      if (i < s.length && s[i] === quote) i += 1;
      tokens.push({ value: val, quoted: true, start, end: i });
    } else {
      let val = '';
      while (i < s.length && !/\s/.test(s[i])) {
        val += s[i];
        i += 1;
      }
      tokens.push({ value: val, quoted: false, start, end: i });
    }
  }
  return tokens;
}

function parseMaxTimeArg(strTokens, idx) {
  const cur = strTokens[idx];
  if (!cur) return null;
  const eqFlag = cur.match(/^--?(?:max-time|maxtime|m)=(.+)$/i);
  if (eqFlag) {
    const raw = eqFlag[1].trim();
    const ms = /^\d+$/.test(raw) ? Number(raw) * 60_000 : parseDurationCompound(raw);
    return ms !== null ? { value: ms, consumed: 1 } : { error: `Invalid max time "${raw}".` };
  }
  if (/^--?(?:max-time|maxtime|m)$/i.test(cur)) {
    const next = strTokens[idx + 1];
    if (!next) return { error: `${cur} requires a duration (e.g. 2h, 45m).` };
    const ms = /^\d+$/.test(next) ? Number(next) * 60_000 : parseDurationCompound(next);
    return ms !== null ? { value: ms, consumed: 2 } : { error: `Invalid max time "${next}".` };
  }
  const mPrefix = cur.match(/^m=(\S+)$/i);
  if (mPrefix) {
    const raw = mPrefix[1];
    const ms = /^\d+$/.test(raw) ? Number(raw) * 60_000 : parseDurationCompound(raw);
    return ms !== null ? { value: ms, consumed: 1 } : { error: `Invalid max time "${raw}".` };
  }
  if (/^\d+(?:ms|s|m|h|d)(?:\d+(?:ms|s|m|h|d))*$/i.test(cur)) {
    const ms = parseDurationCompound(cur);
    if (ms !== null) return { value: ms, consumed: 1 };
  }
  return null;
}

function parseMaxTurnsArg(strTokens, idx) {
  const cur = strTokens[idx];
  if (!cur) return null;
  const eqFlag = cur.match(/^--?(?:max-turns|maxturns|turns|t)=(\d+)$/i);
  if (eqFlag) return { value: Number(eqFlag[1]), consumed: 1 };
  if (/^--?(?:max-turns|maxturns|turns|t)$/i.test(cur)) {
    const next = strTokens[idx + 1];
    if (next && /^\d+$/.test(next)) return { value: Number(next), consumed: 2 };
    return null;
  }
  const tSuffix = cur.match(/^(\d+)t$/i);
  if (tSuffix) return { value: Number(tSuffix[1]), consumed: 1 };
  const tPrefix = cur.match(/^t=(\d+)$/i);
  if (tPrefix) return { value: Number(tPrefix[1]), consumed: 1 };
  return null;
}

function validateMaxDuration(ms, { minDurationMs = MIN_SCHEDULER_DURATION_MS } = {}) {
  if (!Number.isFinite(ms) || ms < minDurationMs) {
    return `Max time must be at least ${formatIntervalMs(minDurationMs)}.`;
  }
  if (ms > MAX_SCHEDULER_DURATION_MS) {
    return `Max time must be at most ${formatIntervalMs(MAX_SCHEDULER_DURATION_MS)}.`;
  }
  return null;
}

function validateMaxTurns(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_SCHEDULER_TURNS_LIMIT) {
    return `Max turns must be an integer between 1 and ${MAX_SCHEDULER_TURNS_LIMIT}.`;
  }
  return null;
}

export function parseOwnerCommand(kind, rawText, { minDurationMs = MIN_SCHEDULER_DURATION_MS, hasActiveOwnerPlan = false } = {}) {
  const resolvedKind = OWNER_KINDS.includes(kind) ? kind : (matchOwnerSlashKind(rawText) || 'task-owner');
  const slash = ownerKindSlash(resolvedKind);
  const trimmed = String(rawText || '').trim();
  const body = trimmed
    .replace(/^\/(?:event[-_]?owner|task[-_]?owner|event[-_]?planner)(?:\s+|$)/i, '')
    .trim();
  if (!body) return { ok: true, kind: resolvedKind, action: 'status' };

  const tokens = tokenizePreservingQuotes(body);
  const first = tokens[0].value.toLowerCase();

  if (['status', 'list', 'plan', 'show'].includes(first) && tokens.length === 1) {
    return { ok: true, kind: resolvedKind, action: 'status' };
  }
  if (['stop', 'clear', 'cancel', 'off'].includes(first) && tokens.length === 1) {
    return { ok: true, kind: resolvedKind, action: 'stop' };
  }
  if (first === 'pause' && tokens.length === 1) {
    return { ok: true, kind: resolvedKind, action: 'pause' };
  }
  if ((first === 'wake' || first === 'now') && tokens.length === 1) {
    return { ok: true, kind: resolvedKind, action: 'wake', reason: null };
  }
  if (hasActiveOwnerPlan && (first === 'wake' || first === 'now') && tokens.length > 1) {
    return { ok: true, kind: resolvedKind, action: 'wake', reason: body.slice(tokens[0].end).trim() };
  }
  if (hasActiveOwnerPlan && ['fire', 'emit', 'trigger', 'test'].includes(first)) {
    const target = tokens[1] ? tokens[1].value.trim() : null;
    const detail = tokens.length > 2 ? body.slice(tokens[1].end).trim() : null;
    return { ok: true, kind: resolvedKind, action: 'fire', target, detail };
  }
  if (first === 'edit' && tokens.length >= 2 && hasActiveOwnerPlan) {
    const rest = body.slice(tokens[0].end).trim();
    if (!rest) return { ok: false, error: 'missing_objective', message: `Usage: ${slash} edit <new prompt>` };
    return { ok: true, kind: resolvedKind, action: 'edit', objective: rest };
  }
  if (first === 'resume') {
    const strTokens = tokens.map((x) => x.value);
    let idx = 1;
    let maxDurationMs = null;
    let maxTurns = null;
    while (idx < tokens.length) {
      if (maxDurationMs === null) {
        const mt = parseMaxTimeArg(strTokens, idx);
        if (mt?.error) return { ok: false, error: 'invalid_max_time', message: mt.error };
        if (mt) {
          const err = validateMaxDuration(mt.value, { minDurationMs });
          if (err) return { ok: false, error: 'invalid_max_time', message: err };
          maxDurationMs = mt.value;
          idx += mt.consumed;
          continue;
        }
      }
      if (maxTurns === null) {
        const tt = parseMaxTurnsArg(strTokens, idx);
        if (tt) {
          const err = validateMaxTurns(tt.value);
          if (err) return { ok: false, error: 'invalid_turns', message: err };
          maxTurns = tt.value;
          idx += tt.consumed;
          continue;
        }
      }
      break;
    }
    if (idx === tokens.length) {
      return { ok: true, kind: resolvedKind, action: 'resume', maxDurationMs, maxTurns };
    }
  }

  const strTokens = tokens.map((x) => x.value);
  let idx = 0;
  let maxDurationMs = null;
  let maxTurns = null;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.quoted) break;
    if (maxDurationMs === null) {
      const mt = parseMaxTimeArg(strTokens, idx);
      if (mt?.error) return { ok: false, error: 'invalid_max_time', message: mt.error };
      if (mt) {
        const err = validateMaxDuration(mt.value, { minDurationMs });
        if (err) return { ok: false, error: 'invalid_max_time', message: err };
        maxDurationMs = mt.value;
        idx += mt.consumed;
        continue;
      }
    }
    if (maxTurns === null) {
      const tt = parseMaxTurnsArg(strTokens, idx);
      if (tt) {
        const err = validateMaxTurns(tt.value);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        maxTurns = tt.value;
        idx += tt.consumed;
        continue;
      }
    }
    break;
  }

  const objective = idx < tokens.length ? body.slice(tokens[idx].start).trim() : '';
  if (!objective) {
    return {
      ok: false,
      error: 'missing_objective',
      message: `Usage: ${slash} [#m] [#t] <prompt> | status | pause | resume | wake | fire | stop`,
    };
  }

  return {
    ok: true,
    kind: resolvedKind,
    action: 'start',
    objective,
    maxDurationMs,
    maxDurationLabel: maxDurationMs ? formatIntervalMs(maxDurationMs) : null,
    maxTurns,
  };
}

function normalizeMetricName(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['ram', 'ram_pct', 'ram_percent', 'mem', 'memory', 'mem_pct', 'memory_pct', 'memory_percent'].includes(s)) return 'ram_pct';
  if (['ram_avail_mb', 'ram_free_mb', 'mem_avail_mb', 'mem_free_mb', 'free_ram_mb', 'avail_ram_mb', 'free_mem_mb'].includes(s)) return 'ram_avail_mb';
  if (['cpu', 'cpu_pct', 'cpu_percent', 'cpu_busy', 'cpu_busy_pct'].includes(s)) return 'cpu_pct';
  if (['load', 'load1m', 'load_1m', 'loadavg'].includes(s)) return 'load1m';
  if (['disk', 'disk_pct', 'disk_percent', 'disk_used_pct'].includes(s)) return 'disk_pct';
  return null;
}

function normalizeComparisonOp(raw, fallback = '>=') {
  const s = String(raw || '').trim();
  if (['>=', '>', '<=', '<', '==', '!='].includes(s)) return s;
  if (s === '=' || s === 'eq') return '==';
  if (s === 'gte') return '>=';
  if (s === 'gt') return '>';
  if (s === 'lte') return '<=';
  if (s === 'lt') return '<';
  if (s === 'ne' || s === 'neq') return '!=';
  return fallback;
}

function metricDefaultLabel(spec) {
  const unit = spec.metric === 'ram_avail_mb' ? ' MB'
    : (spec.metric === 'load1m' ? '' : '%');
  const name = spec.metric === 'ram_pct' ? 'RAM'
    : spec.metric === 'ram_avail_mb' ? 'Free RAM'
    : spec.metric === 'cpu_pct' ? 'CPU'
    : spec.metric === 'disk_pct' ? 'Disk'
    : 'Load';
  const target = spec.target && spec.target !== 'any' ? ` (${spec.target})` : ' (any computer)';
  return `${name} ${spec.op} ${spec.threshold}${unit}${target}`;
}

export function parseTriggerShorthand(rawLine) {
  const raw = String(rawLine || '').trim();
  if (!raw) return null;
  const pipeIdx = raw.indexOf('|');
  const expr = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).trim();
  const labelOverride = pipeIdx >= 0 ? clampText(raw.slice(pipeIdx + 1), 100) : '';

  const metricMatch = expr.match(
    /^(ram(?:_pct|_percent|_avail_mb|_free_mb)?|memory(?:_pct)?|mem(?:_pct|_avail_mb|_free_mb)?|free_ram_mb|cpu(?:_pct|_percent)?|load(?:1m|_1m)?|disk(?:_pct)?)\s*(>=|<=|!=|==|>|<|=)\s*(\d+(?:\.\d+)?)\s*(?:%|mb|mib|gb)?(?:\s+(?:on|target)\s+(.+))?$/i,
  );
  if (metricMatch) {
    const metric = normalizeMetricName(metricMatch[1]);
    const op = normalizeComparisonOp(metricMatch[2], '>=');
    const threshold = Number(metricMatch[3]);
    const target = clampText(metricMatch[4] || 'any', 64) || 'any';
    if (metric && Number.isFinite(threshold)) {
      return {
        type: 'metric',
        label: labelOverride || metricDefaultLabel({ metric, op, threshold, target }),
        spec: { metric, op, threshold, target },
      };
    }
  }

  const compMatch = expr.match(/^(?:computer|host|node)\s+(offline|online)(?:\s+(?:on\s+)?(.+))?$/i);
  if (compMatch) {
    const status = compMatch[1].toLowerCase();
    const target = clampText(compMatch[2] || 'any', 64) || 'any';
    return {
      type: 'computer_status',
      label: labelOverride || `Computer ${status} (${target})`,
      spec: { status, target },
    };
  }

  const hookMatch = expr.match(/^(?:webhook|topic|event)\s*[:\s]\s*([A-Za-z0-9._:*\/-]+)$/i);
  if (hookMatch) {
    const topic = hookMatch[1].trim().toLowerCase();
    return {
      type: 'webhook',
      label: labelOverride || `Event: ${topic}`,
      spec: { topic },
    };
  }

  const httpMatch = expr.match(/^http\s+(https?:\/\/\S+)(?:\s+(?:status\s*(!=|==|=)\s*(\d{3})|(unreachable)))?$/i);
  if (httpMatch) {
    const url = httpMatch[1].trim();
    const isUnreach = Boolean(httpMatch[4]);
    const op = httpMatch[2];
    const code = httpMatch[3] ? Number(httpMatch[3]) : 200;
    const condition = isUnreach ? 'unreachable' : (op === '==' || op === '=' ? 'status_is' : 'status_not');
    return {
      type: 'http',
      label: labelOverride || (condition === 'unreachable' ? `HTTP unreachable ${url}` : `HTTP ${url} ${condition === 'status_is' ? '==' : '!='} ${code}`),
      spec: { url, expectStatus: code, condition, timeoutMs: 5000 },
    };
  }

  const fileMatch = expr.match(/^file\s+(exists|missing|changed|contains)\s+(.+)$/i);
  if (fileMatch) {
    const condition = fileMatch[1].toLowerCase();
    let rest = fileMatch[2].trim();
    let pattern = null;
    if (condition === 'contains') {
      const m = rest.match(/^(\S+)\s+(.+)$/);
      if (m) {
        rest = m[1];
        pattern = m[2].trim().replace(/^["']|["']$/g, '');
      }
    }
    const filePath = rest.replace(/^["']|["']$/g, '');
    return {
      type: 'file',
      label: labelOverride || `File ${condition}: ${path.basename(filePath) || filePath}`,
      spec: { path: filePath, condition, ...(pattern ? { pattern } : {}) },
    };
  }

  const cmdMatch = expr.match(/^(?:cmd|command)\s+(.+?)(?:\s+exit\s*(!=|==|=)\s*0)?$/i);
  if (cmdMatch) {
    const cmd = cmdMatch[1].trim();
    const op = cmdMatch[2] || '!=';
    const condition = (op === '==' || op === '=') ? 'exit_zero' : 'exit_nonzero';
    return {
      type: 'command',
      label: labelOverride || `Cmd (${condition === 'exit_zero' ? 'exit 0' : 'exit != 0'}): ${clampText(cmd, 48)}`,
      spec: { cmd, condition, timeoutMs: 5000 },
    };
  }

  const hubMatch = expr.match(/^hub(?:_event)?\s+(worker_finished|worker_failed|lead_idle|lead_error|computer_offline|computer_online)(?:\s+(.+))?$/i);
  if (hubMatch) {
    const event = hubMatch[1].toLowerCase();
    const target = clampText(hubMatch[2] || '', 64) || null;
    return {
      type: 'hub_event',
      label: labelOverride || `Hub ${event}${target ? ` (${target})` : ''}`,
      spec: { event, ...(target ? { target } : {}) },
    };
  }

  return null;
}

function triggerCanonicalKey(t) {
  return JSON.stringify([t.type, t.spec]);
}

function safeParseLooseJson(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const cleaned = s.replace(/,\s*([}\]])/g, '$1');
    try {
      return JSON.parse(cleaned);
    } catch {
      return null;
    }
  }
}

export function normalizeTriggerSpec(raw, existingTriggers = []) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    obj = trimmed.startsWith('{') ? safeParseLooseJson(trimmed) : parseTriggerShorthand(trimmed);
  }
  if (!obj || typeof obj !== 'object') return null;

  const rawType = String(obj.type || obj.kind || '').trim().toLowerCase();
  const baseSpec = obj.spec && typeof obj.spec === 'object' ? obj.spec : obj;
  let type = null;
  let spec = null;
  let defaultLabel = '';

  if (['metric', 'ram', 'memory', 'cpu', 'disk', 'load', 'resource'].includes(rawType) || (!rawType && (baseSpec.metric || baseSpec.threshold !== undefined))) {
    const metric = normalizeMetricName(baseSpec.metric || (rawType !== 'metric' && rawType !== 'resource' ? rawType : 'ram_pct'));
    const threshold = Number(baseSpec.threshold ?? baseSpec.value);
    if (!metric || !Number.isFinite(threshold)) return null;
    const op = normalizeComparisonOp(baseSpec.op || baseSpec.operator || (metric === 'ram_avail_mb' ? '<=' : '>='), metric === 'ram_avail_mb' ? '<=' : '>=');
    const target = clampText(baseSpec.target || baseSpec.computer || baseSpec.host || 'any', 64) || 'any';
    type = 'metric';
    spec = { metric, op, threshold, target };
    defaultLabel = metricDefaultLabel(spec);
  } else if (['computer_status', 'computer', 'host_status', 'node_status'].includes(rawType)) {
    const status = String(baseSpec.status || baseSpec.state || 'offline').trim().toLowerCase() === 'online' ? 'online' : 'offline';
    const target = clampText(baseSpec.target || baseSpec.computer || baseSpec.host || 'any', 64) || 'any';
    type = 'computer_status';
    spec = { status, target };
    defaultLabel = `Computer ${status} (${target})`;
  } else if (rawType === 'file' || (!rawType && baseSpec.path)) {
    const filePath = String(baseSpec.path || baseSpec.file || '').trim();
    if (!filePath) return null;
    const condRaw = String(baseSpec.condition || 'exists').trim().toLowerCase();
    const condition = ['exists', 'missing', 'changed', 'contains'].includes(condRaw) ? condRaw : 'exists';
    const pattern = baseSpec.pattern !== undefined && baseSpec.pattern !== null ? String(baseSpec.pattern).slice(0, 200) : null;
    type = 'file';
    spec = { path: filePath.slice(0, 512), condition, ...(pattern ? { pattern } : {}) };
    defaultLabel = `File ${condition}: ${path.basename(filePath) || filePath}`;
  } else if (rawType === 'http' || rawType === 'url' || (!rawType && baseSpec.url)) {
    const url = String(baseSpec.url || '').trim();
    if (!/^https?:\/\/\S+/i.test(url)) return null;
    const condRaw = String(baseSpec.condition || 'status_not').trim().toLowerCase();
    const condition = ['status_not', 'status_is', 'unreachable', 'contains', 'not_contains'].includes(condRaw) ? condRaw : 'status_not';
    const expectStatus = Number.isInteger(Number(baseSpec.expectStatus ?? baseSpec.status)) ? Number(baseSpec.expectStatus ?? baseSpec.status) : 200;
    const pattern = baseSpec.pattern !== undefined && baseSpec.pattern !== null ? String(baseSpec.pattern).slice(0, 200) : null;
    const timeoutMs = Math.max(500, Math.min(15_000, Number(baseSpec.timeoutMs) || 5000));
    type = 'http';
    spec = { url: url.slice(0, 512), condition, expectStatus, timeoutMs, ...(pattern ? { pattern } : {}) };
    defaultLabel = `HTTP ${condition === 'unreachable' ? 'down' : `${condition} ${expectStatus}`}: ${clampText(url, 48)}`;
  } else if (rawType === 'command' || rawType === 'cmd' || rawType === 'shell' || (!rawType && baseSpec.cmd)) {
    const cmd = String(baseSpec.cmd || baseSpec.command || '').trim();
    if (!cmd) return null;
    const condRaw = String(baseSpec.condition || 'exit_nonzero').trim().toLowerCase();
    const condition = ['exit_zero', 'exit_nonzero', 'stdout_contains', 'stdout_not_contains'].includes(condRaw) ? condRaw : 'exit_nonzero';
    const pattern = baseSpec.pattern !== undefined && baseSpec.pattern !== null ? String(baseSpec.pattern).slice(0, 200) : null;
    const timeoutMs = Math.max(500, Math.min(15_000, Number(baseSpec.timeoutMs) || 5000));
    type = 'command';
    spec = { cmd: cmd.slice(0, 512), condition, timeoutMs, ...(pattern ? { pattern } : {}) };
    defaultLabel = `Cmd: ${clampText(cmd, 48)}`;
  } else if (['webhook', 'event', 'topic', 'custom'].includes(rawType) || (!rawType && baseSpec.topic)) {
    const topic = String(baseSpec.topic || baseSpec.event || baseSpec.name || 'custom').trim().toLowerCase().replace(/\s+/g, '-').slice(0, 80);
    if (!topic) return null;
    type = 'webhook';
    spec = { topic };
    defaultLabel = `Event: ${topic}`;
  } else if (rawType === 'hub_event' || rawType === 'hub') {
    const ev = String(baseSpec.event || '').trim().toLowerCase();
    if (!['worker_finished', 'worker_failed', 'lead_idle', 'lead_error', 'computer_offline', 'computer_online'].includes(ev)) return null;
    const target = clampText(baseSpec.target || '', 64) || null;
    type = 'hub_event';
    spec = { event: ev, ...(target ? { target } : {}) };
    defaultLabel = `Hub ${ev}${target ? ` (${target})` : ''}`;
  } else {
    return null;
  }

  const label = clampText(obj.label || obj.name || defaultLabel, 110) || defaultLabel;
  const description = obj.description ? clampText(obj.description, 220) : null;
  const rawId = typeof obj.id === 'string' && /^[A-Za-z0-9._:-]{1,48}$/.test(obj.id.trim()) ? obj.id.trim() : null;
  const key = triggerCanonicalKey({ type, spec });
  const prev = Array.isArray(existingTriggers)
    ? existingTriggers.find((t) => (rawId && t.id === rawId) || triggerCanonicalKey(t) === key)
    : null;

  const defaultPoll = (type === 'http' || type === 'command') ? DEFAULT_REMOTE_POLL_SEC : DEFAULT_EVENT_POLL_SEC;
  const cooldownSec = Number.isFinite(Number(obj.cooldownSec))
    ? Math.max(1, Math.min(86_400, Math.round(Number(obj.cooldownSec))))
    : (prev?.cooldownSec ?? DEFAULT_EVENT_COOLDOWN_SEC);
  const pollIntervalSec = Number.isFinite(Number(obj.pollIntervalSec))
    ? Math.max(1, Math.min(3600, Math.round(Number(obj.pollIntervalSec))))
    : (prev?.pollIntervalSec ?? defaultPoll);

  return {
    id: rawId || prev?.id || `ev_${crypto.randomBytes(3).toString('hex')}`,
    type,
    label,
    description,
    enabled: obj.enabled !== false,
    once: Boolean(obj.once),
    repeatWhileTrue: Boolean(obj.repeatWhileTrue),
    cooldownSec,
    pollIntervalSec,
    spec,
    lastCheckedAt: prev?.lastCheckedAt ?? null,
    lastConditionMet: prev?.lastConditionMet ?? false,
    lastFiredAt: prev?.lastFiredAt ?? null,
    fireCount: prev?.fireCount ?? 0,
    lastValue: prev?.lastValue ?? null,
    lastError: prev?.lastError ?? null,
    ...(prev?.lastFileSig ? { lastFileSig: prev.lastFileSig } : {}),
  };
}

function normalizePlanSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return null;
  const out = [];
  for (let i = 0; i < rawSteps.length && out.length < MAX_OWNER_STEPS; i += 1) {
    const item = rawSteps[i];
    if (typeof item === 'string') {
      const text = clampText(item, 140);
      if (text) out.push({ id: `s${out.length + 1}`, text, status: 'pending' });
    } else if (item && typeof item === 'object') {
      const text = clampText(item.text || item.title || item.label || item.step || '', 140);
      if (!text) continue;
      const stRaw = String(item.status || 'pending').trim().toLowerCase();
      const status = ['done', 'completed', 'complete'].includes(stRaw) ? 'done'
        : ['in_progress', 'active', 'running', 'working'].includes(stRaw) ? 'in_progress'
        : ['blocked', 'failed', 'error'].includes(stRaw) ? 'blocked'
        : 'pending';
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 24) : `s${out.length + 1}`;
      out.push({ id, text, status });
    }
  }
  return out;
}

function parseScheduleSpecObject(rawSchedule, nowMs, { minWakeMs = MIN_SCHEDULER_WAKE_MS, maxWakeMs = MAX_SCHEDULER_WAKE_MS } = {}) {
  if (rawSchedule === null || rawSchedule === false) {
    return { clear: true };
  }
  if (typeof rawSchedule === 'string') {
    const s = rawSchedule.trim();
    if (!s || /^(?:none|clear|off|disabled)$/i.test(s)) return { clear: true };
    const cronPref = s.match(/^cron\s+(.+)$/i);
    if (cronPref) {
      const cronExpr = cronPref[1].trim();
      const parsedCron = parseCronExpr(cronExpr);
      if (!parsedCron) return null;
      const nextMs = nextCronTimeMs(cronExpr, nowMs);
      if (!nextMs) return null;
      return {
        wakeAtMs: nextMs,
        wakeAtIso: new Date(nextMs).toISOString(),
        cronExpr,
        intervalLabel: `cron ${cronExpr}`,
        reason: null,
      };
    }
    const pipeIdx = s.indexOf('|');
    const whenPart = (pipeIdx >= 0 ? s.slice(0, pipeIdx) : s).trim();
    const reasonPart = pipeIdx >= 0 ? clampText(s.slice(pipeIdx + 1), 220) : null;
    const wake = parseWakeSpec(whenPart, nowMs, { minWakeMs, maxWakeMs });
    if (!wake.ok) return null;
    return {
      wakeAtMs: wake.wakeAtMs,
      wakeAtIso: wake.wakeAtIso,
      cronExpr: null,
      intervalLabel: wake.label,
      reason: reasonPart || null,
    };
  }
  if (rawSchedule && typeof rawSchedule === 'object') {
    if (rawSchedule.clear === true || rawSchedule.enabled === false) return { clear: true };
    const reason = rawSchedule.reason || rawSchedule.note ? clampText(rawSchedule.reason || rawSchedule.note, 220) : null;
    if (typeof rawSchedule.cron === 'string' && rawSchedule.cron.trim()) {
      const cronExpr = rawSchedule.cron.trim();
      if (!parseCronExpr(cronExpr)) return null;
      const nextMs = nextCronTimeMs(cronExpr, nowMs);
      if (!nextMs) return null;
      return {
        wakeAtMs: nextMs,
        wakeAtIso: new Date(nextMs).toISOString(),
        cronExpr,
        intervalLabel: `cron ${cronExpr}`,
        reason,
      };
    }
    const whenVal = rawSchedule.when || rawSchedule.nextWakeAt || rawSchedule.in || rawSchedule.at;
    if (typeof whenVal === 'string' && whenVal.trim()) {
      const s = whenVal.trim();
      if (/^(?:none|clear|off|disabled)$/i.test(s)) return { clear: true };
      const cronPref = s.match(/^cron\s+(.+)$/i);
      if (cronPref) {
        const cronExpr = cronPref[1].trim();
        if (!parseCronExpr(cronExpr)) return null;
        const nextMs = nextCronTimeMs(cronExpr, nowMs);
        if (!nextMs) return null;
        return {
          wakeAtMs: nextMs,
          wakeAtIso: new Date(nextMs).toISOString(),
          cronExpr,
          intervalLabel: `cron ${cronExpr}`,
          reason,
        };
      }
      const wake = parseWakeSpec(s, nowMs, { minWakeMs, maxWakeMs });
      if (!wake.ok) return null;
      return {
        wakeAtMs: wake.wakeAtMs,
        wakeAtIso: wake.wakeAtIso,
        cronExpr: null,
        intervalLabel: wake.label,
        reason,
      };
    }
  }
  return null;
}

export function parseOwnerTurnOutcome(text, nowMs = Date.now(), {
  minWakeMs = MIN_SCHEDULER_WAKE_MS,
  maxWakeMs = MAX_SCHEDULER_WAKE_MS,
  toolEvents = null,
} = {}) {
  const raw = String(text || '');
  const masked = maskCodeForMarkerScan(raw);
  const ranges = [];

  let outcome = null;
  let reason = null;
  let planPatch = null;
  let triggersPatch = null;
  let replaceTriggers = false;
  let clearTriggers = false;
  let schedulePatch = null;
  let clearSchedule = false;
  const addedTriggers = [];

  const doneRe = /<!--\s*(?:OWNER|TASK_OWNER|EVENT_OWNER|EVENT_PLANNER|SCHEDULER)_(?:DONE|ACHIEVED|COMPLETE)\s*-->/gi;
  const cancelledRe = /<!--\s*(?:OWNER|TASK_OWNER|EVENT_OWNER|EVENT_PLANNER|SCHEDULER)_CANCELLED\s*-->/gi;
  const blockedRe = /<!--\s*(?:OWNER|TASK_OWNER|EVENT_OWNER|EVENT_PLANNER|SCHEDULER)_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/gi;
  const planRe = /<!--\s*(?:OWNER_PLAN|TASK_PLAN|EVENT_PLAN)\s*:?\s*([\s\S]*?)-->/gi;
  const watchCommentRe = /<!--\s*(?:EVENT_WATCH|EVENT_TRIGGER)\s*:\s*([\s\S]*?)-->/gi;
  const watchBracketRe = /\[TEHarness\s+event-watch\s*:\s*([^\]]+)\]/gi;
  const clearTriggersRe = /<!--\s*(?:EVENT_CLEAR|TRIGGERS_CLEAR)\s*-->/gi;
  const clearScheduleRe = /<!--\s*(?:SCHEDULE_CLEAR|SCHEDULER_CLEAR)\s*-->/gi;
  const wakeCommentRe = /<!--\s*(?:OWNER_WAKE|SCHEDULER_WAKE|WAKE)\s*:\s*([\s\S]*?)-->/gi;
  const wakeBracketRe = /\[TEHarness\s+wake\s*:\s*([^\]]+)\]/gi;

  for (const m of masked.matchAll(doneRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    outcome = 'done';
  }
  for (const m of masked.matchAll(cancelledRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) outcome = 'cancelled';
  }
  for (const m of masked.matchAll(blockedRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) {
      outcome = 'blocked';
      const rawMatch = raw.slice(m.index, m.index + m[0].length);
      const inner = rawMatch.match(/<!--\s*(?:OWNER|TASK_OWNER|EVENT_OWNER|EVENT_PLANNER|SCHEDULER)_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/i);
      reason = clampText(inner?.[1] || '', 240) || 'Blocked pending operator input';
    }
  }
  for (const m of masked.matchAll(clearTriggersRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    clearTriggers = true;
  }
  for (const m of masked.matchAll(clearScheduleRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    clearSchedule = true;
  }

  for (const m of masked.matchAll(planRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const inner = rawMatch.match(/<!--\s*(?:OWNER_PLAN|TASK_PLAN|EVENT_PLAN)\s*:?\s*([\s\S]*?)-->/i);
    const parsed = safeParseLooseJson(inner?.[1] || '');
    if (!parsed || typeof parsed !== 'object') continue;
    planPatch = {
      ...(planPatch || {}),
      ...(typeof parsed.title === 'string' && parsed.title.trim() ? { title: clampText(parsed.title, 100) } : {}),
      ...(typeof parsed.summary === 'string' && parsed.summary.trim() ? { summary: clampText(parsed.summary, 280) } : {}),
      ...(typeof parsed.phase === 'string' && parsed.phase.trim() ? { phase: clampText(parsed.phase, 48) } : {}),
      ...(typeof parsed.wakeStrategy === 'string' && parsed.wakeStrategy.trim() ? { wakeStrategy: clampText(parsed.wakeStrategy, 180) } : {}),
    };
    const steps = normalizePlanSteps(parsed.steps);
    if (steps !== null) planPatch.steps = steps;
    if (parsed.clearTriggers === true) {
      clearTriggers = true;
      triggersPatch = [];
      replaceTriggers = true;
    } else if (Array.isArray(parsed.triggers)) {
      triggersPatch = parsed.triggers;
      replaceTriggers = true;
      clearTriggers = parsed.triggers.length === 0;
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'schedule')) {
      const sp = parseScheduleSpecObject(parsed.schedule, nowMs, { minWakeMs, maxWakeMs });
      if (sp?.clear) {
        clearSchedule = true;
        schedulePatch = null;
      } else if (sp) {
        clearSchedule = false;
        schedulePatch = sp;
      }
    }
    if (parsed.clearSchedule === true) {
      clearSchedule = true;
      schedulePatch = null;
    }
    if (typeof parsed.status === 'string') {
      const st = parsed.status.trim().toLowerCase();
      if (!outcome && ['done', 'completed', 'complete'].includes(st)) outcome = 'done';
      else if (!outcome && st === 'cancelled') outcome = 'cancelled';
      else if (!outcome && st === 'blocked') {
        outcome = 'blocked';
        reason = clampText(parsed.blockedReason || parsed.reason || parsed.summary || '', 240) || 'Blocked pending operator input';
      }
    }
  }

  for (const m of masked.matchAll(watchCommentRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const payload = rawMatch.match(/<!--\s*(?:EVENT_WATCH|EVENT_TRIGGER)\s*:\s*([\s\S]*?)-->/i)?.[1]?.trim();
    if (payload) addedTriggers.push(payload);
  }
  for (const m of masked.matchAll(watchBracketRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const payload = rawMatch.match(/\[TEHarness\s+event-watch\s*:\s*([^\]]+)\]/i)?.[1]?.trim();
    if (payload) addedTriggers.push(payload);
  }

  const handleWakePayload = (payload) => {
    const sp = parseScheduleSpecObject(payload, nowMs, { minWakeMs, maxWakeMs });
    if (sp?.clear) {
      clearSchedule = true;
      schedulePatch = null;
    } else if (sp) {
      clearSchedule = false;
      schedulePatch = sp;
    }
  };
  for (const m of masked.matchAll(wakeCommentRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const payload = rawMatch.match(/<!--\s*(?:OWNER_WAKE|SCHEDULER_WAKE|WAKE)\s*:\s*([\s\S]*?)-->/i)?.[1]?.trim();
    if (payload) handleWakePayload(payload);
  }
  for (const m of masked.matchAll(wakeBracketRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const payload = rawMatch.match(/\[TEHarness\s+wake\s*:\s*([^\]]+)\]/i)?.[1]?.trim();
    if (payload) handleWakePayload(payload);
  }

  if (!outcome && !schedulePatch && !clearSchedule && Array.isArray(toolEvents) && toolEvents.length) {
    const toolWake = extractToolSchedulerWake(toolEvents, nowMs, { minWakeMs, maxWakeMs });
    if (toolWake?.wakeAtMs) {
      schedulePatch = {
        wakeAtMs: toolWake.wakeAtMs,
        wakeAtIso: toolWake.wakeAtIso,
        cronExpr: null,
        intervalLabel: toolWake.label,
        reason: toolWake.note || null,
      };
    }
  }

  if (addedTriggers.length) {
    if (triggersPatch === null) {
      triggersPatch = addedTriggers;
      replaceTriggers = false;
    } else {
      triggersPatch = [...triggersPatch, ...addedTriggers];
    }
    clearTriggers = false;
  }

  const hasDirective = Boolean(
    outcome || planPatch || triggersPatch !== null || clearTriggers || schedulePatch || clearSchedule,
  );

  return {
    outcome,
    reason,
    planPatch,
    triggersPatch,
    replaceTriggers,
    clearTriggers,
    schedulePatch,
    clearSchedule,
    hasDirective,
    cleanedText: ranges.length ? stripRangeList(raw, ranges) : raw,
  };
}

export function pushOwnerHistory(ownerPlan, kind, summary, now = new Date().toISOString()) {
  if (!ownerPlan) return;
  const list = Array.isArray(ownerPlan.history) ? ownerPlan.history : [];
  list.push({ at: now, kind, summary: clampText(summary, 180) });
  ownerPlan.history = list.slice(-MAX_OWNER_HISTORY);
}

export function deriveAutoWakeStrategy(ownerPlan) {
  const activeTriggers = (ownerPlan?.triggers || []).filter((t) => t.enabled);
  const parts = [];
  if (activeTriggers.length === 1) {
    parts.push(`Event: ${activeTriggers[0].label}`);
  } else if (activeTriggers.length > 1) {
    parts.push(`${activeTriggers.length} events (${activeTriggers.slice(0, 2).map((t) => t.label).join('; ')}${activeTriggers.length > 2 ? '…' : ''})`);
  }
  if (ownerPlan?.schedule?.nextWakeAt) {
    const lbl = ownerPlan.schedule.intervalLabel || ownerPlan.schedule.nextWakeAt;
    parts.push(`Schedule: ${lbl}`);
  }
  if (!parts.length) return 'No active wake trigger set';
  return clampText(parts.join(' + '), 180);
}

export function createOwnerPlanState({
  kind = 'task-owner',
  objective,
  maxDurationMs = null,
  maxDurationLabel = null,
  maxTurns = null,
  existingSchedule = null,
  existingTriggers = null,
  nowMs = Date.now(),
} = {}) {
  const now = new Date(nowMs).toISOString();
  const resolvedKind = OWNER_KINDS.includes(kind) ? kind : 'task-owner';
  const cleanObj = String(objective || '').trim();
  const initialTriggers = Array.isArray(existingTriggers)
    ? existingTriggers.map((t) => normalizeTriggerSpec(t, existingTriggers)).filter(Boolean).slice(0, MAX_OWNER_TRIGGERS)
    : [];
  const schedule = existingSchedule && typeof existingSchedule === 'object'
    ? {
        nextWakeAt: existingSchedule.nextWakeAt || null,
        wakeReason: existingSchedule.wakeReason || null,
        cronExpr: existingSchedule.cronExpr || null,
        intervalLabel: existingSchedule.intervalLabel || null,
        lastWakeAt: existingSchedule.lastWakeAt || null,
      }
    : {
        nextWakeAt: null,
        wakeReason: null,
        cronExpr: null,
        intervalLabel: null,
        lastWakeAt: null,
      };
  const state = {
    id: `own_${crypto.randomBytes(4).toString('hex')}`,
    kind: resolvedKind,
    status: 'planning',
    objective: cleanObj,
    maxDurationMs: maxDurationMs || null,
    maxDurationLabel: maxDurationLabel || (maxDurationMs ? formatIntervalMs(maxDurationMs) : null),
    deadlineAt: maxDurationMs ? new Date(nowMs + maxDurationMs).toISOString() : null,
    maxTurns: maxTurns || null,
    turnsCompleted: 0,
    wakesCount: 0,
    missingPlanStreak: 0,
    consecutiveErrors: 0,
    deferredWake: null,
    plan: {
      version: 1,
      title: clampText(cleanObj, 90) || ownerKindLabel(resolvedKind),
      summary: resolvedKind === 'event-owner'
        ? 'Setting up event trigger watch and response protocol from prompt.'
        : resolvedKind === 'event-planner'
          ? 'Planning deterministic event triggers and wake conditions.'
          : 'Writing initial living plan, wake-up schedule, and event triggers from prompt.',
      phase: 'Planning',
      steps: [
        {
          id: 's1',
          text: resolvedKind === 'event-owner'
            ? 'Define event trigger(s) and response plan'
            : 'Write living plan with wake schedules and/or event triggers',
          status: 'in_progress',
        },
      ],
      wakeStrategy: 'Planning wake triggers…',
      updatedAt: now,
      updatedOnTurn: 0,
    },
    triggers: initialTriggers,
    schedule,
    history: [{ at: now, kind: 'start', summary: `${ownerKindSlash(resolvedKind)} started` }],
    createdAt: now,
    updatedAt: now,
    lastRunAt: null,
    lastWakeAt: null,
    lastWakeSource: null,
    completedAt: null,
    lastNote: null,
  };
  if (initialTriggers.length || schedule.nextWakeAt) {
    state.plan.wakeStrategy = deriveAutoWakeStrategy(state);
  }
  return state;
}

export function hasActiveOwnerWakePath(ownerPlan, nowMs = Date.now()) {
  if (!ownerPlan) return false;
  const hasEnabledTrigger = Array.isArray(ownerPlan.triggers) && ownerPlan.triggers.some((t) => t && t.enabled);
  const nextMs = ownerPlan.schedule?.nextWakeAt ? Date.parse(ownerPlan.schedule.nextWakeAt) : NaN;
  const hasFutureSchedule = Number.isFinite(nextMs) && nextMs > nowMs - 1000;
  return hasEnabledTrigger || hasFutureSchedule;
}

export function applyOwnerOutcomeToState(ownerPlan, parsed, {
  turnNumber = 1,
  nowMs = Date.now(),
  deadlineMs = null,
  minWakeMs = MIN_SCHEDULER_WAKE_MS,
} = {}) {
  const now = new Date(nowMs).toISOString();
  let planChanged = false;
  let scheduleClampedNote = null;
  let limitReached = false;

  if (parsed.clearTriggers) {
    if ((ownerPlan.triggers || []).length > 0) planChanged = true;
    ownerPlan.triggers = [];
  } else if (Array.isArray(parsed.triggersPatch)) {
    const existing = Array.isArray(ownerPlan.triggers) ? ownerPlan.triggers : [];
    const normalized = parsed.triggersPatch
      .map((raw) => normalizeTriggerSpec(raw, existing))
      .filter(Boolean);
    if (parsed.replaceTriggers) {
      ownerPlan.triggers = normalized.slice(0, MAX_OWNER_TRIGGERS);
    } else {
      const merged = [...existing];
      for (const nt of normalized) {
        const idx = merged.findIndex((e) => e.id === nt.id || triggerCanonicalKey(e) === triggerCanonicalKey(nt));
        if (idx >= 0) merged[idx] = nt;
        else if (merged.length < MAX_OWNER_TRIGGERS) merged.push(nt);
      }
      ownerPlan.triggers = merged;
    }
    planChanged = true;
  }

  if (parsed.clearSchedule) {
    if (ownerPlan.schedule?.nextWakeAt) planChanged = true;
    ownerPlan.schedule = {
      ...(ownerPlan.schedule || {}),
      nextWakeAt: null,
      wakeReason: null,
      cronExpr: null,
      intervalLabel: null,
    };
  } else if (parsed.schedulePatch?.wakeAtMs) {
    let targetMs = parsed.schedulePatch.wakeAtMs;
    if (deadlineMs !== null && Number.isFinite(deadlineMs) && targetMs > deadlineMs) {
      if (deadlineMs - nowMs < Math.min(minWakeMs, 1000)) {
        limitReached = true;
        targetMs = null;
      } else {
        targetMs = deadlineMs;
        scheduleClampedNote = 'Requested wake exceeded max time; clamped to deadline.';
      }
    }
    if (targetMs !== null) {
      ownerPlan.schedule = {
        ...(ownerPlan.schedule || {}),
        nextWakeAt: new Date(targetMs).toISOString(),
        wakeReason: parsed.schedulePatch.reason || ownerPlan.schedule?.wakeReason || null,
        cronExpr: parsed.schedulePatch.cronExpr || null,
        intervalLabel: parsed.schedulePatch.intervalLabel || formatIntervalMs(Math.max(0, targetMs - nowMs)),
      };
      planChanged = true;
    }
  } else if (ownerPlan.schedule?.cronExpr && !ownerPlan.schedule.nextWakeAt) {
    const nextMs = nextCronTimeMs(ownerPlan.schedule.cronExpr, nowMs);
    if (nextMs && (deadlineMs === null || !Number.isFinite(deadlineMs) || nextMs <= deadlineMs)) {
      ownerPlan.schedule.nextWakeAt = new Date(nextMs).toISOString();
      ownerPlan.schedule.intervalLabel = `cron ${ownerPlan.schedule.cronExpr}`;
    }
  }

  if (parsed.planPatch && typeof parsed.planPatch === 'object') {
    const prev = ownerPlan.plan || {};
    ownerPlan.plan = {
      version: (prev.version || 0) + 1,
      title: parsed.planPatch.title || prev.title || clampText(ownerPlan.objective, 90),
      summary: parsed.planPatch.summary || prev.summary || '',
      phase: parsed.planPatch.phase || (hasActiveOwnerWakePath(ownerPlan, nowMs) ? 'Monitoring' : (prev.phase || 'Active')),
      steps: Array.isArray(parsed.planPatch.steps) ? parsed.planPatch.steps : (Array.isArray(prev.steps) ? prev.steps : []),
      wakeStrategy: parsed.planPatch.wakeStrategy || deriveAutoWakeStrategy(ownerPlan),
      updatedAt: now,
      updatedOnTurn: turnNumber,
    };
    planChanged = true;
  } else if (planChanged) {
    const prev = ownerPlan.plan || {};
    ownerPlan.plan = {
      ...prev,
      version: (prev.version || 0) + 1,
      phase: prev.phase === 'Planning' && hasActiveOwnerWakePath(ownerPlan, nowMs) ? 'Monitoring' : (prev.phase || 'Monitoring'),
      wakeStrategy: deriveAutoWakeStrategy(ownerPlan),
      updatedAt: now,
      updatedOnTurn: turnNumber,
    };
  }

  if (planChanged) {
    pushOwnerHistory(ownerPlan, 'plan_updated', `Plan v${ownerPlan.plan.version}: ${ownerPlan.plan.phase} · ${ownerPlan.plan.wakeStrategy}`, now);
  }

  return { planChanged, scheduleClampedNote, limitReached };
}

function compareNumber(lhs, op, rhs) {
  if (!Number.isFinite(lhs) || !Number.isFinite(rhs)) return false;
  if (op === '>=') return lhs >= rhs;
  if (op === '>') return lhs > rhs;
  if (op === '<=') return lhs <= rhs;
  if (op === '<') return lhs < rhs;
  if (op === '==') return Math.abs(lhs - rhs) < 1e-6;
  if (op === '!=') return Math.abs(lhs - rhs) >= 1e-6;
  return false;
}

function targetMatchesComputer(target, compId, compName) {
  const t = String(target || 'any').trim().toLowerCase();
  if (!t || t === 'any' || t === '*' || t === 'all') return true;
  const id = String(compId || '').trim().toLowerCase();
  const name = String(compName || '').trim().toLowerCase();
  if (t === id || (name && t === name)) return true;
  if (t === 'local' && id === 'local') return true;
  return Boolean((name && name.includes(t)) || (id && id.includes(t)));
}

function readLocalDiskPct(targetPath) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(targetPath || os.homedir());
    const total = Number(st.blocks) * Number(st.bsize);
    const avail = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(avail)) return null;
    return Math.max(0, Math.min(100, ((total - avail) / total) * 100));
  } catch {
    return null;
  }
}

function collectComputerMetricSamples(resourcesBody, telemetry, cwd) {
  const samples = new Map();
  const nameById = new Map([['local', 'local']]);
  for (const dev of resourcesBody?.devices || []) {
    if (dev?.id) nameById.set(dev.id, dev.name || dev.id);
    if (dev?.id && dev.resources && typeof dev.resources === 'object') {
      samples.set(dev.id, { id: dev.id, name: dev.name || dev.id, ...dev.resources });
    }
  }
  for (const [id, res] of Object.entries(resourcesBody?.resourcesById || {})) {
    if (!res || typeof res !== 'object') continue;
    const prev = samples.get(id) || { id, name: nameById.get(id) || id };
    samples.set(id, { ...prev, ...res, id, name: prev.name || nameById.get(id) || id });
  }
  const local = samples.get('local') || { id: 'local', name: nameById.get('local') || 'local' };
  const totalMem = Number(local.totalMemBytes ?? local.totalBytes) || (Number(telemetry?.hostRamTotalGiB) ? Number(telemetry.hostRamTotalGiB) * 1024 * 1024 * 1024 : os.totalmem());
  const availMem = Number.isFinite(Number(local.availMemBytes ?? local.availableBytes))
    ? Number(local.availMemBytes ?? local.availableBytes)
    : (Number.isFinite(Number(telemetry?.hostRamUsedGiB)) && Number.isFinite(Number(telemetry?.hostRamTotalGiB))
      ? Math.max(0, (Number(telemetry.hostRamTotalGiB) - Number(telemetry.hostRamUsedGiB)) * 1024 * 1024 * 1024)
      : os.freemem());
  const load1m = Number.isFinite(Number(local.load1m))
    ? Number(local.load1m)
    : (Number.isFinite(Number(telemetry?.hostLoad1m)) ? Number(telemetry.hostLoad1m) : (os.loadavg?.()[0] ?? null));
  const diskPct = Number.isFinite(Number(local.diskUsedPercent)) ? Number(local.diskUsedPercent) : readLocalDiskPct(cwd);
  samples.set('local', {
    ...local,
    totalMemBytes: totalMem,
    availMemBytes: availMem,
    load1m,
    diskUsedPercent: diskPct,
  });
  return [...samples.values()];
}

function isInsideDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false;
  const t = path.resolve(targetPath);
  const p = path.resolve(parentDir);
  const rel = path.relative(p, t);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function runBoundedShell(cmd, cwd, timeoutMs, execFileImpl = execFile) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const bin = isWin ? 'cmd.exe' : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', cmd] : ['-lc', cmd];
    execFileImpl(bin, args, {
      cwd: cwd || process.cwd(),
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({
        code,
        timedOut: Boolean(err?.killed && err?.signal),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err && typeof err.code !== 'number' ? err.message : null,
      });
    });
  });
}

export async function evaluateOwnerTrigger(trigger, {
  resourcesBody = null,
  telemetry = null,
  lead = null,
  workspaceRoot = null,
  isMicroVm = false,
  folderRestricted = false,
  fetchImpl = fetch,
  execFileImpl = execFile,
} = {}) {
  if (!trigger || !trigger.enabled) {
    return { checked: false, matched: false, value: null, detail: null, error: null };
  }
  const spec = trigger.spec || {};

  if (trigger.type === 'webhook' || trigger.type === 'hub_event') {
    return { checked: false, matched: false, value: trigger.lastValue || 'armed (push)', detail: null, error: null };
  }

  if (trigger.type === 'metric') {
    const samples = collectComputerMetricSamples(resourcesBody, telemetry, lead?.cwd || workspaceRoot);
    const matchingComps = samples.filter((s) => targetMatchesComputer(spec.target, s.id, s.name));
    if (!matchingComps.length) {
      return { checked: true, matched: false, value: `No computer matching "${spec.target}"`, detail: null, error: null };
    }
    const observed = [];
    for (const comp of matchingComps) {
      let val = null;
      let fmt = '';
      if (spec.metric === 'ram_pct') {
        const tot = Number(comp.totalMemBytes);
        const avail = Number(comp.availMemBytes);
        if (Number.isFinite(tot) && tot > 0 && Number.isFinite(avail)) {
          val = Math.max(0, Math.min(100, ((tot - avail) / tot) * 100));
          fmt = `${val.toFixed(1)}% RAM`;
        }
      } else if (spec.metric === 'ram_avail_mb') {
        const avail = Number(comp.availMemBytes);
        if (Number.isFinite(avail)) {
          val = avail / (1024 * 1024);
          fmt = `${Math.round(val)} MB free RAM`;
        }
      } else if (spec.metric === 'cpu_pct') {
        const cpu = Number(comp.cpuBusyPercent);
        if (Number.isFinite(cpu)) {
          val = cpu;
          fmt = `${val.toFixed(1)}% CPU`;
        }
      } else if (spec.metric === 'load1m') {
        const l1 = Number(comp.load1m);
        if (Number.isFinite(l1)) {
          val = l1;
          fmt = `load ${val.toFixed(2)}`;
        }
      } else if (spec.metric === 'disk_pct') {
        const dp = Number(comp.diskUsedPercent);
        if (Number.isFinite(dp)) {
          val = dp;
          fmt = `${val.toFixed(1)}% disk`;
        }
      }
      if (val === null) continue;
      observed.push(`${comp.name || comp.id}: ${fmt}`);
      if (compareNumber(val, spec.op, spec.threshold)) {
        return {
          checked: true,
          matched: true,
          value: `${comp.name || comp.id}: ${fmt}`,
          detail: `${comp.name || comp.id} (${comp.id}) observed ${fmt} matching ${spec.metric} ${spec.op} ${spec.threshold}`,
          error: null,
        };
      }
    }
    return {
      checked: true,
      matched: false,
      value: observed.length ? clampText(observed.slice(0, 2).join(' · '), 100) : 'metric unavailable',
      detail: null,
      error: null,
    };
  }

  if (trigger.type === 'computer_status') {
    const devices = Array.isArray(resourcesBody?.devices) ? resourcesBody.devices : [];
    const matchedTargets = devices.filter((d) => d && d.id && d.id !== 'local' && targetMatchesComputer(spec.target, d.id, d.name));
    if (!matchedTargets.length) {
      return { checked: true, matched: false, value: 'No matching peer computer', detail: null, error: null };
    }
    for (const dev of matchedTargets) {
      const isOffline = dev.status === 'offline' || dev.online === false;
      const curStatus = isOffline ? 'offline' : 'online';
      if (curStatus === spec.status) {
        return {
          checked: true,
          matched: true,
          value: `${dev.name || dev.id}: ${curStatus}`,
          detail: `Computer ${dev.name || dev.id} (${dev.id}) is ${curStatus}`,
          error: null,
        };
      }
    }
    return {
      checked: true,
      matched: false,
      value: `${matchedTargets.length} peer${matchedTargets.length === 1 ? '' : 's'} checked`,
      detail: null,
      error: null,
    };
  }

  if (trigger.type === 'file') {
    if (isMicroVm) {
      return {
        checked: true,
        matched: false,
        value: 'blocked in MicroVM containment',
        detail: null,
        error: 'MicroVM workspace containment blocks bare host file watches; use webhook or in-VM check.',
      };
    }
    const baseDir = lead?.cwd || workspaceRoot || process.cwd();
    const resolved = path.isAbsolute(spec.path) ? path.resolve(spec.path) : path.resolve(baseDir, spec.path);
    if (folderRestricted && workspaceRoot && !isInsideDir(resolved, workspaceRoot)) {
      return {
        checked: true,
        matched: false,
        value: 'blocked by workspace folder fence',
        detail: null,
        error: 'File watch path is outside the workspace folder fence.',
      };
    }
    let st = null;
    try { st = await fs.promises.stat(resolved); } catch { st = null; }
    if (spec.condition === 'exists') {
      return {
        checked: true,
        matched: Boolean(st),
        value: st ? `exists (${st.size} B)` : 'missing',
        detail: st ? `File exists: ${resolved} (${st.size} bytes)` : null,
        error: null,
      };
    }
    if (spec.condition === 'missing') {
      return {
        checked: true,
        matched: !st,
        value: st ? `exists (${st.size} B)` : 'missing',
        detail: !st ? `File missing: ${resolved}` : null,
        error: null,
      };
    }
    if (spec.condition === 'changed') {
      const sig = st ? `${st.size}:${Math.round(st.mtimeMs)}` : 'missing';
      const prevSig = trigger.lastFileSig || null;
      const changed = Boolean(prevSig && prevSig !== sig);
      return {
        checked: true,
        matched: changed,
        value: changed ? `changed (${sig})` : `unchanged (${sig})`,
        detail: changed ? `File changed: ${resolved} (${prevSig} -> ${sig})` : null,
        error: null,
        nextFileSig: sig,
      };
    }
    if (spec.condition === 'contains') {
      if (!st) return { checked: true, matched: false, value: 'missing', detail: null, error: null };
      try {
        const fh = await fs.promises.open(resolved, 'r');
        const buf = Buffer.alloc(Math.min(262_144, Math.max(0, st.size)));
        await fh.read(buf, 0, buf.length, 0);
        await fh.close();
        const content = buf.toString('utf8');
        const pat = String(spec.pattern || '');
        const hit = pat ? content.includes(pat) : false;
        return {
          checked: true,
          matched: hit,
          value: hit ? `matched "${clampText(pat, 30)}"` : 'no match',
          detail: hit ? `File ${resolved} contains "${pat}"` : null,
          error: null,
        };
      } catch (err) {
        return { checked: true, matched: false, value: 'read error', detail: null, error: clampText(err?.message || 'File read failed', 140) };
      }
    }
    return { checked: true, matched: false, value: null, detail: null, error: null };
  }

  if (trigger.type === 'http') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), spec.timeoutMs || 5000);
    try {
      const resp = await fetchImpl(spec.url, { method: 'GET', signal: controller.signal });
      const status = Number(resp.status);
      const bodyText = (spec.condition === 'contains' || spec.condition === 'not_contains')
        ? (await resp.text()).slice(0, 65_536)
        : '';
      let matched = false;
      if (spec.condition === 'status_not') matched = status !== (spec.expectStatus ?? 200);
      else if (spec.condition === 'status_is') matched = status === (spec.expectStatus ?? 200);
      else if (spec.condition === 'unreachable') matched = false;
      else if (spec.condition === 'contains') matched = Boolean(spec.pattern && bodyText.includes(spec.pattern));
      else if (spec.condition === 'not_contains') matched = Boolean(spec.pattern && !bodyText.includes(spec.pattern));
      return {
        checked: true,
        matched,
        value: `HTTP ${status}`,
        detail: matched ? `HTTP ${spec.url} returned status ${status} (condition ${spec.condition})` : null,
        error: null,
      };
    } catch (err) {
      const matched = spec.condition === 'unreachable' || spec.condition === 'status_not';
      return {
        checked: true,
        matched,
        value: 'HTTP unreachable',
        detail: matched ? `HTTP ${spec.url} unreachable: ${clampText(err?.message || 'network error', 120)}` : null,
        error: matched ? null : clampText(err?.message || 'HTTP check failed', 140),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (trigger.type === 'command') {
    if (isMicroVm) {
      return {
        checked: true,
        matched: false,
        value: 'blocked in MicroVM containment',
        detail: null,
        error: 'MicroVM workspace containment blocks bare host command watches; use webhook or metric triggers.',
      };
    }
    const res = await runBoundedShell(spec.cmd, lead?.cwd || workspaceRoot, spec.timeoutMs || 5000, execFileImpl);
    let matched = false;
    if (spec.condition === 'exit_zero') matched = res.code === 0;
    else if (spec.condition === 'exit_nonzero') matched = res.code !== 0;
    else if (spec.condition === 'stdout_contains') matched = Boolean(spec.pattern && res.stdout.includes(spec.pattern));
    else if (spec.condition === 'stdout_not_contains') matched = Boolean(spec.pattern && !res.stdout.includes(spec.pattern));
    const snippet = clampText(res.stdout || res.stderr || '', 120);
    return {
      checked: true,
      matched,
      value: `exit ${res.code}${snippet ? ` · ${clampText(snippet, 40)}` : ''}`,
      detail: matched ? `Command exited ${res.code}${snippet ? `: ${snippet}` : ''}` : null,
      error: res.timedOut ? 'Command timed out' : res.error,
    };
  }

  return { checked: false, matched: false, value: null, detail: null, error: null };
}

export function shouldTriggerFire(trigger, evalRes, nowMs = Date.now(), { minCooldownMs = 1000 } = {}) {
  if (!trigger || !trigger.enabled || !evalRes?.matched) return false;
  const cooldownMs = Math.max(minCooldownMs, (Number(trigger.cooldownSec) || DEFAULT_EVENT_COOLDOWN_SEC) * 1000);
  const lastFiredMs = trigger.lastFiredAt ? Date.parse(trigger.lastFiredAt) : NaN;
  const cooldownOk = !Number.isFinite(lastFiredMs) || (nowMs - lastFiredMs) >= cooldownMs;
  if (!cooldownOk) return false;
  if (trigger.lastConditionMet && !trigger.repeatWhileTrue) return false;
  return true;
}

export function buildOwnerTurnPrompt(ownerPlan, turnNumber, {
  wakeKind = 'start',
  eventPayload = null,
  nowMs = Date.now(),
} = {}) {
  const slash = ownerKindSlash(ownerPlan.kind);
  const title = ownerKindLabel(ownerPlan.kind);
  const capLabel = ownerPlan.maxTurns ? ` of ${ownerPlan.maxTurns}` : '';
  const nowIsoStr = new Date(nowMs).toISOString();

  const limitParts = [];
  if (ownerPlan.maxTurns) limitParts.push(`max turns: ${ownerPlan.maxTurns}`);
  if (ownerPlan.deadlineAt) {
    const remMs = Math.max(0, Date.parse(ownerPlan.deadlineAt) - nowMs);
    limitParts.push(`max time: ${ownerPlan.maxDurationLabel || formatIntervalMs(ownerPlan.maxDurationMs)} (${formatIntervalMs(remMs)} left, deadline ${ownerPlan.deadlineAt})`);
  }
  const limitLine = limitParts.length
    ? `Limits: ${limitParts.join(' · ')}.`
    : 'Limits: none (you own this until you mark it done or the operator stops it).';

  const currentPlanSummary = [
    `Current living plan (v${ownerPlan.plan?.version || 1} · phase: ${ownerPlan.plan?.phase || 'Planning'}): ${ownerPlan.plan?.title || ownerPlan.objective}`,
    ownerPlan.plan?.summary ? `Summary: ${ownerPlan.plan.summary}` : null,
    Array.isArray(ownerPlan.plan?.steps) && ownerPlan.plan.steps.length
      ? `Steps:\n${ownerPlan.plan.steps.map((s) => `  - [${s.status}] ${s.text}`).join('\n')}`
      : null,
    Array.isArray(ownerPlan.triggers) && ownerPlan.triggers.length
      ? `Armed event triggers:\n${ownerPlan.triggers.map((t) => `  - ${t.id} (${t.type}${t.enabled ? '' : ', disabled'}): ${t.label} [fires=${t.fireCount || 0}${t.lastValue ? `, last=${t.lastValue}` : ''}]`).join('\n')}`
      : 'Armed event triggers: none yet.',
    ownerPlan.schedule?.nextWakeAt
      ? `Next scheduled wake: ${ownerPlan.schedule.nextWakeAt}${ownerPlan.schedule.cronExpr ? ` (cron ${ownerPlan.schedule.cronExpr})` : ''}${ownerPlan.schedule.wakeReason ? ` · ${ownerPlan.schedule.wakeReason}` : ''}`
      : 'Next scheduled wake: none.',
  ].filter(Boolean).join('\n');

  const directiveSpec = [
    'How to update your living plan card, event triggers (/event-planner), and/or schedule (/scheduler) at the end of EVERY turn:',
    'Emit an HTML comment block (stripped from chat text and rendered directly into the user\'s live tracking card):',
    '<!-- OWNER_PLAN',
    '{',
    '  "title": "Short title for the tracking card",',
    '  "phase": "Monitoring | Working | Rescuing | Verifying | Waiting",',
    '  "summary": "Current plan state and strategy (1-2 sentences)",',
    '  "wakeStrategy": "Short summary of when/why you will wake next",',
    '  "steps": [',
    '    { "text": "Step description", "status": "done | in_progress | pending | blocked" }',
    '  ],',
    '  "triggers": [',
    '    { "id": "ram-high", "type": "metric", "metric": "ram_pct", "op": ">=", "threshold": 90, "target": "any", "cooldownSec": 120, "label": "RAM >= 90% (any computer)" }',
    '  ],',
    '  "schedule": { "when": "30m", "reason": "Routine verification check" }',
    '}',
    '-->',
    'Supported deterministic 0-LLM-token trigger types:',
    '  - metric: { type:"metric", metric:"ram_pct|ram_avail_mb|cpu_pct|load1m|disk_pct", op:">=|>|<=|<|==|!=", threshold:N, target:"any|local|<name>", cooldownSec:60, label:"..." }',
    '  - computer_status: { type:"computer_status", status:"offline|online", target:"any|<name>", label:"..." }',
    '  - file: { type:"file", path:"...", condition:"exists|missing|changed|contains", pattern:"...", label:"..." }',
    '  - http: { type:"http", url:"https://...", condition:"status_not|status_is|unreachable|contains|not_contains", expectStatus:200, label:"..." }',
    '  - command: { type:"command", cmd:"...", condition:"exit_zero|exit_nonzero|stdout_contains|stdout_not_contains", label:"..." }',
    '  - webhook: { type:"webhook", topic:"my-event-topic", label:"..." } (triggered via POST /api/events/emit or /event-owner fire)',
    '  - hub_event: { type:"hub_event", event:"worker_finished|worker_failed|lead_idle|lead_error|computer_offline|computer_online", label:"..." }',
    'Schedule options: relative ("15m", "2h"), ISO-8601 timestamp, wall-clock ("09:00"), or recurring { "cron": "0 */2 * * *", "reason": "..." }. Set "schedule": null to be event-only, or "triggers": [] to be schedule-only — you can freely switch or combine both on ANY turn!',
    'The plan is NOT set in stone: revise title, phase, summary, steps, triggers, and schedule every turn so the user\'s card always shows the true current state.',
    `When completely finished: ${OWNER_DONE_MARKER}. If genuinely blocked on the operator: <!-- OWNER_BLOCKED: brief reason -->. If cancelled: ${OWNER_CANCELLED_MARKER}.`,
  ].join('\n');

  if (wakeKind === 'demand') {
    return [
      `[TEHarness ${title} · Living Plan & Wake Condition Required · Current UTC: ${nowIsoStr}]`,
      `Your previous turn ended WITHOUT updating your plan or setting an active wake condition (event trigger or scheduled wake) and without marking the owned ${ownerPlan.kind === 'event-owner' ? 'event' : 'task'} complete.`,
      `Operator prompt (${slash}):`,
      ownerPlan.objective,
      limitLine,
      '',
      currentPlanSummary,
      '',
      'REQUIRED ACTION BEFORE YOU STOP:',
      '- Emit `<!-- OWNER_PLAN { ... } -->` with your current living plan AND at least one enabled event trigger and/or scheduled wake time,',
      `- OR emit ${OWNER_DONE_MARKER} if the task is verified complete,`,
      '- OR emit `<!-- OWNER_BLOCKED: brief reason -->` if genuinely blocked on the operator.',
      '',
      directiveSpec,
    ].join('\n');
  }

  if (wakeKind === 'event') {
    const ev = eventPayload || {};
    return [
      `[TEHarness ${title} · EVENT TRIGGERED · Turn ${turnNumber}${capLabel} · Current UTC: ${nowIsoStr}]`,
      `TRIGGER FIRED: ${ev.triggerLabel || ev.topic || 'Event trigger'}`,
      ev.detail ? `Observed event detail: ${ev.detail}` : null,
      ev.payload ? `Event payload: ${typeof ev.payload === 'string' ? ev.payload : JSON.stringify(ev.payload).slice(0, 1200)}` : null,
      '',
      `You OWN this ${ownerPlan.kind === 'event-owner' ? 'event protocol' : 'task'}:`,
      ownerPlan.objective,
      limitLine,
      '',
      currentPlanSummary,
      '',
      'Execute the required response/protocol right now, verify the result, then emit an updated `<!-- OWNER_PLAN { ... } -->` reflecting the new plan state (re-arming event triggers, adding a follow-up schedule wake if needed, or marking complete).',
      '',
      directiveSpec,
    ].filter(Boolean).join('\n');
  }

  if (wakeKind === 'schedule') {
    const reasonLine = ownerPlan.schedule?.wakeReason ? `Scheduled wake note: ${ownerPlan.schedule.wakeReason}` : null;
    return [
      `[TEHarness ${title} · Scheduled Wake · Turn ${turnNumber}${capLabel} · Current UTC: ${nowIsoStr}]`,
      'TEHarness woke this thread as scheduled. Continue owning the task:',
      ownerPlan.objective,
      limitLine,
      reasonLine,
      '',
      currentPlanSummary,
      '',
      'Check current status, perform the next concrete steps, and update your living plan card with `<!-- OWNER_PLAN { ... } -->` (adjusting steps, next scheduled wake, and/or armed event triggers as needed — the plan is mutable every turn).',
      '',
      directiveSpec,
    ].filter(Boolean).join('\n');
  }

  if (wakeKind === 'manual') {
    const reasonLine = eventPayload?.detail ? `Operator wake note: ${eventPayload.detail}` : null;
    return [
      `[TEHarness ${title} · Operator Wake · Turn ${turnNumber}${capLabel} · Current UTC: ${nowIsoStr}]`,
      'The operator manually woke this owned thread:',
      ownerPlan.objective,
      limitLine,
      reasonLine,
      '',
      currentPlanSummary,
      '',
      'Audit current state, execute any needed action, and emit an updated `<!-- OWNER_PLAN { ... } -->` with the current plan state and next wake condition(s).',
      '',
      directiveSpec,
    ].filter(Boolean).join('\n');
  }

  const roleGuidance = ownerPlan.kind === 'event-owner'
    ? 'You are now the dedicated EVENT OWNER for this event-triggered protocol. Translate the user\'s prompt into concrete, deterministic 0-LLM-token event trigger(s) (plus any immediate checks/prep needed now) and write a crisp living plan for the user\'s tracking card. TEHarness will watch those triggers continuously at 0 LLM tokens and wake this exact thread immediately whenever the event fires.'
    : ownerPlan.kind === 'event-planner'
      ? 'You are planning event-based wake triggers for this thread. Translate the user\'s prompt into concrete, deterministic 0-LLM-token event triggers and update the living tracking card so TEHarness wakes this thread whenever those task events occur.'
      : 'You now OWN this task end-to-end. Immediately translate the user\'s prompt into a clear living plan for the user\'s small tracking card — specifying steps, wake-up schedules (combining with /scheduler) and/or task event triggers (using /event-planner). You can use schedules, event triggers, or BOTH, and change the plan and wake strategy freely on every turn as the task evolves.';

  return [
    `[TEHarness ${title} · Initial Planning & Ownership · Turn ${turnNumber}${capLabel} · Current UTC: ${nowIsoStr}]`,
    roleGuidance,
    '',
    `Operator prompt (${slash}):`,
    ownerPlan.objective,
    limitLine,
    '',
    currentPlanSummary,
    '',
    'Do any immediate setup/verification needed right now (never sleep-poll in a loop), and end this turn with `<!-- OWNER_PLAN { ... } -->` so the user\'s live tracking card displays your current plan, wake-up times, and armed event triggers.',
    '',
    directiveSpec,
  ].join('\n');
}

export function formatOwnerStatusText(ownerPlan, nowMs = Date.now()) {
  if (!ownerPlan) {
    return 'No active event/task owner. Usage: `/event-owner <event prompt>`, `/task-owner <task prompt>`, or `/event-planner <event prompt>` (subcommands: `status|pause|resume|wake|fire|edit|stop`).';
  }
  const lbl = ownerKindLabel(ownerPlan.kind);
  const parts = [`v${ownerPlan.plan?.version || 1}`];
  if (ownerPlan.plan?.phase) parts.push(ownerPlan.plan.phase);
  parts.push(ownerPlan.maxTurns ? `${ownerPlan.turnsCompleted || 0}/${ownerPlan.maxTurns}t` : `${ownerPlan.turnsCompleted || 0}t`);
  const activeTriggers = (ownerPlan.triggers || []).filter((t) => t.enabled);
  if (activeTriggers.length) {
    parts.push(`${activeTriggers.length} trigger${activeTriggers.length === 1 ? '' : 's'}: ${activeTriggers.map((t) => t.label).join(', ')}`);
  }
  if (ownerPlan.schedule?.nextWakeAt) {
    const remMs = Math.max(0, Date.parse(ownerPlan.schedule.nextWakeAt) - nowMs);
    parts.push(`next wake in ${formatIntervalMs(remMs)} (${ownerPlan.schedule.nextWakeAt})`);
  }
  if (ownerPlan.maxDurationMs && ownerPlan.deadlineAt) {
    const remMs = Math.max(0, Date.parse(ownerPlan.deadlineAt) - nowMs);
    parts.push(`max ${ownerPlan.maxDurationLabel} (${formatIntervalMs(remMs)} left)`);
  }
  const stepsSummary = Array.isArray(ownerPlan.plan?.steps) && ownerPlan.plan.steps.length
    ? ` | Plan: ${ownerPlan.plan.steps.map((s) => `[${s.status === 'done' ? '✓' : s.status === 'in_progress' ? '◐' : s.status === 'blocked' ? '!' : '○'}] ${s.text}`).join(' ; ')}`
    : '';
  return `${lbl} **${ownerPlan.status}** (${parts.join(' · ')}): ${ownerPlan.plan?.title || ownerPlan.objective}${stepsSummary}`;
}
