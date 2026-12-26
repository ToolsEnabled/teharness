/**
 * hook-runner.mjs — runs the commands of saved hooks (server/lib/agent-hooks-workflows.mjs) and applies tool hooks.
 *
 * A command gets one JSON object on its standard input. It may answer with JSON or with plain text:
 *   {"decision":"block","reason":"..."} or exit code 2   stop the tool call, or send the agent back to work
 *   {"hookSpecificOutput":{"additionalContext":"..."}}   text for the agent
 *   plain text                                           text for the agent
 * The field names are the ones Claude Code hooks use, so an existing hook script works unchanged.
 * A command that fails or takes too long never blocks anything.
 */
import { matchHookGlob } from './agent-hooks-workflows.mjs';
import { runOverlayCommand } from './runtime-overlay.mjs';

const MAX_HOOK_MS = 60_000;
const MAX_TEXT = 8_000;

export function hookArgv(body, platform = process.platform) {
  return platform === 'win32' ? ['cmd.exe', '/d', '/s', '/c', String(body)] : ['/bin/sh', '-c', String(body)];
}

const clip = (value) => String(value ?? '').trim().slice(0, MAX_TEXT);

export function readHookAnswer(res) {
  const raw = String(res?.stdout || '').trim();
  let answer = null;
  if (raw.startsWith('{')) {
    try { answer = JSON.parse(raw); } catch { /* plain text */ }
  }
  if (!answer || typeof answer !== 'object') answer = null;
  const special = answer?.hookSpecificOutput || {};
  const refused = answer?.decision === 'block' || answer?.decision === 'deny' || special.permissionDecision === 'deny';
  const byCode = res?.code === 2;
  return {
    ok: Boolean(res?.ok) || byCode,
    block: refused || byCode,
    reason: clip(answer?.reason || special.permissionDecisionReason || (byCode ? res?.stderr : '')) || (refused || byCode ? 'Stopped by a hook.' : ''),
    text: clip(answer ? (answer.note || special.additionalContext || answer.additionalContext || '') : raw),
    error: res?.ok || byCode ? null : clip(res?.error || 'failed'),
  };
}

export async function runHook(hook, payload, { cwd, env = process.env, run = runOverlayCommand } = {}) {
  const timeoutMs = Math.min(MAX_HOOK_MS, Number(hook.timeoutMs) > 0 ? Number(hook.timeoutMs) : MAX_HOOK_MS);
  return readHookAnswer(await run(hookArgv(hook.body), payload, { cwd, timeoutMs, env }));
}

/** What a tool hook can be matched against: the tool's names, and "name:what it works on" (its command or path). */
export function toolSubjects(names, args = {}) {
  const list = [...new Set(names.filter(Boolean).map(String))];
  const detail = [args?.command, args?.path, args?.file_path, args?.query, args?.url].find((value) => typeof value === 'string' && value);
  return detail ? [...list, ...list.map((name) => `${name}:${detail}`)] : list;
}

/** Tool hooks of one agent. `hooks` are saved hooks of the events "before" and "after". */
export function createToolHooks(hooks, { cwd, env, session = null, run } = {}) {
  const list = Array.isArray(hooks) ? hooks : [];
  if (!list.length) return null;
  const matching = (event, subjects) => list.filter((hook) => hook.event === event
    && subjects.some((subject) => matchHookGlob(hook.matcher, subject)));
  const payload = (event, name, args) => ({ hook_event_name: event, event, session_id: session, cwd, tool_name: name, tool_input: args });
  return {
    /** The reason why this call must not run, or null. */
    async before(names, args) {
      for (const hook of matching('before', toolSubjects(names, args))) {
        if (hook.action === 'block') return hook.body;
        const res = await runHook(hook, payload('PreToolUse', names[0], args), { cwd, env, run });
        if (res.block) return res.reason;
      }
      return null;
    },
    /** Text to add to the result of this call, or ''. */
    async after(names, args, { ok, output }) {
      const notes = [];
      for (const hook of matching('after', toolSubjects(names, args))) {
        if (hook.action === 'note') {
          notes.push(hook.body.replace(/\{tool\}/g, names[0]).replace(/\{status\}/g, ok ? 'success' : 'error').replace(/\{event\}/g, 'after'));
          continue;
        }
        const res = await runHook(hook, { ...payload('PostToolUse', names[0], args), tool_response: clip(output), tool_ok: Boolean(ok) }, { cwd, env, run });
        if (res.block) notes.push(res.reason);
        else if (res.text) notes.push(res.text);
      }
      return notes.join('\n');
    },
  };
}
