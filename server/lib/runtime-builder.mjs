/**
 * runtime-builder.mjs — settings and list behind the RuntimeBuilder page.
 *
 * It joins what already exists: the saved hooks and workflows (agent-hooks-workflows.mjs), a private runtime layer
 * (runtime-overlay.mjs), the finish check (finish-check.mjs) and an optional Runtime Policy module.
 *
 * The Runtime Policy itself is not part of TEHarness. A module exporting `evaluate(input)` (or `r(input)`) can be put in
 * `<stateDir>/runtime-policy/runtime-policy.mjs`; without it, the runtime control section says so and nothing changes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { replacePrivateFile } from './local-json.mjs';
import { hookArgv } from './hook-runner.mjs';
import { loadRuntimeOverlayConfig, runtimeOverlayParts } from './runtime-overlay.mjs';

const DEFAULTS = Object.freeze({
  policy: Object.freeze({ enabled: true, resume: true, unfinished: true, asks: true, askMinutes: 15, since: null }),
  finishCheck: Object.freeze({ enabled: false }),
  limit: 2,
  off: Object.freeze([]),
});
const MAX_DECISIONS = 30;

function wholeNumber(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

/** The hooks that people already have in the settings of their agent programs. Read only: names and events, no output. */
export function readProgramHooks(home = os.homedir()) {
  const read = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const grokDir = path.join(home, '.grok', 'hooks');
  let grokFiles = [];
  try { grokFiles = fs.readdirSync(grokDir).filter((name) => name.endsWith('.json')).map((name) => path.join(grokDir, name)); } catch {}
  const sources = [
    ['claude', path.join(home, '.claude', 'settings.json')],
    ['codex', path.join(home, '.codex', 'hooks.json')],
    ['antigravity', path.join(home, '.gemini', 'config', 'hooks.json')],
    ...grokFiles.map((file) => ['grok', file]),
  ];
  const rows = [];
  for (const [provider, file] of sources) {
    const saved = read(file);
    const root = saved?.hooks && typeof saved.hooks === 'object' ? saved.hooks : (provider === 'claude' ? null : saved);
    if (!root) continue;
    const events = {};
    let count = 0;
    const walk = (value, event) => {
      if (Array.isArray(value)) { value.forEach((item) => walk(item, event)); return; }
      if (!value || typeof value !== 'object') return;
      if (typeof value.command === 'string') { count += 1; events[event] = (events[event] || 0) + 1; return; }
      if (value.hooks) walk(value.hooks, event);
    };
    // Antigravity groups its events under a name; the other programs list the events directly.
    for (const [key, value] of Object.entries(root)) {
      if (Array.isArray(value)) walk(value, key);
      else if (value && typeof value === 'object') for (const [event, list] of Object.entries(value)) walk(list, event);
    }
    if (count) rows.push({ provider, file, count, events });
  }
  return rows;
}

export function createRuntimeBuilder({ stateDir = null, accessPath = (p) => p, hooksStore, overlayPath = undefined, policyPath = null, home = undefined } = {}) {
  const file = stateDir ? path.join(stateDir, 'runtime-builder.json') : null;
  const policyFile = policyPath || (stateDir ? path.join(stateDir, 'runtime-policy', 'runtime-policy.mjs') : null);
  const decisions = [];
  let policy = { r: null, sha256: null, error: null };
  let cached = null;

  function settings() {
    if (cached) return cached;
    let saved = null;
    try { saved = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch { saved = null; }
    cached = {
      policy: { ...DEFAULTS.policy, ...(saved?.policy || {}) },
      finishCheck: { ...DEFAULTS.finishCheck, ...(saved?.finishCheck || {}) },
      limit: Number.isInteger(saved?.limit) ? saved.limit : DEFAULTS.limit,
      off: Array.isArray(saved?.off) ? saved.off.map(String) : [],
    };
    return cached;
  }

  function save(next) {
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      replacePrivateFile(file, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`, accessPath);
    }
    cached = next;
    return next;
  }

  async function loadPolicy() {
    if (!policyFile) return;
    let bytes;
    try { bytes = fs.readFileSync(policyFile); } catch { return; }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    try {
      const mod = await import(`${pathToFileURL(policyFile).href}?v=${sha256.slice(0, 16)}`);
      const fn = typeof mod.evaluate === 'function' ? mod.evaluate : (typeof mod.r === 'function' ? mod.r : null);
      if (!fn) throw new Error('The Runtime Policy file exports no evaluate function.');
      policy = { r: fn, sha256, error: null };
      // Questions from before the runtime control was there stay as they are.
      if (!settings().policy.since) save({ ...settings(), policy: { ...settings().policy, since: new Date().toISOString() } });
    } catch (err) {
      policy = { r: null, sha256, error: String(err?.message || err).slice(0, 200) };
    }
  }

  const policyOn = (part) => Boolean(policy.r && settings().policy.enabled && (!part || settings().policy[part]));

  /** One Runtime Policy decision, or null when not installed, switched off, or failing. */
  function decide(part, input, { lead = null } = {}) {
    if (!policyOn(part)) return null;
    let decision;
    try { decision = policy.r(input); } catch (err) {
      policy.error = String(err?.message || err).slice(0, 200);
      return null;
    }
    const last = decisions[0];
    if (!last || last.key !== decision.key || last.action !== decision.action) {
      decisions.unshift({ at: new Date().toISOString(), lead, action: decision.action, reason: decision.reason, key: decision.key });
      decisions.length = Math.min(decisions.length, MAX_DECISIONS);
    }
    return decision;
  }

  function change(input = {}) {
    const next = structuredClone(settings());
    for (const key of ['enabled', 'resume', 'unfinished', 'asks']) {
      if (typeof input.policy?.[key] === 'boolean') next.policy[key] = input.policy[key];
    }
    if (input.policy?.enabled === true || input.policy?.asks === true) next.policy.since = new Date().toISOString();
    if (input.policy?.askMinutes !== undefined) next.policy.askMinutes = wholeNumber(input.policy.askMinutes, 'Minutes', 1, 1440);
    if (typeof input.finishCheck?.enabled === 'boolean') next.finishCheck.enabled = input.finishCheck.enabled;
    if (input.limit !== undefined) next.limit = wholeNumber(input.limit, 'The limit', 1, 10);
    if (input.part !== undefined) {
      const id = String(input.part);
      if (!parts().some((part) => part.id === id)) throw new Error(`"${id}" is not part of the runtime layer.`);
      next.off = next.off.filter((item) => item !== id);
      if (input.enabled === false) next.off.push(id);
    }
    return save(next);
  }

  function layer() {
    return loadRuntimeOverlayConfig({ stateDir, explicitPath: overlayPath });
  }

  function parts() {
    return runtimeOverlayParts(layer());
  }

  /** The saved hooks as entries of the runtime layer, for one turn of one agent. */
  function turnOptions(context, { workspace = '', locked = false, pendingContext = '' } = {}) {
    const agent = { provider: context.provider, locked };
    const entry = (hook) => (hook.action === 'context'
      ? { id: `hook-${hook.id}`, text: hook.body, skipIsolatedKnowledge: false }
      : { id: `hook-${hook.id}`, command: hookArgv(hook.body), timeoutMs: hook.timeoutMs, skipIsolatedKnowledge: false });
    const extraBeforeTurn = [
      ...(context.isFirstTurn && !context.isRecovery
        ? hooksStore.hooksFor(workspace, 'session_start', agent).filter((hook) => hook.action !== 'note').map(entry) : []),
      ...hooksStore.hooksFor(workspace, 'prompt', { ...agent, action: 'exec', subject: context.promptText || '' }).map(entry),
      ...(pendingContext ? [{ id: 'after-compact', text: pendingContext, skipIsolatedKnowledge: false }] : []),
    ];
    return { off: new Set(settings().off), extraBeforeTurn };
  }

  function snapshot({ workspace = '', builtIn = [] } = {}) {
    const current = settings();
    const loaded = layer();
    return {
      ok: true,
      settings: current,
      policy: { installed: Boolean(policy.r), sha256: policy.sha256, error: policy.error, decisions: decisions.slice(0, 10) },
      hooks: hooksStore.listHooks(workspace),
      ...hooksStore.listWorkflows(workspace),
      layer: loaded ? { name: String(loaded.config.name || 'Runtime layer'), parts: runtimeOverlayParts(loaded)
        .map((part) => ({ ...part, enabled: !part.off && !current.off.includes(part.id), locked: Boolean(part.off) })) } : null,
      builtIn,
      programs: readProgramHooks(home).map(({ file: _file, ...row }) => row),
    };
  }

  return { settings, change, loadPolicy, policyOn, decide, turnOptions, snapshot };
}
