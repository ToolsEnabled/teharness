import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { spawnLocalCommand } from './local-command.mjs';

function encodedTable(value) {
  if (Array.isArray(value)) return '[' + value.map(encodedTable).join(', ') + ']';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  return '{' + Object.entries(value).map(([key, item]) => JSON.stringify(key) + ' = ' + encodedTable(item)).join(', ') + '}';
}

// Allow operators to optionally exclude named private MCP servers via TEHARNESS_EXCLUDED_MCPS.
export function isExcludedOperatorServer(name, env = process.env) {
  const raw = String(env?.TEHARNESS_EXCLUDED_MCPS || '').trim();
  if (!raw) return false;
  const denied = new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  return denied.has(String(name || '').toLowerCase());
}

// Owner-private safeguard: Dot Access is never exposed to agent profiles, even without TEHARNESS_EXCLUDED_MCPS.
export function isDotRegistration(name, entry) {
  if (/^dot[-_]access$/i.test(name)) return true;
  const argv = [entry?.command, ...(Array.isArray(entry?.args) ? entry.args : [])];
  return argv.some(arg => typeof arg === 'string' &&
    /^(?:dot-access(?:-call|-for-dot|[.]mjs)?)(?:[.]exe|[.]cmd)?$/i.test(path.win32.basename(arg)));
}

export function agentServers(servers, env = process.env) {
  return Object.fromEntries(Object.entries(servers).filter(([name, row]) => !isDotRegistration(name, row) && !isExcludedOperatorServer(name, env)));
}

function filteredFile(source, config) {
  // Keep values inside the existing private configuration directory and off argv.
  const text = JSON.stringify(config);
  const hash = createHash('sha256').update(text).digest('hex');
  const dest = path.join(path.dirname(source), '.teharness-agent-' + hash + '.json');
  const temp = dest + '.' + randomUUID();
  fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(temp, dest);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return dest;
}

export function buildTesoloMcpServerEntry(opts = {}) {
  const tesoloScript = resolveStableReleasePath(fileURLToPath(new URL('./tesolo-mcp-server.mjs', import.meta.url)));
  const cwd = path.resolve(opts.cwd || process.cwd());
  const mode = String(opts.mode || 'ACT').trim().toUpperCase() === 'READ' ? 'READ' : 'ACT';
  const srvEnv = {
    TESOLO_MCP_CWD: cwd,
    TESOLO_MCP_MODE: mode,
  };
  if (opts.portalFence && typeof opts.portalFence === 'object') {
    srvEnv.TESOLO_MCP_PORTAL_FENCE = JSON.stringify(opts.portalFence);
  }
  if (opts.openShell && typeof opts.openShell === 'object') {
    srvEnv.TESOLO_MCP_OPENSHELL = JSON.stringify(opts.openShell);
  }
  if (Array.isArray(opts.allowedToolIds)) {
    srvEnv.TESOLO_MCP_ALLOWED_TOOLS = JSON.stringify(opts.allowedToolIds);
  }
  if (opts.toolHooks?.hooks?.length) srvEnv.TESOLO_MCP_TOOL_HOOKS = JSON.stringify(opts.toolHooks);
  return {
    command: process.execPath,
    args: [tesoloScript, '--cwd', cwd, '--mode', mode],
    env: srvEnv,
  };
}

export function operatorMcp(opts = {}) {
  if (opts.remote) return null;
  const env = opts.env || process.env;
  const wantTesolo = Boolean(opts.tesoloApiOnly || opts.apiOnly);
  const allowTesolo = wantTesolo && !isExcludedOperatorServer('tesolo', env);
  const file = opts.mcpConfigFile || env.TEHARNESS_MCP_CONFIG;

  let parsed = null;
  let hasSourceFile = false;
  if (file && path.isAbsolute(file) && fs.existsSync(file)) {
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      hasSourceFile = Boolean(parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers));
    } catch {
      parsed = null;
      hasSourceFile = false;
    }
  }

  if (!hasSourceFile) {
    if (!allowTesolo) return null;
    const entry = buildTesoloMcpServerEntry(opts);
    const cfgDir = opts.stateDir
      ? path.join(path.resolve(opts.stateDir), 'mcp-configs')
      : path.join(os.tmpdir(), `teharness-tesolo-mcp-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const anchor = path.join(cfgDir, 'tesolo-mcp.json');
    const servers = { tesolo: entry };
    const written = filteredFile(anchor, { mcpServers: servers });
    return {
      file: written,
      stdio: [{ name: 'tesolo', command: entry.command, args: entry.args, env: entry.env }],
    };
  }

  const supplied = parsed.mcpServers;
  const servers = agentServers(supplied, env);
  let modified = Object.keys(servers).length !== Object.keys(supplied).length;
  if (allowTesolo && !servers.tesolo) {
    servers.tesolo = buildTesoloMcpServerEntry(opts);
    modified = true;
  }
  const stdio = [];
  for (const [name, row] of Object.entries(servers)) {
    if (!row || typeof row !== 'object') continue;
    if (row.disabled === true || row.enabled === false) continue;
    if (!row.command && row.url) continue;
    const args = Array.isArray(row.args) ? row.args.filter((a) => typeof a === 'string') : [];
    const srvEnv = row.env && typeof row.env === 'object' && !Array.isArray(row.env)
      ? Object.fromEntries(Object.entries(row.env).filter(([, v]) => typeof v === 'string'))
      : {};
    if (!name || typeof row.command !== 'string') continue;
    stdio.push({ name, command: row.command, args, env: srvEnv });
  }
  if (!modified && stdio.length === 0) return null;
  return { file: modified ? filteredFile(file, { ...parsed, mcpServers: servers }) : file, stdio };
}

// Only override registrations already present in the native profile. A partial
// override on an absent server creates an invalid transport in Codex.
export function disabledDotArgs(env) {
  const profile = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  let text;
  try {
    text = fs.readFileSync(path.join(profile, 'config.toml'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const registrations = new Set();
  for (const match of text.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*(?:"(dot[-_]access)"|'(dot[-_]access)'|(dot[-_]access))\s*(?:\.|\])/gmi)) {
    registrations.add(match[1] || match[2] || match[3]);
  }
  for (const match of text.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))\s*(?:\.|\])/gm)) {
    const candidate = match[1] || match[2] || match[3];
    if (candidate && isExcludedOperatorServer(candidate, env)) {
      registrations.add(candidate);
    }
  }
  return [...registrations].flatMap(name => ['-c', 'mcp_servers.' + (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)) + '.enabled=false']);
}

// Split a TOML dotted key ("a.b", a."b.c", 'x'.y) into its segments.
function tomlKeySegments(raw) {
  const out = [];
  let i = 0;
  const s = String(raw || '').trim();
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t') i += 1;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i];
      let j = i + 1;
      let seg = '';
      while (j < s.length && s[j] !== q) {
        if (q === '"' && s[j] === '\\' && j + 1 < s.length) { seg += s[j + 1]; j += 2; continue; }
        seg += s[j];
        j += 1;
      }
      if (j >= s.length) return null;
      out.push(seg);
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) return null;
      out.push(m[0]);
      i += m[0].length;
    }
    while (s[i] === ' ' || s[i] === '\t') i += 1;
    if (i < s.length) {
      if (s[i] !== '.') return null;
      i += 1;
    }
  }
  return out.length ? out : null;
}

// Names of MCP servers the native Codex profile registers over HTTP (`url`). Codex merges a `-c`
// table into an existing entry, so a stdio override on such a name makes Codex refuse to start.
export function codexProfileHttpServers(env = process.env) {
  const profile = env?.CODEX_HOME || path.join(env?.HOME || os.homedir(), '.codex');
  let text;
  try {
    text = fs.readFileSync(path.join(profile, 'config.toml'), 'utf8');
  } catch {
    return new Set();
  }
  const http = new Set();
  let table = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[\[/.test(line)) {
      table = ['?'];
      continue;
    }
    const header = /^\s*\[(?!\[)\s*(.+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = tomlKeySegments(header[1]) || ['?'];
      continue;
    }
    const kv = /^\s*([A-Za-z0-9_\-."' ]+?)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = tomlKeySegments(kv[1]);
    if (!key) continue;
    const full = [...table, ...key];
    if (full[0] !== 'mcp_servers' || full.length < 2) continue;
    if (full.length === 3 && full[2] === 'url') http.add(full[1]);
    if (full.length === 2 && /^\{/.test(kv[2]) && /(?:^|[{,\s])url\s*=/.test(kv[2])) http.add(full[1]);
  }
  return http;
}

const CODEX_SERVER_NAME = /^[A-Za-z0-9_-]+$/;

// Codex addresses a `-c` override by a plain dotted path: a quoted segment keeps its quotes as part of
// the server name, so `mcp_servers."computer"` registers a server literally named "computer" whose tools
// never reach the model. Register every catalog server under its bare name. The table is merged into a
// same-named entry from the user's own Codex profile, so it re-enables it explicitly; a same-named HTTP
// entry cannot take a stdio override, so that server is registered under a distinct name instead.
// `approveTools(name)` marks a server whose tools Codex may call without asking. An API-only launch runs
// with approvals off, where Codex refuses every tool that is not marked read-only unless it is approved here.
export function codexMcpArgs(config, env = process.env, { approveTools = null } = {}) {
  if (!config?.stdio?.length) return [];
  const launcher = fileURLToPath(import.meta.url);
  const httpNames = codexProfileHttpServers(env);
  const used = new Set();
  const out = [];
  for (const { name } of config.stdio) {
    let key = CODEX_SERVER_NAME.test(name) ? name : String(name).replace(/[^A-Za-z0-9_-]/g, '_');
    if (httpNames.has(key)) key += '_teharness';
    if (!key || used.has(key) || httpNames.has(key)) continue;
    used.add(key);
    const options = { command: process.execPath, args: [launcher, name], env_vars: ['TEHARNESS_MCP_CONFIG'], enabled: true };
    if (approveTools?.(name)) options.default_tools_approval_mode = 'approve';
    out.push('-c', 'mcp_servers.' + key + '=' + encodedTable(options));
  }
  return out;
}

export function acpMcpServers(config) {
  return config?.stdio?.map(({ name, command, args, env }) => ({
    name,
    command,
    args,
    env: Object.entries(env || {}).map(([k, value]) => ({ name: k, value })),
  })) || [];
}

// AGY reads its own global MCP config. Register stable stdio entries there, and
// resolve each entry against the current turn's catalog in the MCP subprocess.
export function resolveStableReleasePath(rawPath) {
  const match = /^(.*)[/\\]releases[/\\][^/\\]+[/\\](.+)$/.exec(String(rawPath || ''));
  if (!match) return rawPath;
  const stable = path.join(match[1], 'current', match[2]);
  try {
    if (fs.statSync(stable).isFile()) return stable;
  } catch {}
  return rawPath;
}

export function resolveStableOperatorMcpLauncher(rawLauncher = fileURLToPath(import.meta.url)) {
  const match = /^(.*)[/\\]releases[/\\][^/\\]+[/\\]server[/\\]lib[/\\]operator-mcp\.mjs$/.exec(String(rawLauncher || ''));
  if (!match) return rawLauncher;
  return resolveStableReleasePath(rawLauncher);
}

export function provisionAgyMcp(config, env) {
  if (!config?.stdio?.length) return;
  const dir = path.join(env.HOME || env.USERPROFILE || os.homedir(), '.gemini', 'config');
  const file = path.join(dir, 'mcp_config.json');
  const launcher = resolveStableOperatorMcpLauncher(fileURLToPath(import.meta.url));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('AGY MCP config directory is linked');

  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const before = fs.lstatSync(file, { throwIfNoEntry: false });
    if (before && (!before.isFile() || (process.getuid && before.uid !== process.getuid()))) {
      throw new Error('AGY MCP config must be a regular file owned by this user');
    }
    const raw = before ? fs.readFileSync(file, 'utf8') : '';
    const doc = raw ? JSON.parse(raw) : {};
    const servers = doc?.mcpServers ?? {};
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)
        || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid AGY MCP config');

    const next = { ...servers };
    let backup;
    const activeNames = new Set();
    for (const { name } of config.stdio) {
      activeNames.add(name);
      const old = Object.hasOwn(servers, name) ? servers[name] : undefined;
      if (old?.command === process.execPath && old?.args?.[0] === launcher && old.args[1] === name) continue;
      const previousLauncher = typeof old?.args?.[0] === 'string'
        && path.basename(old.args[0]) === 'operator-mcp.mjs' && old.args[1] === name;
      if (old && !previousLauncher && !backup) {
        const stableBackup = file + '.before-teharness';
        if (fs.existsSync(stableBackup)) {
          backup = stableBackup;
        } else {
          backup = file + '.before-teharness-' + randomUUID();
          fs.writeFileSync(backup, raw, { flag: 'wx', mode: 0o600 });
        }
      }
      const fallback = previousLauncher ? old.args[2] : old ? backup : undefined;
      Object.defineProperty(next, name, { enumerable: true, configurable: true, writable: true, value: {
        command: process.execPath, args: [launcher, name, ...(fallback ? [fallback] : [])],
      } });
    }
    // Keep previously provisioned operator-mcp.mjs shims pointing at the active release launcher
    // so omitted per-turn optional servers (e.g. fleet in READ mode) never retain stale candidate paths.
    for (const [name, entry] of Object.entries(servers)) {
      if (activeNames.has(name)) continue;
      if (typeof entry?.args?.[0] !== 'string' || path.basename(entry.args[0]) !== 'operator-mcp.mjs') continue;
      const regName = typeof entry.args[1] === 'string' && entry.args[1] ? entry.args[1] : name;
      if (entry.command === process.execPath && entry.args[0] === launcher && entry.args[1] === regName) continue;
      const fallback = typeof entry.args[2] === 'string' && entry.args[2] ? entry.args[2] : undefined;
      Object.defineProperty(next, name, { enumerable: true, configurable: true, writable: true, value: {
        command: process.execPath, args: [launcher, regName, ...(fallback ? [fallback] : [])],
      } });
    }
    if (JSON.stringify(next) === JSON.stringify(servers)) return;

    const temporary = file + '.teharness-' + randomUUID();
    fs.writeFileSync(temporary, JSON.stringify({ ...doc, mcpServers: next }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current?.ino !== before?.ino || (current && fs.readFileSync(file, 'utf8') !== raw)) {
        if (attempt < maxAttempts) continue;
        throw new Error('AGY MCP configuration changed during startup. Retry the turn.');
      }
      fs.renameSync(temporary, file);
      return;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

// AGY loads lifecycle hooks strictly from hooks.json (never CLI --settings).
// Atomically merge ONLY the dedicated "teharness-fleet" entry into ~/.gemini/config/hooks.json,
// preserving all other hooks already configured by the user verbatim.
export function provisionAgyHooks(hooks, env = process.env, entryName = 'teharness-fleet') {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks) || Object.keys(hooks).length === 0) return;
  const dir = path.join(env.HOME || env.USERPROFILE || os.homedir(), '.gemini', 'config');
  const file = path.join(dir, 'hooks.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('AGY hooks directory is linked');

  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const before = fs.lstatSync(file, { throwIfNoEntry: false });
    if (before && (!before.isFile() || before.isSymbolicLink() || (process.getuid && before.uid !== process.getuid()))) {
      throw new Error('AGY hooks config must be a regular file owned by this user');
    }
    const raw = before ? fs.readFileSync(file, 'utf8') : '';
    const doc = raw.trim() ? JSON.parse(raw) : {};
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Invalid AGY hooks config');
    if (JSON.stringify(doc[entryName]) === JSON.stringify(hooks)) return;
    // Never overwrite an installed live release hook entry with a temporary staging worktree path.
    const nextStr = JSON.stringify(hooks);
    const prevStr = JSON.stringify(doc[entryName] || '');
    if (/[/\\]Work[/\\]teharness-[^"'\\/]+[/\\]/.test(nextStr)
      && prevStr.includes('teharness-live') && !/[/\\]Work[/\\]teharness-/.test(prevStr)) {
      return;
    }

    const next = { ...doc, [entryName]: hooks };
    const temporary = file + '.teharness-' + randomUUID();
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current?.ino !== before?.ino || (current && fs.readFileSync(file, 'utf8') !== raw)) {
        if (attempt < maxAttempts) continue;
        throw new Error('AGY hooks configuration changed during startup. Retry the turn.');
      }
      fs.renameSync(temporary, file);
      return;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

function serveInactiveMcp(name) {
  let buf = '';
  const send = (obj) => {
    try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch {}
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!msg || typeof msg !== 'object' || msg.id === undefined) continue;
      const m = String(msg.method || '');
      if (m === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || '2024-11-05',
            capabilities: {},
            serverInfo: { name: `teharness-inactive-${name || 'mcp'}`, version: '1.0.0' },
          },
        });
      } else if (m === 'ping') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (m === 'tools/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
      } else if (m === 'resources/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } });
      } else if (m === 'prompts/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } });
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `MCP server "${name || 'unknown'}" is not enabled for this turn.` },
        });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}

if (process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })()) {
  const primary = process.env.TEHARNESS_MCP_CONFIG ? operatorMcp() : null;
  let descriptor = primary?.stdio.find((row) => row.name === process.argv[2]);
  if (!descriptor && process.argv[3]) {
    const fallback = operatorMcp({ mcpConfigFile: process.argv[3] });
    descriptor = fallback?.stdio.find((row) => row.name === process.argv[2]);
  }
  if (!descriptor) {
    if (process.env.TEHARNESS_MCP_CONFIG) {
      // Server was intentionally omitted from this turn's catalog (e.g. fleet in READ mode,
      // or an optional host-only server in an isolated workspace). Serve a compliant zero-tool stdio stub so
      // Antigravity boots cleanly without broken-MCP startup errors.
      serveInactiveMcp(process.argv[2]);
    } else {
      process.stderr.write('The requested private MCP registration is unavailable.\n');
      process.exit(1);
    }
  } else {
    const mergedEnv = { ...process.env, ...descriptor.env };
    const child = spawnLocalCommand(descriptor.command, descriptor.args, {
      env: mergedEnv,
      stdio: 'inherit',
      windowsHide: true,
      spawnImpl: spawn,
    });
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
    child.once('error', () => { process.exitCode = 1; });
    child.once('exit', (code) => { process.exitCode = code ?? 1; });
  }
}
