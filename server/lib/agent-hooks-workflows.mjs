/**
 * agent-hooks-workflows.mjs — Workspace-scoped lifecycle hooks (/hooks) and
 * reusable prompt-sequence / hook-set workflows (/workflows) for TEHarness.
 *
 * Persisted cleanly inside `<stateDir>/hooks-workflows.json` (0600) with zero
 * personal paths or vendor lock-in. Matches TESolo's `/hooks` and `/workflows`
 * command surface so operators can use the exact same commands across both.
 */
import fs from 'node:fs';
import path from 'node:path';
import { replacePrivateFile } from './local-json.mjs';

const WORKFLOW_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_WORKFLOW_BODY_CHARS = 65_536;
const MAX_EXEC_BODY_CHARS = 16_384;
const DEFAULT_HOOK_TIMEOUT_MS = 60_000;
const MAX_HOOK_NAME_CHARS = 60;

/** A hook saved with this scope applies in every workspace. */
export const ALL_WORKSPACES = '*';
export const HOOK_PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity', 'grok', 'custom']);

const EVENT_ALIASES = Object.freeze({
  prompt: 'prompt',
  pre_llm_call: 'prompt',
  user_prompt_submit: 'prompt',
  turn: 'turn',
  post_llm_call: 'turn',
  turn_end: 'turn',
  before: 'before',
  pre_tool_call: 'before',
  pretooluse: 'before',
  after: 'after',
  post_tool_call: 'after',
  posttooluse: 'after',
  session_start: 'session_start',
  start: 'session_start',
  session_end: 'session_end',
  end: 'session_end',
  error: 'error',
  on_error: 'error',
  compact: 'compact',
  pre_compact: 'compact',
  post_compact: 'compact',
});

export const EVENT_ACTIONS = Object.freeze({
  prompt: ['context', 'block', 'exec'],
  turn: ['note', 'exec'],
  before: ['block', 'exec'],
  after: ['note', 'exec'],
  session_start: ['note', 'context', 'exec'],
  session_end: ['note', 'exec'],
  error: ['note', 'exec'],
  compact: ['note', 'context', 'exec'],
});

const TURN_STATUSES = new Set(['*', 'success', 'error', 'stopped']);

export const HOOKS_HELP = [
  'Workspace lifecycle hooks (changes apply on the next turn):',
  '  /hooks list                              List active & disabled hooks (plus built-in Fleet hooks)',
  '  /hooks add prompt [--match GLOB] TEXT    Add context to matching prompts',
  '  /hooks add prompt [--match GLOB] block REASON   Block matching prompts',
  '  /hooks add turn [success|error|stopped] TEXT    Show a local notice after a turn',
  '  /hooks add before TOOL_GLOB block REASON        Prevent a matching tool call',
  '  /hooks add after TOOL_GLOB note TEXT            Add a note after a matching tool call',
  '  /hooks add session_start|session_end|error|compact [note|context|exec] VALUE',
  '  /hooks show <id> · enable <id> · disable <id> · remove <id>',
  '  /hooks test <id|event> [sample]          Preview matching hooks',
  '  /hooks doctor                            Validate all saved hook definitions',
].join('\n');

export const WORKFLOWS_HELP = [
  'Reusable prompt sequences & hook-set workflows:',
  '  /workflows list                                 List saved workflows',
  '  /workflows add <name> step 1 => step 2          Create a prompt sequence (supports {{input}})',
  '  /workflows run <name> [input]                   Run a prompt-sequence workflow on this lead',
  '  /workflows create <name> [description]          Create a hook-set workflow',
  '  /workflows add-hook <name> <event> ...          Add an inline hook rule to a hook-set workflow',
  '  /workflows attach <name> <hookId...>            Link existing /hooks IDs into a workflow',
  '  /workflows detach <name> <hookId>               Unlink a hook ID from a workflow',
  '  /workflows enable <name> · disable <name>       Toggle a hook-set workflow',
  '  /workflows show <name> · remove <name>          Inspect or delete a workflow',
].join('\n');

function splitFirst(text) {
  const s = String(text || '').trim();
  if (!s) return ['', ''];
  const m = s.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  return m ? [m[1], (m[2] || '').trim()] : [s, ''];
}

function normalizeScope(workspace) {
  const raw = String(workspace || '').trim();
  if (!raw) return 'default';
  try {
    return path.resolve(raw);
  } catch {
    return raw;
  }
}

function normalizeEvent(word) {
  const key = String(word || '').trim().toLowerCase().replace(/-/g, '_');
  return EVENT_ALIASES[key] || null;
}

function parsePositiveId(token) {
  const cleaned = String(token || '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function globToRegExp(pattern) {
  const raw = String(pattern || '*');
  let out = '^';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '*') out += '[\\s\\S]*';
    else if (ch === '?') out += '[\\s\\S]';
    else if (/[.+^${}()|[\]\\]/.test(ch)) out += `\\${ch}`;
    else out += ch;
  }
  out += '$';
  return new RegExp(out);
}

export function matchHookGlob(pattern, value) {
  const pat = String(pattern || '*').trim() || '*';
  if (pat === '*') return true;
  try {
    return globToRegExp(pat).test(String(value ?? ''));
  } catch {
    return false;
  }
}

function validateHookFields({ event, matcher, action, body, timeoutMs }) {
  if (!event || !EVENT_ACTIONS[event]) {
    throw new Error('Choose event: prompt, turn, before, after, session_start, session_end, error, or compact. See /hooks help.');
  }
  if (!EVENT_ACTIONS[event].includes(action)) {
    throw new Error(`Invalid action "${action}" for ${event}. Allowed: ${EVENT_ACTIONS[event].join(', ')}.`);
  }
  const cleanMatcher = String(matcher || '*').trim();
  if (!cleanMatcher || cleanMatcher.length > 256) {
    throw new Error('Choose a short printable match pattern (1-256 characters).');
  }
  if (event === 'turn' && !TURN_STATUSES.has(cleanMatcher)) {
    throw new Error('Choose success, error, stopped, or * for a turn hook.');
  }
  const cleanBody = String(body || '').trim();
  if (!cleanBody) {
    throw new Error('Provide text, a reason, or a command for this hook. See /hooks help.');
  }
  if (action === 'exec' && cleanBody.length > MAX_EXEC_BODY_CHARS) {
    throw new Error(`Hook exec commands may be up to ${MAX_EXEC_BODY_CHARS} characters.`);
  }
  const t = Number(timeoutMs);
  if (!Number.isInteger(t) || t < 0 || t > 2_147_483_647) {
    throw new Error('Use --timeout-ms with a whole number from 0 through 2147483647.');
  }
  return { event, matcher: cleanMatcher, action, body: cleanBody, timeoutMs: t };
}

/** Which agents a hook is for: a list of programs, or null for all of them. */
function normalizeProviders(value) {
  if (!Array.isArray(value)) return null;
  const list = [...new Set(value.map((item) => String(item || '').trim().toLowerCase()))].filter((item) => HOOK_PROVIDERS.includes(item));
  return list.length && list.length < HOOK_PROVIDERS.length ? list : null;
}

/** `context` names the agent: its program, and whether its workspace is locked (fenced, encrypted or in a VM). */
function appliesTo(hook, { provider = null, locked = false } = {}) {
  if (locked && hook.scope === ALL_WORKSPACES && ['exec', 'context'].includes(hook.action)) return false;
  return !provider || !Array.isArray(hook.providers) || hook.providers.includes(provider);
}

export function parseHookSpec(rawSpec) {
  const [eventWord, afterEvent] = splitFirst(rawSpec);
  const event = normalizeEvent(eventWord);
  if (!event) {
    throw new Error('Choose event: prompt, turn, before, after, session_start, session_end, error, or compact. See /hooks help.');
  }
  let matcher = '*';
  let action = EVENT_ACTIONS[event][0];
  let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
  let body = afterEvent;

  if (event === 'before' || event === 'after') {
    const [first, rest] = splitFirst(body);
    const [mTok, afterMatch] = splitFirst(first === '--for-tool' || first === '--match' ? rest : body);
    matcher = mTok;
    const [actTok, afterAct] = splitFirst(afterMatch);
    action = actTok.toLowerCase();
    body = afterAct;
    if (action === 'exec') {
      const [maybeFlag, afterFlag] = splitFirst(body);
      if (maybeFlag === '--timeout-ms') {
        const [numTok, remaining] = splitFirst(afterFlag);
        timeoutMs = /^\d+$/.test(numTok) ? Number(numTok) : -1;
        body = remaining;
      }
    }
  } else {
    for (let i = 0; i < 4; i += 1) {
      const [first, rest] = splitFirst(body);
      if (first === '--match') {
        const [mTok, afterM] = splitFirst(rest);
        matcher = mTok;
        body = afterM;
        continue;
      }
      if (event === 'turn' && TURN_STATUSES.has(first.toLowerCase())) {
        matcher = first.toLowerCase();
        body = rest;
        continue;
      }
      if (EVENT_ACTIONS[event].includes(first.toLowerCase())) {
        action = first.toLowerCase();
        body = rest;
        if (action === 'exec') {
          const [maybeFlag, afterFlag] = splitFirst(body);
          if (maybeFlag === '--timeout-ms') {
            const [numTok, remaining] = splitFirst(afterFlag);
            timeoutMs = /^\d+$/.test(numTok) ? Number(numTok) : -1;
            body = remaining;
          }
        }
        break;
      }
      break;
    }
  }

  return validateHookFields({ event, matcher, action, body, timeoutMs });
}

function emptyDb() {
  return {
    schemaVersion: 1,
    nextHookId: 1,
    nextItemId: 1,
    hooks: [],
    promptWorkflows: [],
    hookWorkflows: [],
  };
}

export function createHooksWorkflowsStore({ stateDir, accessPath = (p) => p } = {}) {
  const filePath = stateDir ? path.join(stateDir, 'hooks-workflows.json') : null;

  function load() {
    if (!filePath) return emptyDb();
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return emptyDb();
      return {
        schemaVersion: 1,
        nextHookId: Number.isInteger(parsed.nextHookId) && parsed.nextHookId >= 1 ? parsed.nextHookId : 1,
        nextItemId: Number.isInteger(parsed.nextItemId) && parsed.nextItemId >= 1 ? parsed.nextItemId : 1,
        hooks: Array.isArray(parsed.hooks) ? parsed.hooks : [],
        promptWorkflows: Array.isArray(parsed.promptWorkflows) ? parsed.promptWorkflows : [],
        hookWorkflows: Array.isArray(parsed.hookWorkflows) ? parsed.hookWorkflows : [],
      };
    } catch {
      return emptyDb();
    }
  }

  function save(db) {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    replacePrivateFile(filePath, `${JSON.stringify(db, null, 2)}\n`, accessPath);
  }

  const inScope = (hook, scope) => hook.scope === scope || hook.scope === ALL_WORKSPACES;

  function listHooks(workspace) {
    const scope = normalizeScope(workspace);
    const db = load();
    return db.hooks.filter((h) => inScope(h, scope));
  }

  function activeHooksForScope(workspace) {
    const scope = normalizeScope(workspace);
    const db = load();
    const byId = new Map(db.hooks.filter((h) => inScope(h, scope)).map((h) => [h.id, h]));
    const active = [];
    const seenIds = new Set();
    for (const h of byId.values()) {
      if (h.enabled !== false) {
        active.push(h);
        seenIds.add(h.id);
      }
    }
    for (const wf of db.hookWorkflows) {
      if (wf.scope !== scope || wf.enabled === false) continue;
      for (const item of Array.isArray(wf.items) ? wf.items : []) {
        if (Number.isInteger(item.hookId)) {
          const ref = byId.get(item.hookId);
          if (ref && !seenIds.has(ref.id)) {
            active.push({ ...ref, enabled: true, workflow: wf.name });
            seenIds.add(ref.id);
          }
        } else if (item.event && item.action && item.body) {
          active.push({
            id: -(100000 + (item.id || 0)),
            scope,
            event: item.event,
            matcher: item.matcher || '*',
            action: item.action,
            body: item.body,
            timeoutMs: item.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
            enabled: true,
            workflow: wf.name,
          });
        }
      }
    }
    return active;
  }

  function listWorkflows(workspace) {
    const scope = normalizeScope(workspace);
    const db = load();
    return {
      promptWorkflows: db.promptWorkflows.filter((w) => w.scope === scope),
      hookWorkflows: db.hookWorkflows.filter((w) => w.scope === scope),
    };
  }

  function formatHookLine(h) {
    const state = h.enabled === false ? 'disabled' : 'enabled';
    return `#${h.id} [${state}] ${h.name ? `${h.name} · ` : ''}${h.event} (${h.matcher}) · ${h.action} · ${h.body}`;
  }

  function renderNote(template, vars = {}) {
    return String(template || '')
      .replace(/\{event\}/g, String(vars.event || ''))
      .replace(/\{status\}/g, String(vars.status || ''))
      .replace(/\{tool\}/g, String(vars.tool || ''));
  }

  function evaluatePromptHooks(workspace, promptText, context = {}) {
    const active = activeHooksForScope(workspace).filter((h) => h.event === 'prompt' && appliesTo(h, context));
    const contextNotes = [];
    const hookIds = [];
    for (const h of active) {
      if (!matchHookGlob(h.matcher, promptText)) continue;
      hookIds.push(h.id);
      if (h.action === 'block') {
        return { blocked: true, reason: h.body, hookId: h.id, contextNotes, hookIds };
      }
      if (h.action === 'context') {
        contextNotes.push(h.body);
      }
    }
    return { blocked: false, reason: '', hookId: null, contextNotes, hookIds };
  }

  function evaluateLifecycleHooks(workspace, event, subject = '*', vars = {}, context = {}) {
    const normEvent = normalizeEvent(event);
    if (!normEvent) return { notes: [], contextNotes: [], hookIds: [] };
    const active = activeHooksForScope(workspace).filter((h) => h.event === normEvent && appliesTo(h, context));
    const notes = [];
    const contextNotes = [];
    const hookIds = [];
    for (const h of active) {
      if (!matchHookGlob(h.matcher, subject)) continue;
      hookIds.push(h.id);
      const rendered = renderNote(h.body, { event: normEvent, status: subject, ...vars });
      if (h.action === 'note') notes.push(rendered);
      else if (h.action === 'context') contextNotes.push(rendered);
    }
    return { notes, contextNotes, hookIds };
  }

  /** Active hooks of one event for one agent. `subject` leaves out the ones that do not match it. */
  function hooksFor(workspace, event, { subject = null, action = null, ...context } = {}) {
    const normEvent = normalizeEvent(event);
    return activeHooksForScope(workspace).filter((h) => h.event === normEvent && appliesTo(h, context)
      && (!action || h.action === action) && (subject === null || matchHookGlob(h.matcher, subject)));
  }

  /** Saves one hook from the RuntimeBuilder form: a new one, or the one with this id. */
  function saveHook(input = {}, workspace = '') {
    const spec = validateHookFields({
      event: normalizeEvent(input.event), matcher: input.matcher, action: String(input.action || ''),
      body: input.body, timeoutMs: input.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
    });
    const name = String(input.name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_HOOK_NAME_CHARS);
    const scope = input.everywhere ? ALL_WORKSPACES : normalizeScope(workspace);
    const providers = normalizeProviders(input.providers);
    const db = load();
    const id = input.id === undefined || input.id === null ? null : parsePositiveId(input.id);
    const now = new Date().toISOString();
    let hook = null;
    if (id !== null || input.id) {
      hook = db.hooks.find((h) => h.id === id);
      if (!hook) throw new Error(`Hook #${input.id} was not found.`);
      Object.assign(hook, spec, { scope, updatedAt: now });
    } else {
      hook = { id: db.nextHookId++, scope, ...spec, enabled: true, createdAt: now };
      db.hooks.push(hook);
    }
    if (name) hook.name = name; else delete hook.name;
    if (providers) hook.providers = providers; else delete hook.providers;
    if (typeof input.enabled === 'boolean') hook.enabled = input.enabled;
    save(db);
    return hook;
  }

  function handleHooksCommand({ workspace, command = '', builtinSummary = '' } = {}) {
    const scope = normalizeScope(workspace);
    const stripped = String(command || '').trim().replace(/^\/hooks(?:\s+|$)/i, '').trim();
    const [subRaw, rest] = splitFirst(stripped);
    const sub = (subRaw || 'list').toLowerCase();

    if (sub === 'help' || sub === '--help' || sub === '-h') {
      return { ok: true, action: 'help', message: HOOKS_HELP, hooks: listHooks(scope) };
    }

    if (sub === 'list' || sub === 'status' || sub === 'ls') {
      const hooks = listHooks(scope);
      const lines = [`Hooks · ${scope}`];
      if (builtinSummary) lines.push(`Built-in: ${builtinSummary}`);
      if (!hooks.length) {
        lines.push('No workspace lifecycle hooks configured. Use `/hooks add prompt <text>` or `/hooks help`.');
      } else {
        for (const h of hooks) lines.push(formatHookLine(h));
      }
      return { ok: true, action: 'list', message: lines.join('\n'), hooks };
    }

    if (sub === 'add') {
      const spec = parseHookSpec(rest);
      const db = load();
      const entry = {
        id: db.nextHookId++,
        scope,
        ...spec,
        enabled: true,
        createdAt: new Date().toISOString(),
      };
      db.hooks.push(entry);
      save(db);
      return {
        ok: true,
        action: 'add',
        hook: entry,
        hooks: db.hooks.filter((h) => inScope(h, scope)),
        message: `Added hook ${formatHookLine(entry)}`,
      };
    }

    if (sub === 'show') {
      const id = parsePositiveId(rest);
      if (!id) throw new Error('Choose a hook ID from /hooks list.');
      const hook = listHooks(scope).find((h) => h.id === id);
      if (!hook) throw new Error(`Hook #${id} not found in this workspace.`);
      return {
        ok: true,
        action: 'show',
        hook,
        message: [
          `Hook #${hook.id} (${hook.enabled === false ? 'disabled' : 'enabled'})`,
          `Event: ${hook.event} · Match: ${hook.matcher} · Action: ${hook.action} · Timeout: ${hook.timeoutMs}ms`,
          `Body: ${hook.body}`,
        ].join('\n'),
      };
    }

    if (sub === 'enable' || sub === 'disable') {
      const id = parsePositiveId(rest);
      if (!id) throw new Error('Choose a hook ID from /hooks list.');
      const db = load();
      const hook = db.hooks.find((h) => inScope(h, scope) && h.id === id);
      if (!hook) throw new Error(`Hook #${id} not found in this workspace.`);
      hook.enabled = sub === 'enable';
      hook.updatedAt = new Date().toISOString();
      save(db);
      return {
        ok: true,
        action: sub,
        hook,
        hooks: db.hooks.filter((h) => inScope(h, scope)),
        message: `Hook #${id} ${sub}d.`,
      };
    }

    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const id = parsePositiveId(rest);
      if (!id) throw new Error('Choose a hook ID from /hooks list.');
      const db = load();
      const idx = db.hooks.findIndex((h) => inScope(h, scope) && h.id === id);
      if (idx === -1) throw new Error(`Hook #${id} not found in this workspace.`);
      const [removed] = db.hooks.splice(idx, 1);
      save(db);
      return {
        ok: true,
        action: 'remove',
        removed,
        hooks: db.hooks.filter((h) => inScope(h, scope)),
        message: `Removed hook #${id}.`,
      };
    }

    if (sub === 'test') {
      const [target, sample] = splitFirst(rest);
      const id = parsePositiveId(target);
      const hooks = activeHooksForScope(scope);
      if (id) {
        const hook = listHooks(scope).find((h) => h.id === id);
        if (!hook) throw new Error(`Hook #${id} not found in this workspace.`);
        const matched = matchHookGlob(hook.matcher, sample || '*');
        return {
          ok: true,
          action: 'test',
          matched,
          message: `Hook #${id} (${hook.event} ${hook.matcher}) ${matched ? 'MATCHES' : 'does not match'} "${sample || '*'}" → ${hook.action}: ${hook.body}`,
        };
      }
      const ev = normalizeEvent(target);
      if (!ev) throw new Error('Use `/hooks test <id> [sample]` or `/hooks test <event> [sample]`.');
      const matched = hooks.filter((h) => h.event === ev && matchHookGlob(h.matcher, sample || '*'));
      return {
        ok: true,
        action: 'test',
        matched: matched.length > 0,
        hooks: matched,
        message: matched.length
          ? `Matched ${matched.length} ${ev} hook(s):\n${matched.map(formatHookLine).join('\n')}`
          : `No enabled ${ev} hooks match "${sample || '*'}".`,
      };
    }

    if (sub === 'doctor') {
      const hooks = listHooks(scope);
      const issues = [];
      for (const h of hooks) {
        try {
          validateHookFields(h);
        } catch (err) {
          issues.push(`#${h.id}: ${err.message}`);
        }
      }
      return {
        ok: true,
        action: 'doctor',
        issues,
        message: issues.length
          ? `Found ${issues.length} hook issue(s):\n${issues.join('\n')}`
          : `Hooks doctor: OK (${hooks.length} hook${hooks.length === 1 ? '' : 's'} checked in ${scope}).`,
      };
    }

    throw new Error('Unknown /hooks subcommand. Use list, add, show, enable, disable, remove, test, doctor, or help.');
  }

  function parseWorkflowSteps(body) {
    const text = String(body || '').trim();
    if (!text || text.length > MAX_WORKFLOW_BODY_CHARS) {
      throw new Error(`Enter 1 to ${MAX_WORKFLOW_BODY_CHARS} characters of workflow steps separated by =>.`);
    }
    const steps = text.split('=>').map((s) => s.trim()).filter(Boolean);
    if (!steps.length || steps.some((s) => s.startsWith('/'))) {
      throw new Error('Each workflow step must be a non-empty prompt separated by => (no slash commands).');
    }
    return steps;
  }

  function handleWorkflowsCommand({ workspace, command = '' } = {}) {
    const scope = normalizeScope(workspace);
    const stripped = String(command || '').trim().replace(/^\/workflows(?:\s+|$)/i, '').trim();
    const [subRaw, rest] = splitFirst(stripped);
    const sub = (subRaw || 'list').toLowerCase();

    if (sub === 'help' || sub === '--help' || sub === '-h') {
      return { ok: true, action: 'help', message: WORKFLOWS_HELP, ...listWorkflows(scope) };
    }

    if (sub === 'list' || sub === 'status' || sub === 'ls') {
      const { promptWorkflows, hookWorkflows } = listWorkflows(scope);
      const lines = [`Workflows · ${scope}`];
      if (!promptWorkflows.length && !hookWorkflows.length) {
        lines.push('No workflows saved yet. Use `/workflows add <name> step 1 => step 2` or `/workflows create <name>` (see `/workflows help`).');
      } else {
        for (const wf of hookWorkflows) {
          const state = wf.enabled === false ? 'disabled' : 'enabled';
          const count = Array.isArray(wf.items) ? wf.items.length : 0;
          lines.push(`[hook-set · ${state}] ${wf.name} (${count} hook${count === 1 ? '' : 's'})${wf.description ? ` — ${wf.description}` : ''}`);
        }
        for (const wf of promptWorkflows) {
          lines.push(`[sequence · ${wf.steps.length} step${wf.steps.length === 1 ? '' : 's'}] ${wf.name} — ${wf.body.slice(0, 96)}`);
        }
      }
      return { ok: true, action: 'list', message: lines.join('\n'), promptWorkflows, hookWorkflows };
    }

    if (sub === 'add') {
      const [name, body] = splitFirst(rest);
      if (!WORKFLOW_NAME_RE.test(name)) {
        throw new Error('Choose a workflow name using letters, digits, ., _, or - (1-64 chars).');
      }
      const steps = parseWorkflowSteps(body);
      const db = load();
      const lower = name.toLowerCase();
      const idx = db.promptWorkflows.findIndex((w) => w.scope === scope && w.name.toLowerCase() === lower);
      const entry = {
        scope,
        name,
        body: body.trim(),
        steps,
        updatedAt: new Date().toISOString(),
      };
      if (idx >= 0) db.promptWorkflows[idx] = entry;
      else db.promptWorkflows.push(entry);
      save(db);
      return {
        ok: true,
        action: 'add',
        workflow: entry,
        message: `Saved prompt workflow "${name}" (${steps.length} step${steps.length === 1 ? '' : 's'}). Run with \`/workflows run ${name}\`.`,
      };
    }

    if (sub === 'create') {
      const [name, desc] = splitFirst(rest);
      if (!WORKFLOW_NAME_RE.test(name)) {
        throw new Error('Choose a workflow name using letters, digits, ., _, or - (1-64 chars).');
      }
      const db = load();
      const lower = name.toLowerCase();
      if (db.hookWorkflows.some((w) => w.scope === scope && w.name.toLowerCase() === lower)) {
        throw new Error(`Hook-set workflow "${name}" already exists.`);
      }
      const entry = {
        scope,
        name,
        description: desc || '',
        enabled: true,
        items: [],
        createdAt: new Date().toISOString(),
      };
      db.hookWorkflows.push(entry);
      save(db);
      return {
        ok: true,
        action: 'create',
        workflow: entry,
        message: `Created hook-set workflow "${name}" (enabled). Add hooks with \`/workflows add-hook ${name} <event> ...\` or \`/workflows attach ${name} <hookId>\`.`,
      };
    }

    if (sub === 'add-hook') {
      const [name, hookSpec] = splitFirst(rest);
      const spec = parseHookSpec(hookSpec);
      const db = load();
      const wf = db.hookWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === String(name || '').toLowerCase());
      if (!wf) throw new Error(`Hook-set workflow "${name}" not found. Create it with \`/workflows create ${name}\`.`);
      const item = { id: db.nextItemId++, ...spec };
      wf.items = Array.isArray(wf.items) ? wf.items : [];
      wf.items.push(item);
      wf.updatedAt = new Date().toISOString();
      save(db);
      return {
        ok: true,
        action: 'add-hook',
        workflow: wf,
        item,
        message: `Added item #${item.id} (${spec.event} ${spec.matcher} · ${spec.action}) to workflow "${wf.name}".`,
      };
    }

    if (sub === 'attach' || sub === 'detach') {
      const [name, idsText] = splitFirst(rest);
      const db = load();
      const wf = db.hookWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === String(name || '').toLowerCase());
      if (!wf) throw new Error(`Hook-set workflow "${name}" not found.`);
      const ids = idsText.split(/\s+/).filter(Boolean).map(parsePositiveId);
      if (!ids.length || ids.some((x) => !x)) {
        throw new Error('Provide one or more valid hook IDs from /hooks list.');
      }
      wf.items = Array.isArray(wf.items) ? wf.items : [];
      if (sub === 'attach') {
        for (const hookId of ids) {
          if (!db.hooks.some((h) => inScope(h, scope) && h.id === hookId)) {
            throw new Error(`Hook #${hookId} not found in this workspace.`);
          }
          if (!wf.items.some((it) => it.hookId === hookId)) {
            wf.items.push({ id: db.nextItemId++, hookId });
          }
        }
      } else {
        const drop = new Set(ids);
        wf.items = wf.items.filter((it) => !drop.has(it.hookId));
      }
      wf.updatedAt = new Date().toISOString();
      save(db);
      return {
        ok: true,
        action: sub,
        workflow: wf,
        message: `${sub === 'attach' ? 'Attached' : 'Detached'} hook(s) ${ids.map((i) => `#${i}`).join(', ')} ${sub === 'attach' ? 'to' : 'from'} "${wf.name}".`,
      };
    }

    if (sub === 'remove-hook') {
      const [name, itemTok] = splitFirst(rest);
      const itemId = parsePositiveId(itemTok);
      if (!itemId) throw new Error('Provide the inline item ID from `/workflows show <name>`.');
      const db = load();
      const wf = db.hookWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === String(name || '').toLowerCase());
      if (!wf) throw new Error(`Hook-set workflow "${name}" not found.`);
      const before = (wf.items || []).length;
      wf.items = (wf.items || []).filter((it) => it.id !== itemId);
      if (wf.items.length === before) throw new Error(`Item #${itemId} not found in workflow "${wf.name}".`);
      wf.updatedAt = new Date().toISOString();
      save(db);
      return { ok: true, action: 'remove-hook', workflow: wf, message: `Removed item #${itemId} from "${wf.name}".` };
    }

    if (sub === 'enable' || sub === 'disable') {
      const [name] = splitFirst(rest);
      const db = load();
      const wf = db.hookWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === String(name || '').toLowerCase());
      if (!wf) throw new Error(`Hook-set workflow "${name}" not found.`);
      wf.enabled = sub === 'enable';
      wf.updatedAt = new Date().toISOString();
      save(db);
      return { ok: true, action: sub, workflow: wf, message: `Workflow "${wf.name}" ${sub}d.` };
    }

    if (sub === 'show') {
      const [name] = splitFirst(rest);
      if (!name) throw new Error('Use `/workflows show <name>`.');
      const db = load();
      const lower = name.toLowerCase();
      const pWf = db.promptWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === lower);
      const hWf = db.hookWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === lower);
      if (!pWf && !hWf) throw new Error(`Workflow "${name}" not found.`);
      const lines = [];
      if (hWf) {
        lines.push(`Hook-set workflow "${hWf.name}" (${hWf.enabled === false ? 'disabled' : 'enabled'})${hWf.description ? ` — ${hWf.description}` : ''}`);
        for (const it of hWf.items || []) {
          if (Number.isInteger(it.hookId)) {
            const ref = db.hooks.find((h) => inScope(h, scope) && h.id === it.hookId);
            lines.push(ref ? `  hook #${ref.id} (linked) · ${ref.event} ${ref.matcher} · ${ref.action} · ${ref.body}` : `  hook #${it.hookId} (missing)`);
          } else {
            lines.push(`  item #${it.id} · ${it.event} ${it.matcher} · ${it.action} · ${it.body}`);
          }
        }
      }
      if (pWf) {
        lines.push(`Prompt workflow "${pWf.name}" (${pWf.steps.length} step${pWf.steps.length === 1 ? '' : 's'}):`);
        pWf.steps.forEach((step, idx) => lines.push(`  ${idx + 1}. ${step}`));
      }
      return { ok: true, action: 'show', promptWorkflow: pWf || null, hookWorkflow: hWf || null, message: lines.join('\n') };
    }

    if (sub === 'run') {
      const [name, input] = splitFirst(rest);
      if (!name) throw new Error('Use `/workflows run <name> [input]`.');
      const db = load();
      const pWf = db.promptWorkflows.find((w) => w.scope === scope && w.name.toLowerCase() === name.toLowerCase());
      if (!pWf) throw new Error(`Prompt workflow "${name}" not found. Create one with \`/workflows add ${name} step 1 => step 2\`.`);
      const expandedSteps = pWf.steps.map((s) => s.replace(/\{\{input\}\}/g, input || ''));
      return {
        ok: true,
        action: 'run',
        name: pWf.name,
        steps: expandedSteps,
        message: `Running workflow "${pWf.name}" (${expandedSteps.length} step${expandedSteps.length === 1 ? '' : 's'}).`,
      };
    }

    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const [name] = splitFirst(rest);
      if (!name) throw new Error('Use `/workflows remove <name>`.');
      const db = load();
      const lower = name.toLowerCase();
      const pIdx = db.promptWorkflows.findIndex((w) => w.scope === scope && w.name.toLowerCase() === lower);
      const hIdx = db.hookWorkflows.findIndex((w) => w.scope === scope && w.name.toLowerCase() === lower);
      if (pIdx === -1 && hIdx === -1) throw new Error(`Workflow "${name}" not found.`);
      if (pIdx >= 0) db.promptWorkflows.splice(pIdx, 1);
      if (hIdx >= 0) db.hookWorkflows.splice(hIdx, 1);
      save(db);
      return { ok: true, action: 'remove', message: `Removed workflow "${name}".` };
    }

    throw new Error('Unknown /workflows subcommand. Use list, add, create, add-hook, attach, detach, remove-hook, enable, disable, show, run, remove, or help.');
  }

  return {
    filePath,
    listHooks,
    activeHooksForScope,
    listWorkflows,
    evaluatePromptHooks,
    evaluateLifecycleHooks,
    hooksFor,
    saveHook,
    handleHooksCommand,
    handleWorkflowsCommand,
  };
}
