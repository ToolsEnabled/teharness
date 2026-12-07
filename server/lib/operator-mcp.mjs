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

export function agentServers(servers, env = process.env) {
  return Object.fromEntries(Object.entries(servers).filter(([name]) => !isExcludedOperatorServer(name, env)));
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

export function operatorMcp(opts = {}) {
  const env = opts.env || process.env;
  const file = opts.mcpConfigFile || env.TEHARNESS_MCP_CONFIG;
  if (opts.remote || !file) return null;
  if (!path.isAbsolute(file) || !fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const supplied = parsed?.mcpServers;
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) return null;
  const servers = agentServers(supplied, env);
  const removed = Object.keys(servers).length !== Object.keys(supplied).length;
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
  if (!removed && stdio.length === 0) return null;
  return { file: removed ? filteredFile(file, { ...parsed, mcpServers: servers }) : file, stdio };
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
  return [...registrations].flatMap(name => ['-c', 'mcp_servers.' + name + '.enabled=false']);
}

export function codexMcpArgs(config) {
  if (!config?.stdio?.length) return [];
  const launcher = fileURLToPath(import.meta.url);
  return config.stdio.flatMap(({ name }) => {
    const options = { command: process.execPath, args: [launcher, name], env_vars: ['TEHARNESS_MCP_CONFIG'] };
    return ['-c', 'mcp_servers.' + JSON.stringify(name) + '=' + encodedTable(options)];
  });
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
