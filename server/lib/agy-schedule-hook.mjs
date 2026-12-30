#!/usr/bin/env node
/**
 * agy-schedule-hook.mjs — Native Antigravity (agy) `schedule` PreToolUse bridge for TEHarness.
 *
 * Antigravity CLI keeps a `stream-json` (and ACP) turn open — and head-of-line blocks subsequent
 * step updates including the agent's final reply — until every in-turn background `schedule` timer
 * fires (for example 5–60+ minutes, or indefinitely for recurring crons).
 *
 * When `agy` runs under TEHarness, this hook intercepts `schedule` calls before `agy` starts a
 * turn-blocking internal timer, records the validated schedule into a private per-turn bridge file
 * owned by TEHarness, and returns a clean handoff notice so `agy` finishes replying immediately
 * while TEHarness delivers the scheduled prompt durably across turns and restarts.
 *
 * Outside TEHarness (when `TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE` / token are unset), the hook is a
 * pure pass-through: emitting `{"decision":"allow"}` only when `--dangerously-skip-permissions`
 * bypass mode is active (matching agy's PreToolUse bypass contract) and `{}` otherwise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatIntervalMs, nextCronTimeMs, parseCronExpr } from './goal-loop.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
export const AGY_SCHEDULE_HOOK_PATH = path.resolve(THIS_FILE);
export const AGY_SCHEDULE_HOOK_ENTRY_NAME = 'teharness-agy-schedule';
export const AGY_SCHEDULE_MIN_DELAY_MS = 1_000;
export const AGY_SCHEDULE_MAX_DELAY_MS = 7 * 24 * 60 * 60_000;
export const AGY_SCHEDULE_TASK_CONDITION_PASSTHROUGH_MAX_SEC = 60;
export const AGY_SCHEDULE_MAX_PROMPT_CHARS = 2_000;

const AGY_BYPASS_FLAG = '--dangerously-skip-permissions';
const AGY_CLI_ARG_RE = /^\.?(?:agy|antigravity)(?:[.-][A-Za-z0-9._-]*)?(?:\.exe|\.js)?$/i;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseMaybeJsonObject(value) {
  let cur = value;
  for (let i = 0; i < 2 && typeof cur === 'string'; i += 1) {
    const trimmed = cur.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('"')) break;
    try { cur = JSON.parse(trimmed); } catch { break; }
  }
  return isObject(cur) ? cur : {};
}

export function resolveStableReleasePath(filePath) {
  const match = /^(.*)[/\\]releases[/\\][^/\\]+[/\\](server[/\\].*)$/.exec(String(filePath || ''));
  if (!match) return filePath;
  const stable = path.join(match[1], 'current', match[2]);
  try {
    if (fs.statSync(stable).isFile()) return stable;
  } catch {}
  return filePath;
}

export function shellQuote(value) {
  if (process.platform === 'win32') {
    return `"${String(value).replace(/"/g, '\\"')}"`;
  }
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function buildAgyScheduleHooksObject({
  nodePath = process.execPath,
  hookPath = AGY_SCHEDULE_HOOK_PATH,
} = {}) {
  if (!hookPath || !fs.existsSync(hookPath)) return null;
  const resolved = resolveStableReleasePath(hookPath);
  return {
    PreToolUse: [{
      matcher: '^schedule$',
      hooks: [{
        type: 'command',
        command: `${shellQuote(nodePath)} ${shellQuote(resolved)}`,
        timeout: 10,
      }],
    }],
  };
}

function expandAncestorTokens(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return [];
  const base0 = path.basename(String(argv[0] || '').replace(/\\/g, '/'));
  if (/^cmd(?:\.exe)?$/i.test(base0)) {
    const cIdx = argv.findIndex((t, idx) => idx > 0 && /^\/c$/i.test(String(t || '').trim()));
    if (cIdx >= 0 && cIdx + 1 < argv.length) {
      const rest = argv.slice(cIdx + 1).join(' ');
      const unwrapped = rest.length > 1 && rest.startsWith('"') && rest.endsWith('"') ? rest.slice(1, -1) : rest;
      const inner = (unwrapped.match(/"[^"]*"|\S+/g) || [])
        .map((s) => (s.length > 1 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s))
        .filter(Boolean);
      return [...argv.slice(0, cIdx + 1), ...inner];
    }
  }
  return argv.map((t) => String(t ?? ''));
}

function isAgyArgv(argv) {
  const tokens = expandAncestorTokens(argv);
  if (tokens.length === 0) return false;
  const names = tokens.slice(0, 2);
  const ddIdx = tokens.slice(0, 12).indexOf('--');
  if (ddIdx >= 0 && ddIdx + 1 < tokens.length) names.push(tokens[ddIdx + 1]);
  return names.some((tok) => {
    const base = path.basename(String(tok || '').replace(/\\/g, '/'));
    return AGY_CLI_ARG_RE.test(base);
  });
}

function readAncestorArgvs(maxDepth = 8) {
  const chain = [];
  if (process.platform === 'linux') {
    let pid = process.ppid;
    const seen = new Set();
    for (let depth = 0; depth < maxDepth && pid > 1 && !seen.has(pid); depth += 1) {
      seen.add(pid);
      try {
        const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`);
        const argv = rawCmd.toString('utf8').split('\0').filter(Boolean);
        if (argv.length) chain.push(argv);
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeIdx = stat.lastIndexOf(')');
        if (closeIdx < 0) break;
        const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
        const nextPid = Number(fields[1]);
        if (!Number.isInteger(nextPid) || nextPid <= 1) break;
        pid = nextPid;
      } catch {
        break;
      }
    }
    return chain;
  }
  if (process.platform === 'darwin') {
    let pid = process.ppid;
    const seen = new Set();
    for (let depth = 0; depth < maxDepth && pid > 1 && !seen.has(pid); depth += 1) {
      seen.add(pid);
      try {
        const out = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500 }).trim();
        const match = /^(\d+)\s+([\s\S]+)$/.exec(out);
        if (!match) break;
        const argv = match[2].match(/"[^"]*"|'[^']*'|\S+/g) || [];
        if (argv.length) chain.push(argv.map((s) => s.replace(/^["']|["']$/g, '')));
        pid = Number(match[1]);
      } catch {
        break;
      }
    }
  }
  return chain;
}

function isNodeTestRunnerArgv(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 2) return false;
  const base0 = path.basename(String(tokens[0] || '').replace(/\\/g, '/'));
  if (!/^node(?:\.exe)?$/i.test(base0)) return false;
  return tokens.includes('--test');
}

export function hasAgyBypassAncestor(ancestors = null) {
  const explicit = Array.isArray(ancestors);
  const chain = explicit ? ancestors : readAncestorArgvs();
  for (const argv of chain) {
    const tokens = expandAncestorTokens(argv);
    if (!explicit && isNodeTestRunnerArgv(tokens)) return false;
    if (isAgyArgv(tokens)) {
      return tokens.includes(AGY_BYPASS_FLAG);
    }
  }
  return false;
}

export function normalizeAgyScheduleParams(rawArgs, nowMs = Date.now()) {
  const args = parseMaybeJsonObject(rawArgs);
  const prompt = String(args.Prompt ?? args.prompt ?? '').trim().slice(0, AGY_SCHEDULE_MAX_PROMPT_CHARS);
  if (!prompt) return { handoff: false, reason: 'missing_prompt' };

  const rawCond = String(args.TimerCondition ?? args.timerCondition ?? '').trim();
  const condLow = rawCond.toLowerCase();
  const timerCondition = !rawCond || condLow === 'never'
    ? 'never'
    : (condLow === 'any' ? 'any' : rawCond.slice(0, 160));

  const rawDur = args.DurationSeconds ?? args.durationSeconds;
  const rawCron = typeof (args.CronExpression ?? args.cronExpression) === 'string'
    ? String(args.CronExpression ?? args.cronExpression).trim()
    : '';
  const hasDur = rawDur !== undefined && rawDur !== null && rawDur !== '';
  const hasCron = Boolean(rawCron);

  if (hasDur && hasCron) return { handoff: false, reason: 'mutually_exclusive_timer_and_cron' };

  if (hasDur) {
    const durSec = Number(rawDur);
    if (!Number.isFinite(durSec) || durSec <= 0) {
      return { handoff: false, reason: 'invalid_duration_seconds' };
    }
    // Preserve short in-turn waits coupled to a specific live AGY background task or subagent ID.
    if (timerCondition !== 'never' && timerCondition !== 'any' && durSec <= AGY_SCHEDULE_TASK_CONDITION_PASSTHROUGH_MAX_SEC) {
      return { handoff: false, reason: 'short_task_condition' };
    }
    const delayMs = Math.max(AGY_SCHEDULE_MIN_DELAY_MS, Math.min(AGY_SCHEDULE_MAX_DELAY_MS, Math.round(durSec * 1000)));
    const nextFireAt = new Date(nowMs + delayMs).toISOString();
    return {
      handoff: true,
      schedule: {
        kind: 'timer',
        prompt,
        durationSeconds: Math.max(1, Math.round(delayMs / 1000)),
        delayMs,
        cronExpression: null,
        maxIterations: 1,
        timerCondition,
        isDaemon: false,
        exactTiming: false,
        label: formatIntervalMs(delayMs),
        nextFireAt,
      },
    };
  }

  if (hasCron) {
    const parsedCron = parseCronExpr(rawCron);
    if (!parsedCron) return { handoff: false, reason: 'invalid_cron' };
    const nextMs = nextCronTimeMs(parsedCron, nowMs);
    if (!Number.isFinite(nextMs)) return { handoff: false, reason: 'unresolvable_cron' };
    const rawMaxIter = args.MaxIterations ?? args.maxIterations;
    let maxIterations = null;
    if (rawMaxIter !== undefined && rawMaxIter !== null && rawMaxIter !== '') {
      const parsedMax = Number(rawMaxIter);
      if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 10_000) {
        return { handoff: false, reason: 'invalid_max_iterations' };
      }
      maxIterations = parsedMax;
    }
    const delayMs = Math.max(AGY_SCHEDULE_MIN_DELAY_MS, nextMs - nowMs);
    return {
      handoff: true,
      schedule: {
        kind: 'cron',
        prompt,
        durationSeconds: null,
        delayMs,
        cronExpression: parsedCron.expr,
        maxIterations,
        timerCondition: 'never',
        isDaemon: Boolean(args.IsDaemon ?? args.isDaemon),
        exactTiming: Boolean(args.ExactTiming ?? args.exactTiming),
        label: `cron ${parsedCron.expr}`,
        nextFireAt: new Date(nextMs).toISOString(),
      },
    };
  }

  return { handoff: false, reason: 'missing_schedule_spec' };
}

export function buildAgyScheduleHandoffReason(schedule) {
  const when = schedule?.nextFireAt ? ` (next fire ${schedule.nextFireAt})` : '';
  if (schedule?.kind === 'cron') {
    const iterNote = schedule.maxIterations ? `, up to ${schedule.maxIterations} runs` : '';
    return `Registered with TEHarness durable scheduler (${schedule.label}${iterNote})${when}. `
      + 'TEHarness will deliver your scheduled prompt automatically on schedule, even across restarts. '
      + 'Do not call schedule again for this schedule; finish replying to the user now so they receive your response immediately.';
  }
  return `Registered with TEHarness durable scheduler (fires in ${schedule?.label || 'scheduled interval'})${when}. `
    + 'TEHarness will deliver your scheduled prompt automatically when due, even across restarts. '
    + 'Do not call schedule again for this timer; finish replying to the user now so they receive your response immediately.';
}

export function appendAgyScheduleBridgeRecord(bridgeFile, record) {
  if (!bridgeFile || typeof bridgeFile !== 'string') return false;
  const dir = path.dirname(bridgeFile);
  if (dir && dir !== '.') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const existing = fs.lstatSync(bridgeFile, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) return false;
  }
  fs.appendFileSync(bridgeFile, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return true;
}

export function readAgyScheduleBridgeEntries(bridgeFile, expectedToken) {
  if (!bridgeFile || !expectedToken) return [];
  let st;
  try {
    st = fs.lstatSync(bridgeFile);
  } catch {
    return [];
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 1_048_576) return [];
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(bridgeFile, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!isObject(obj) || obj.token !== expectedToken || !isObject(obj.schedule)) continue;
      entries.push(obj);
    } catch {}
  }
  return entries;
}

/**
 * Fallback parser for local unhooked AGY runs where `schedule` stayed ACTIVE in `stream-json`
 * and head-of-line blocked the agent's already-completed final `PLANNER_RESPONSE` in `transcript.jsonl`.
 */
export function parseAgyTranscriptScheduleRescue(transcriptPath, scheduleStepIndex) {
  if (!transcriptPath || !Number.isInteger(scheduleStepIndex)) return null;
  let st;
  try {
    st = fs.lstatSync(transcriptPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 8_388_608) return null;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
  let raw = '';
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  const steps = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (isObject(obj) && Number.isInteger(obj.step_index)) steps.push(obj);
    } catch {}
  }
  if (!steps.length) return null;
  const after = steps.filter((s) => s.step_index > scheduleStepIndex);
  if (!after.length) return null;
  // Never rescue if any step after the schedule is still actively running or pending.
  for (const s of after) {
    const status = String(s.status || '').toUpperCase();
    if (status === 'RUNNING' || status === 'ACTIVE' || status === 'PENDING' || status === 'IN_PROGRESS') {
      return null;
    }
  }
  // Find the last step after scheduleStepIndex; it must be a completed PLANNER_RESPONSE with no tool calls.
  const latest = after[after.length - 1];
  const latestType = String(latest.type || '').toUpperCase();
  const latestStatus = String(latest.status || '').toUpperCase();
  const hasToolCalls = Array.isArray(latest.tool_calls) && latest.tool_calls.length > 0;
  if (latestType !== 'PLANNER_RESPONSE' || latestStatus !== 'DONE' || hasToolCalls) {
    return null;
  }
  const content = typeof latest.content === 'string' ? latest.content : '';
  if (!content.trim()) return null;
  return {
    stepIndex: latest.step_index,
    content,
    usage: {
      inputTokens: Number(latest.input_tokens) || 0,
      outputTokens: Number(latest.output_tokens) || 0,
      cachedTokens: Number(latest.cache_read_tokens) || 0,
    },
  };
}

export function evaluateAgySchedulePreToolEvent(event, env = process.env, { ancestors = null, nowMs = Date.now() } = {}) {
  const bypass = env?.TEHARNESS_AGY_BYPASS === '1' || hasAgyBypassAncestor(ancestors);
  const passThrough = () => (bypass ? { decision: 'allow' } : {});
  if (!isObject(event)) return passThrough();

  const call = parseMaybeJsonObject(event.toolCall);
  const toolName = String(call.name || event.tool_name || event.toolName || '').trim().toLowerCase();
  if (toolName !== 'schedule') return passThrough();

  const bridgeFile = String(env?.TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE || '').trim();
  const bridgeToken = String(env?.TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN || '').trim();
  if (!bridgeFile || !bridgeToken) return passThrough();

  const norm = normalizeAgyScheduleParams(call.args ?? event.tool_input ?? event.arguments, nowMs);
  if (!norm.handoff) return passThrough();

  const record = {
    token: bridgeToken,
    stepIdx: Number.isInteger(event.stepIdx) ? event.stepIdx : null,
    callId: typeof call.id === 'string' && call.id ? call.id : null,
    conversationId: typeof event.conversationId === 'string' && event.conversationId ? event.conversationId : null,
    schedule: norm.schedule,
    recordedAt: new Date(nowMs).toISOString(),
  };

  let recorded = false;
  try {
    recorded = appendAgyScheduleBridgeRecord(bridgeFile, record);
  } catch {
    recorded = false;
  }
  if (!recorded) return passThrough();

  return {
    decision: 'deny',
    reason: buildAgyScheduleHandoffReason(norm.schedule),
  };
}

async function runCliHook() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  let event = {};
  try {
    event = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    event = {};
  }
  const answer = evaluateAgySchedulePreToolEvent(event, process.env);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}

function isMainScript() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(AGY_SCHEDULE_HOOK_PATH);
  } catch {
    return path.resolve(process.argv[1]) === AGY_SCHEDULE_HOOK_PATH;
  }
}

if (isMainScript()) {
  runCliHook().catch(() => {
    const bypass = process.env.TEHARNESS_AGY_BYPASS === '1' || hasAgyBypassAncestor();
    process.stdout.write(`${JSON.stringify(bypass ? { decision: 'allow' } : {})}\n`);
  });
}
