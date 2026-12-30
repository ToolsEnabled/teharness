/**
 * model-discovery.mjs — asks a vendor's own program which models the signed-in account may use.
 *
 * Nothing here starts a turn, signs in or costs anything. Claude Code, Codex and Grok keep their complete
 * list (effort levels, context sizes, speeds) in the profile folder and renew it when they are asked;
 * Antigravity prints its list. Every vendor answers in the same shape:
 *
 *   { models: [{ id, name, efforts, defaultEffort, speeds, context, credits }], at }
 *
 * No model is named in this file. What a program does not say is left out, never filled in.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNdjsonLineSplitter } from './engine-drivers.mjs';
import { spawnLocalCommand } from './local-command.mjs';
import { killTree, scrubEnvForSubscriptionCli } from './safety-guard.mjs';
import { effectiveUserHomeDir, isIsolatedSeatPath } from './state-migration.mjs';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,19}$/;
const EFFORT_AT_END = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/;
const XDG_KEYS = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'];

const list = (value) => (Array.isArray(value) ? value : []);
const words = (value, pattern) => [...new Set(list(value).filter((v) => typeof v === 'string' && pattern.test(v)))];
const size = (value) => (Number.isInteger(value) && value > 0 ? value : null);

function model(id, { name, efforts, defaultEffort, speeds, context, credits, hidden } = {}) {
  if (typeof id !== 'string' || !MODEL_ID.test(id) || hidden) return null;
  const levels = words(efforts, EFFORT);
  return {
    id,
    name: typeof name === 'string' ? name.trim().slice(0, 60) : '',
    efforts: levels,
    defaultEffort: levels.includes(defaultEffort) ? defaultEffort : null,
    speeds: words(speeds, EFFORT),
    context: size(context),
    credits: credits === true,
  };
}

function answer(rows, at) {
  const models = new Map();
  for (const row of rows) if (row && !models.has(row.id)) models.set(row.id, row);
  return models.size ? { models: [...models.values()].slice(0, 128), at: Number.isFinite(at) ? at : null } : null;
}

function readJson(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// The lists the programs keep in their profile folders
// ---------------------------------------------------------------------------

/** Claude Code writes one file per sign-in. The newest one belongs to the account that is signed in now. */
function claudeFiles(folder) {
  const dir = path.join(folder, 'cache', 'model-catalog');
  const files = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('-cc.json')) continue;
    try { files.push([fs.statSync(path.join(dir, name)).mtimeMs, path.join(dir, name)]); } catch { continue; }
  }
  return files.sort((a, b) => b[0] - a[0]).slice(0, 8).map(([, file]) => file);
}

function claudeRows(doc) {
  if (doc?.catalog?.surface !== 'cc') return [];
  return list(doc.catalog.config?.models).map((row) => model(row?.id, {
    name: row?.name,
    efforts: row?.runtime?.effort_levels,
    defaultEffort: row?.runtime?.default_effort,
    speeds: list(row?.fast_mode?.options).map((option) => option?.id).filter((id) => id !== 'off'),
    context: row?.runtime?.max_input_tokens,
    credits: row?.billing === 'usage_credits',
    hidden: row?.disabled === true || row?.confidential === true,
  }));
}

function codexRows(rows) {
  return list(rows).map((row) => model(row?.slug || row?.model || row?.id, {
    name: row?.display_name || row?.displayName,
    efforts: list(row?.supported_reasoning_levels || row?.supportedReasoningEfforts)
      .map((level) => level?.effort || level?.reasoningEffort || level),
    defaultEffort: row?.default_reasoning_level || row?.defaultReasoningEffort,
    speeds: row?.additional_speed_tiers || row?.additionalSpeedTiers,
    context: row?.context_window,
    hidden: row?.hidden === true || (typeof row?.visibility === 'string' && row.visibility !== 'list'),
  }));
}

function grokRows(models) {
  return Object.entries(models && typeof models === 'object' ? models : {}).map(([id, row]) => {
    const info = row?.info || {};
    const levels = list(info.reasoning_efforts).filter((level) => typeof level?.value === 'string');
    const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    return model(id, {
      name: info.name,
      efforts: levels.map((level) => level.value).sort((a, b) => order.indexOf(a) - order.indexOf(b)),
      defaultEffort: levels.find((level) => level.default)?.value || info.reasoning_effort,
      context: info.context_window,
      hidden: info.hidden === true,
    });
  });
}

/** Antigravity sells each effort level as a model of its own: "<model>-high". */
export function antigravityRows(text) {
  const found = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const [id, name = ''] = line.split('\t').map((part) => part.trim());
    if (!MODEL_ID.test(id) || !name) continue;
    const level = EFFORT_AT_END.exec(id);
    const key = level ? level[1] : id;
    const row = found.get(key) || { name: name.replace(/\s*\([^)]*\)$/, '') || name, efforts: [] };
    if (level) row.efforts.push(level[2]);
    else row.name = name;
    found.set(key, row);
  }
  const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  return [...found].map(([id, row]) => model(id, {
    name: row.name,
    efforts: [...row.efforts].sort((a, b) => order.indexOf(a) - order.indexOf(b)),
    defaultEffort: row.efforts[0],           // the vendor names its own choice first
  }));
}

/** The files whose change means that the program has renewed its list. */
export function listFiles(vendor, folder) {
  try {
    if (vendor === 'claude') return claudeFiles(folder);
    if (vendor === 'codex' || vendor === 'grok') return [path.join(folder, 'models_cache.json')];
  } catch { /* no list was written yet */ }
  return [];
}

/** The program's own list on disk, or null. Reading it starts nothing. */
export function readListFile(vendor, folder) {
  for (const file of listFiles(vendor, folder)) {
    try {
      const doc = readJson(file);
      const found = vendor === 'claude' ? answer(claudeRows(doc), doc?.fetchedAt)
        : vendor === 'codex' ? answer(codexRows(doc?.models), Date.parse(doc?.fetched_at))
          : answer(grokRows(doc?.models), Date.parse(doc?.fetched_at));
      if (found) return found;
    } catch { continue; }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The question to the program
// ---------------------------------------------------------------------------
const say = (id, method, params) => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params });

// first: what is sent at the start. next(message, state): more to send, or { rows } when the answer is complete.
const QUESTIONS = {
  claude: {
    bin: 'claude', variable: 'CLAUDE_CONFIG_DIR', folder: '.claude',
    args: ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
    first: [{ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }],
    next(message) {
      if (message?.type !== 'control_response') return null;
      return { rows: list(message.response?.response?.models).map((row) => model(row?.resolvedModel || row?.value, {
        name: row?.displayName, efforts: row?.supportsEffort === false ? [] : row?.supportedEffortLevels,
        speeds: row?.supportsFastMode ? ['fast'] : [], hidden: !row?.resolvedModel && row?.value === 'default',
      })) };
    },
  },
  codex: {
    bin: 'codex', variable: 'CODEX_HOME', folder: '.codex', args: ['app-server'],
    first: [say(1, 'initialize', { clientInfo: { name: 'teharness', version: '1' } })],
    next(message, state) {
      if (message?.id === 1) return { send: [say(null, 'initialized', {}), say(2, 'model/list', {})] };
      if (!(message?.id >= 2)) return null;
      if (!message.result) return { rows: [] };
      state.rows = [...(state.rows || []), ...codexRows(message.result.data)];
      const cursor = message.result.nextCursor;
      return typeof cursor === 'string' && cursor && message.id < 16
        ? { send: [say(message.id + 1, 'model/list', { cursor })] } : { rows: state.rows };
    },
  },
  grok: {
    bin: 'grok', variable: 'GROK_HOME', folder: '.grok', args: ['--no-auto-update', 'models'],
    text: () => [],                          // it prints names only, its file has everything
  },
  antigravity: { bin: 'agy', variable: 'HOME', folder: '', args: ['models'], text: antigravityRows },
};
export const DISCOVERY_VENDORS = Object.freeze(Object.keys(QUESTIONS));
export const vendorBin = (vendor) => QUESTIONS[vendor]?.bin || null;

/** The folder the program uses for this account. */
export function profileFolder(vendor, profileDir, env = process.env) {
  const question = QUESTIONS[vendor];
  if (!question) return null;
  if (profileDir) return profileDir;
  const home = effectiveUserHomeDir(env) || env.HOME || env.USERPROFILE || '';
  return (question.folder && env[question.variable]) || path.join(home, question.folder);
}

function programEnv(vendor, profileDir, source) {
  const env = scrubEnvForSubscriptionCli(source);
  const home = effectiveUserHomeDir(source);
  if (home) env.TEHARNESS_REAL_HOME = home;
  if (profileDir) env[QUESTIONS[vendor].variable] = profileDir;
  if (vendor === 'antigravity') {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
    if (!profileDir && home && isIsolatedSeatPath(env.HOME)) env.HOME = home;
    if (profileDir && home) {
      const bin = path.join(home, '.local', 'bin');
      const parts = String(env.PATH || '').split(path.delimiter).filter(Boolean);
      if (!parts.includes(bin) && fs.existsSync(bin)) env.PATH = [...parts, bin].join(path.delimiter);
    }
  }
  for (const key of XDG_KEYS) {
    if (env[key] && (profileDir ? vendor === 'antigravity' && !env[key].startsWith(profileDir) : isIsolatedSeatPath(env[key]))) delete env[key];
  }
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'GNOME_SETUP_DISPLAY', 'XAUTHORITY']) delete env[key];
  return env;
}

/** Runs the program once and resolves its rows, or null when it did not answer. */
function ask(vendor, { command, profileDir, env, cwd, timeoutMs, signal, spawnImpl }) {
  const question = QUESTIONS[vendor];
  return new Promise((resolve) => {
    let child = null;
    let done = false;
    let text = '';
    const state = {};
    const finish = (rows) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (child) try { killTree(child, { graceMs: 1000 }); } catch { /* it has ended */ }
      resolve(rows);
    };
    const stop = () => finish(null);
    const timer = setTimeout(stop, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    const send = (messages) => {
      try { for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`); } catch { stop(); }
    };
    try {
      child = spawnLocalCommand(command || question.bin, question.args, {
        cwd, env: programEnv(vendor, profileDir, env), windowsHide: true,
        stdio: [question.first ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      }, spawnImpl);
    } catch { return stop(); }
    child.on('error', stop);
    child.stdin?.on('error', stop);          // a program that ends early must not stop the hub
    try { if (child.pid) os.setPriority(child.pid, 10); } catch { /* only a courtesy to the leads that are working */ }
    if (question.text) {
      child.stdout?.on('data', (chunk) => { if (text.length < MAX_ANSWER_BYTES) text += chunk; });
      child.on('close', (code) => finish(code === 0 ? question.text(text) : null));
      return undefined;
    }
    const lines = createNdjsonLineSplitter({
      onMessage(message) {
        if (done) return;
        const step = question.next(message, state);
        if (step?.send) send(step.send);
        else if (step) finish(step.rows);
      },
    });
    child.stdout?.on('data', (chunk) => lines.push(chunk));
    child.on('close', stop);
    send(question.first);
    return undefined;
  });
}

/**
 * Asks the program of one account. Its file is the better source because it also has context sizes and speeds,
 * so it is read after the question; the printed answer counts when there is no such file.
 */
export async function discoverModels(vendor, {
  command = null, profileDir = null, env = process.env, cwd = process.cwd(), timeoutMs = 60_000, signal, spawnImpl = spawn, now = Date.now,
} = {}) {
  if (!QUESTIONS[vendor]) return null;
  const started = now();
  const rows = await ask(vendor, { command, profileDir, env, cwd, timeoutMs, signal, spawnImpl });
  if (!rows) return null;
  const kept = readListFile(vendor, profileFolder(vendor, profileDir, env));
  const said = answer(rows, now());
  if (!kept || !(kept.at >= started - 3_600_000)) return said;
  if (!said) return kept;
  // An answer that names a model which the file does not have yet is newer than the file.
  const known = new Set(kept.models.map((row) => row.id));
  return said.models.some((row) => !known.has(row.id)) ? said : { ...kept, at: Math.max(kept.at, started) };
}
