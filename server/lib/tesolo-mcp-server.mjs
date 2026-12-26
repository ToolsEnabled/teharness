#!/usr/bin/env node
/**
 * tesolo-mcp-server.mjs — Pure-Node stdio JSON-RPC 2.0 MCP server exposing TESolo's
 * unified workspace and command tools (`read_file`, `write_file`, `edit_file`,
 * `list_dir`, `glob_files`, `grep_search`, `run_command`, plus aliases
 * `workspace_read_file`, `workspace_write_file`, `workspace_patch_file`,
 * `workspace_list`, `workspace_glob`, `workspace_search`, `computer_exec`).
 *
 * Backed directly by `tesolo-agent.mjs` tool implementations so stripped API-only
 * CLI adapters (`codex`, `claude`, `antigravity`, `grok`) and `runTesoloTurn` share
 * identical tool semantics, `READ` vs `ACT` enforcement, `openShell`, `portalFence`,
 * and canonicalized loop protection.
 *
 * Framing: supports both newline-delimited JSON (NDJSON) and `Content-Length` framing.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DUPLICATE_TOOL_LOOP_BLOCKED_MSG,
  canonicalizeToolCallSignature,
  detectToolCallCycle,
  executeTesoloWorkspaceTool,
  getTesoloMcpToolDefinitions,
  isMutatingToolCall,
  tesoloToolName,
} from './tesolo-agent.mjs';
import { createToolHooks } from './hook-runner.mjs';
import { scrubEnvForSubscriptionCli } from './safety-guard.mjs';

function parseCliArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd' && typeof argv[i + 1] === 'string') {
      out.cwd = argv[i + 1];
      i += 1;
    } else if (arg === '--mode' && typeof argv[i + 1] === 'string') {
      out.mode = argv[i + 1];
      i += 1;
    } else if (arg === '--no-aliases') {
      out.includeAliases = false;
    }
  }
  return out;
}

function parseJsonEnv(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveTesoloMcpRuntimeConfig({ argv = [], env = process.env, overrides = {} } = {}) {
  const cli = parseCliArgs(argv);
  const cwd = path.resolve(overrides.cwd || cli.cwd || env.TESOLO_MCP_CWD || process.cwd());
  const rawMode = String(overrides.mode || cli.mode || env.TESOLO_MCP_MODE || 'ACT').trim().toUpperCase();
  const mode = rawMode === 'READ' ? 'READ' : 'ACT';
  const includeAliases = overrides.includeAliases !== false && cli.includeAliases !== false;

  const portalFence = overrides.portalFence !== undefined
    ? overrides.portalFence
    : parseJsonEnv(env.TESOLO_MCP_PORTAL_FENCE);

  let openShell = overrides.openShell !== undefined
    ? overrides.openShell
    : parseJsonEnv(env.TESOLO_MCP_OPENSHELL);
  if (!openShell && env.TEHARNESS_OPENSHELL_SANDBOX) {
    openShell = {
      enabled: true,
      sandbox: String(env.TEHARNESS_OPENSHELL_SANDBOX).trim(),
      workdir: typeof env.TEHARNESS_OPENSHELL_WORKDIR === 'string' && env.TEHARNESS_OPENSHELL_WORKDIR.trim()
        ? env.TEHARNESS_OPENSHELL_WORKDIR.trim()
        : undefined,
    };
  }

  let allowedTools = null;
  if (Array.isArray(overrides.allowedToolIds)) {
    allowedTools = new Set(overrides.allowedToolIds.map((t) => String(t || '').trim()).filter(Boolean));
  } else if (env.TESOLO_MCP_ALLOWED_TOOLS) {
    const parsedAllowed = parseJsonEnv(env.TESOLO_MCP_ALLOWED_TOOLS);
    if (Array.isArray(parsedAllowed)) {
      allowedTools = new Set(parsedAllowed.map((t) => String(t || '').trim()).filter(Boolean));
    }
  }

  return {
    cwd,
    mode,
    includeAliases,
    portalFence,
    openShell,
    allowedTools,
    env,
  };
}

export function createTesoloMcpSession(configOpts = {}) {
  const cfg = resolveTesoloMcpRuntimeConfig(configOpts);
  const toolCallSigs = [];
  let cycleWarningCount = 0;
  const savedHooks = parseJsonEnv(cfg.env?.TESOLO_MCP_TOOL_HOOKS);
  const toolHooks = createToolHooks(savedHooks?.hooks, { cwd: cfg.cwd, env: scrubEnvForSubscriptionCli(cfg.env), session: savedHooks?.session });

  function listTools() {
    const all = getTesoloMcpToolDefinitions({
      mode: cfg.mode,
      includeAliases: cfg.includeAliases,
    });
    if (!cfg.allowedTools) return all;
    return all.filter((tool) => cfg.allowedTools.has(tool.name));
  }

  async function callTool(rawName, rawArguments = {}) {
    const name = String(rawName || '').trim();
    if (!name) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Tool name is required.' }],
      };
    }
    if (cfg.allowedTools && !cfg.allowedTools.has(name)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Permission denied: tool "${name}" is not enabled in the active toolset.` }],
      };
    }

    const args = rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)
      ? rawArguments
      : {};
    const tc = { name, arguments: args };
    const mutating = isMutatingToolCall(tc);
    const sig = canonicalizeToolCallSignature(tc, cfg.cwd);

    // Canonicalized loop guard: block 4th+ consecutive identical/equivalent read-only cycle!
    if (!mutating && cycleWarningCount >= 1 && detectToolCallCycle([...toolCallSigs, sig]) > 0) {
      cycleWarningCount += 1;
      toolCallSigs.push(sig);
      return {
        isError: true,
        content: [{ type: 'text', text: DUPLICATE_TOOL_LOOP_BLOCKED_MSG }],
      };
    }

    const hookNames = [name, tesoloToolName(name)];
    const refusal = await toolHooks?.before(hookNames, args);
    if (refusal) return { isError: true, content: [{ type: 'text', text: `Stopped by a hook: ${refusal}` }] };

    const res = await executeTesoloWorkspaceTool(name, args, {
      cwd: cfg.cwd,
      mode: cfg.mode,
      portalFence: cfg.portalFence,
      openShell: cfg.openShell,
      env: cfg.env,
      spawnImpl: configOpts.spawnImpl,
    });

    if (res.unknownTool) {
      return {
        unknownTool: true,
        isError: true,
        content: [{ type: 'text', text: res.output }],
      };
    }

    let textOut = String(res.output ?? '');
    if (mutating && res.ok) {
      toolCallSigs.length = 0;
      cycleWarningCount = 0;
    } else if (!mutating) {
      toolCallSigs.push(sig);
      const cyclePeriod = detectToolCallCycle(toolCallSigs);
      if (cyclePeriod > 0) {
        cycleWarningCount += 1;
        if (cycleWarningCount === 1) {
          textOut = `${textOut}\n\nLoop check: your last ${cyclePeriod * 3} tool calls repeat the same ${cyclePeriod === 1 ? 'call' : `${cyclePeriod}-call cycle`} 3 times with equivalent arguments. Do not repeat them again; use the output already in context.`;
        }
      }
    }

    const hookNote = await toolHooks?.after(hookNames, args, { ok: res.ok, output: textOut });
    if (hookNote) textOut = `${textOut}\n\n[Hook] ${hookNote}`;

    return {
      isError: !res.ok,
      content: [{ type: 'text', text: textOut || '(no output)' }],
    };
  }

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const method = String(msg.method || '');
    const hasId = msg.id !== undefined;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }
    if (method === 'initialize') {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'tesolo',
            version: '1.0.50',
          },
        },
      };
    }
    if (method === 'ping') {
      if (!hasId) return null;
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }
    if (method === 'tools/list') {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: listTools() },
      };
    }
    if (method === 'resources/list') {
      if (!hasId) return null;
      return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
    }
    if (method === 'prompts/list') {
      if (!hasId) return null;
      return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
    }
    if (method === 'tools/call') {
      const toolName = msg.params?.name;
      const toolArgs = msg.params?.arguments ?? {};
      const callRes = await callTool(toolName, toolArgs);
      if (!hasId) return null;
      if (callRes.unknownTool) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: `Unknown tool "${toolName}"` },
        };
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: callRes.content,
          isError: Boolean(callRes.isError),
        },
      };
    }

    if (!hasId) return null;
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return {
    config: cfg,
    listTools,
    callTool,
    handleJsonRpc,
  };
}

// Ends the process groups it was told about when its input closes.
const COMMAND_GUARD = `trap '' TERM INT HUP
groups=' '
while read -r op group; do
  case $op in
    +) groups="$groups$group " ;;
    -) case $groups in *" $group "*) groups="\${groups%% $group *} \${groups#* $group }" ;; esac ;;
  esac
done
[ "$groups" != ' ' ] || exit 0
for group in $groups; do kill -s TERM -- "-$group" 2>/dev/null; done
sleep 1
for group in $groups; do kill -s KILL -- "-$group" 2>/dev/null; done`;

/**
 * A command runs in a process group of its own, so it does not end with this server. When a turn is stopped, the
 * program may kill this server with a signal that it cannot catch; the command would go on with nobody waiting for it.
 * A small shell outside this server's group sees its pipe close, however this server ends, and ends what still runs.
 */
function spawnThatEndsWithUs() {
  if (process.platform === 'win32') return spawn;
  let guard = null;
  const tell = (line) => {
    if (!guard) {
      guard = spawn('/bin/sh', ['-c', COMMAND_GUARD], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
      for (const part of [guard, guard.stdin]) part.on('error', () => {});
      guard.unref();
      guard.stdin.unref?.();
    }
    guard.stdin.write(`${line}\n`);
  };
  return (command, args, options) => {
    const child = spawn(command, args, options);
    if (options?.detached && child.pid) {
      tell(`+ ${child.pid}`);
      child.once('close', () => tell(`- ${child.pid}`));
    }
    return child;
  };
}

/**
 * Dual-framing stdio transport supporting both `Content-Length: N\r\n\r\n...`
 * and newline-delimited JSON (`{...}\n`). Replies match the client's framing.
 */
export function serveTesoloMcp({
  input = process.stdin,
  output = process.stdout,
  argv = process.argv.slice(2),
  env = process.env,
  overrides = {},
  spawnImpl = undefined,
} = {}) {
  const session = createTesoloMcpSession({ argv, env, overrides, spawnImpl });
  let buffer = Buffer.alloc(0);
  const pending = new Set();

  const writeResponse = (obj, framing) => {
    if (!obj) return;
    const json = JSON.stringify(obj);
    try {
      if (framing === 'content-length') {
        const byteLen = Buffer.byteLength(json, 'utf8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
      } else {
        output.write(`${json}\n`);
      }
    } catch {}
  };

  const dispatchPayload = (rawUtf8, framing) => {
    const trimmed = rawUtf8.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        framing,
      );
      return;
    }

    const task = (async () => {
      if (Array.isArray(parsed)) {
        const batchReplies = [];
        for (const item of parsed) {
          const reply = await session.handleJsonRpc(item);
          if (reply) batchReplies.push(reply);
        }
        if (batchReplies.length > 0) writeResponse(batchReplies, framing);
        return;
      }
      const reply = await session.handleJsonRpc(parsed);
      if (reply) writeResponse(reply, framing);
    })().finally(() => pending.delete(task));
    pending.add(task);
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      // Skip leading CR/LF whitespace between frames.
      let ws = 0;
      while (ws < buffer.length && (buffer[ws] === 0x0d || buffer[ws] === 0x0a || buffer[ws] === 0x20 || buffer[ws] === 0x09)) {
        ws += 1;
      }
      if (ws > 0) {
        // Only strip leading whitespace if buffer doesn't start mid-header.
        buffer = buffer.subarray(ws);
        if (buffer.length === 0) break;
      }

      const headPreview = buffer.subarray(0, Math.min(64, buffer.length)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        let sepIdx = buffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        const lfSepIdx = buffer.indexOf('\n\n');
        if (lfSepIdx >= 0 && (sepIdx < 0 || lfSepIdx < sepIdx)) {
          sepIdx = lfSepIdx;
          sepLen = 2;
        }
        if (sepIdx < 0) break; // Wait for complete header block.
        const headerStr = buffer.subarray(0, sepIdx).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number(m[1]);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLen) break; // Wait for complete body bytes.
        const bodyStr = buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLen);
        dispatchPayload(bodyStr, 'content-length');
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx < 0) break; // Wait for newline in NDJSON mode.
      const lineStr = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      dispatchPayload(lineStr, 'ndjson');
    }
  };

  const onData = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
    drainBuffer();
  };

  input.on('data', onData);
  const closed = new Promise((resolve) => {
    input.once('end', () => {
      if (buffer.length > 0) {
        const rest = buffer.toString('utf8').trim();
        buffer = Buffer.alloc(0);
        if (rest.startsWith('{') || rest.startsWith('[')) {
          dispatchPayload(rest, 'ndjson');
        }
      }
      resolve();
    });
    input.once('close', resolve);
  });

  return closed.then(() => Promise.allSettled([...pending]));
}

if (process.argv[1] && (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})()) {
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => process.exit(0));
  }
  // The program that started this server was killed when its end of the pipe closes and this process gets another parent.
  const parent = process.ppid;
  process.stdin.once('close', () => {
    setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 100).unref();
  });
  serveTesoloMcp({ spawnImpl: spawnThatEndsWithUs() }).then(() => {
    process.exit(0);
  });
}
