/**
 * mcp-tool-client.mjs — Zero-dependency Node ESM stdio JSON-RPC 2.0 MCP client for TEHarness.
 *
 * Consumes `operatorMcp({ mcpConfigFile, env })` directly (automatically honoring
 * `isExcludedOperatorServer` and `TEHARNESS_EXCLUDED_MCPS`), lazily starts configured stdio
 * MCP servers on demand (`initialize` + `notifications/initialized` + `tools/list`),
 * caches tool descriptors, enforces bounded per-call timeouts and AbortSignal, and
 * cleanly tears down all spawned child process trees on `close()`.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isExcludedOperatorServer, operatorMcp } from './operator-mcp.mjs';
import { spawnLocalCommand } from './local-command.mjs';
import { killTree, scrubSecrets, scrubWorkerRunTokens } from './safety-guard.mjs';
import { argumentsBySchema } from './tool-arguments.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_INIT_TIMEOUT_MS = 25_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_CALL_TIMEOUT_MS = 120_000;
const MIN_CALL_TIMEOUT_MS = 500;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_OUTPUT_CHARS = 24_000;
const MAX_LIST_PAGES = 10;

const CONTENT_HEADER_RE = /^(?:content-length|content-type)\s*:/i;
const CONTENT_LENGTH_RE = /^content-length\s*:\s*(\d+)\s*$/im;

/**
 * Parses both standard MCP newline-delimited JSON-RPC 2.0 frames AND LSP-style
 * `Content-Length: N\r\n\r\n<payload>` frames from a binary stdout stream.
 */
export function createJsonRpcStreamParser({ onMessage, maxFrameBytes = MAX_FRAME_BYTES } = {}) {
  let buf = Buffer.alloc(0);

  const emitRawJson = (text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    if (trimmed[0] !== '{' && trimmed[0] !== '[') return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        onMessage?.(parsed);
      }
    } catch {
      // Ignore non-JSON diagnostic stdout lines cleanly.
    }
  };

  return {
    push(chunk) {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (!piece.length) return;
      buf = buf.length ? Buffer.concat([buf, piece]) : piece;

      while (buf.length > 0) {
        // Trim leading blank CR/LF bytes between frames.
        let offset = 0;
        while (offset < buf.length && (buf[offset] === 0x0a || buf[offset] === 0x0d)) {
          offset += 1;
        }
        if (offset > 0) {
          buf = buf.subarray(offset);
          if (!buf.length) break;
        }

        // Probe prefix to see if this frame uses Content-Length headers.
        const probe = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii');
        if (CONTENT_HEADER_RE.test(probe)) {
          let sepIdx = buf.indexOf('\r\n\r\n');
          let sepLen = 4;
          if (sepIdx < 0) {
            sepIdx = buf.indexOf('\n\n');
            sepLen = 2;
          }
          if (sepIdx < 0) {
            if (buf.length > MAX_HEADER_BYTES) {
              buf = Buffer.alloc(0);
            }
            break;
          }
          const headerText = buf.subarray(0, sepIdx).toString('ascii');
          const match = CONTENT_LENGTH_RE.exec(headerText);
          if (!match) {
            // Malformed header block; discard through header separator.
            buf = buf.subarray(sepIdx + sepLen);
            continue;
          }
          const contentLength = Number(match[1]);
          if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxFrameBytes) {
            buf = buf.subarray(sepIdx + sepLen);
            continue;
          }
          const bodyStart = sepIdx + sepLen;
          if (buf.length < bodyStart + contentLength) {
            break;
          }
          const bodyText = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
          buf = buf.subarray(bodyStart + contentLength);
          emitRawJson(bodyText);
          continue;
        }

        const nlIdx = buf.indexOf(0x0a);
        if (nlIdx < 0) {
          if (buf.length > maxFrameBytes) {
            buf = Buffer.alloc(0);
          }
          break;
        }
        const line = buf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
        buf = buf.subarray(nlIdx + 1);
        emitRawJson(line);
      }
    },

    flush() {
      if (!buf.length) return;
      const tail = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      emitRawJson(tail);
    },
  };
}

function truncateText(text, maxChars = MAX_OUTPUT_CHARS) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const omitted = s.length - maxChars;
  return `${s.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function compactSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  try {
    const raw = JSON.stringify(schema);
    if (raw.length <= 2000) return schema;
  } catch {
    return { type: 'object', properties: {} };
  }
  // Keep top-level property names, types, and required list compactly when schemas are very large.
  const props = {};
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    for (const [k, v] of Object.entries(schema.properties)) {
      if (!v || typeof v !== 'object') continue;
      props[k] = {
        ...(typeof v.type === 'string' ? { type: v.type } : {}),
        ...(Array.isArray(v.enum) ? { enum: v.enum.slice(0, 16) } : {}),
        ...(typeof v.description === 'string' ? { description: v.description.slice(0, 140) } : {}),
      };
    }
  }
  return {
    type: typeof schema.type === 'string' ? schema.type : 'object',
    properties: props,
    ...(Array.isArray(schema.required) ? { required: schema.required } : {}),
  };
}

export function formatMcpCallResult(result, { maxChars = MAX_OUTPUT_CHARS } = {}) {
  if (!result || typeof result !== 'object') {
    return truncateText(scrubWorkerRunTokens(String(result ?? '')), maxChars);
  }
  const parts = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'image') {
        parts.push(`[image: ${item.mimeType || 'application/octet-stream'}]`);
      } else if (item.type === 'audio') {
        parts.push(`[audio: ${item.mimeType || 'application/octet-stream'}]`);
      } else if (item.type === 'resource') {
        const res = item.resource || {};
        if (typeof res.text === 'string') {
          parts.push(res.uri ? `[resource ${res.uri}]\n${res.text}` : res.text);
        } else if (res.uri) {
          parts.push(`[resource ${res.uri}]`);
        }
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          parts.push(String(item));
        }
      }
    }
  }
  if (!parts.length && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent, null, 2));
    } catch {
      parts.push(String(result.structuredContent));
    }
  }
  if (!parts.length) {
    try {
      parts.push(JSON.stringify(result));
    } catch {
      parts.push('');
    }
  }
  return truncateText(scrubWorkerRunTokens(parts.join('\n')), maxChars);
}

function clampTimeout(ms, fallback = DEFAULT_CALL_TIMEOUT_MS) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_CALL_TIMEOUT_MS, Math.min(MAX_CALL_TIMEOUT_MS, Math.round(n)));
}

// Fleet knows each connection by a name and refuses a second one with the same name. Without one it uses the parent process, which
// is this server for every local model, so only one lead could reach Fleet at a time. Each connection gets its lead's id and a number.
const fleetNamesInUse = new Set();
export function fleetConnectionName(actor, configFile) {
  const lead = /^(lead-[0-9a-z]+)/i.exec(path.basename(String(configFile || '')))?.[1] || `pid-${process.pid}`;
  const base = `${actor || 'local'}-${lead}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 56);
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!fleetNamesInUse.has(name)) { fleetNamesInUse.add(name); return name; }
  }
}

export function createMcpToolClient({
  mcpConfigFile = null,
  excludeServers = null,
  tesolo = null,
  env = process.env,
  cwd = process.cwd(),
  spawnImpl = spawn,
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  defaultTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  protocolVersion = DEFAULT_PROTOCOL_VERSION,
} = {}) {
  const baseEnv = env && typeof env === 'object' ? env : process.env;
  const excludedSet = new Set(
    Array.isArray(excludeServers)
      ? excludeServers.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
      : [],
  );
  const resolved = operatorMcp({ mcpConfigFile: mcpConfigFile || undefined, env: baseEnv });
  const serverSpecs = new Map();
  if (resolved && Array.isArray(resolved.stdio)) {
    for (const entry of resolved.stdio) {
      if (entry && typeof entry.name === 'string' && entry.name && typeof entry.command === 'string') {
        if (excludedSet.has(entry.name.trim().toLowerCase())) continue;
        serverSpecs.set(entry.name, entry);
      }
    }
  }

  if (tesolo?.command && !serverSpecs.has('tesolo') && !excludedSet.has('tesolo') && !isExcludedOperatorServer('tesolo', baseEnv)) {
    serverSpecs.set('tesolo', tesolo);
  }
  const sessions = new Map();
  let closed = false;

  function resolveServerName(requested) {
    const raw = String(requested || '').trim();
    if (!raw) return null;
    if (serverSpecs.has(raw)) return raw;
    const lower = raw.toLowerCase();
    for (const name of serverSpecs.keys()) {
      if (name.toLowerCase() === lower) return name;
    }
    return null;
  }

  function terminateSession(name, reason = 'MCP server closed') {
    const session = sessions.get(name);
    if (!session) return;
    sessions.delete(name);
    session.closed = true;
    const err = new Error(reason);
    for (const waiter of session.pending.values()) {
      waiter.reject(err);
    }
    session.pending.clear();
    if (session.child) {
      try { session.child.stdin?.end(); } catch {}
      try { killTree(session.child, { graceMs: 300 }); } catch {}
      session.child = null;
    }
  }

  function sendNotification(session, method, params = {}) {
    if (!session.child || session.closed || !session.child.stdin?.writable || session.child.stdin.destroyed) {
      return;
    }
    try {
      session.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // Best-effort notification.
    }
  }

  function sendRequest(session, method, params = {}, { signal = null, timeoutMs = defaultTimeoutMs } = {}) {
    if (closed || session.closed || !session.child || !session.child.stdin?.writable || session.child.stdin.destroyed) {
      return Promise.reject(new Error(`MCP server "${session.name}" is not connected`));
    }
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('MCP call aborted'), { name: 'AbortError' }));
    }

    const id = session.nextId++;
    const effectiveTimeoutMs = clampTimeout(timeoutMs, defaultTimeoutMs);

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        session.pending.delete(id);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        finishReject(Object.assign(new Error(`MCP request "${method}" aborted`), { name: 'AbortError' }));
      };
      const timer = setTimeout(() => {
        finishReject(new Error(`MCP server "${session.name}" timed out after ${effectiveTimeoutMs}ms on ${method}`));
      }, effectiveTimeoutMs);
      timer.unref?.();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      session.pending.set(id, { resolve: finishResolve, reject: finishReject });
      try {
        session.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        finishReject(new Error(`Failed writing to MCP server "${session.name}": ${err?.message || err}`));
      }
    });
  }

  async function ensureConnected(serverName, { signal = null, timeoutMs = initTimeoutMs } = {}) {
    if (closed) throw new Error('MCP tool client is closed');
    const spec = serverSpecs.get(serverName);
    if (!spec) {
      throw new Error(`Unknown MCP server "${serverName}"`);
    }
    const existing = sessions.get(serverName);
    if (existing && !existing.closed) {
      if (existing.ready && existing.child && existing.child.exitCode === null && !existing.child.killed) {
        return existing;
      }
      if (existing.connectPromise) {
        return existing.connectPromise;
      }
    }

    const mergedEnv = spec === tesolo ? { ...spec.env } : { ...baseEnv, ...(spec.env || {}) };
    const session = {
      name: serverName,
      spec,
      child: null,
      ready: false,
      closed: false,
      nextId: 1,
      pending: new Map(),
      tools: [],
      stderrTail: '',
      connectPromise: null,
    };
    sessions.set(serverName, session);

    const startPromise = (async () => {
      let child;
      const args = Array.isArray(spec.args) ? spec.args : [];
      const fleetName = serverName === 'fleet' && args.includes('--attach') && !args.includes('--name') && !mergedEnv.FLEET_V2_ORCHESTRATOR_NAME
        ? fleetConnectionName(args[args.indexOf('--actor') + 1], mcpConfigFile || baseEnv.TEHARNESS_MCP_CONFIG) : null;
      if (fleetName) mergedEnv.FLEET_V2_ORCHESTRATOR_NAME = fleetName;
      try {
        child = spawnLocalCommand(spec.command, spec.args || [], {
          cwd,
          env: mergedEnv,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        }, spawnImpl);
      } catch (err) {
        fleetNamesInUse.delete(fleetName);
        terminateSession(serverName, `Could not launch MCP server "${serverName}": ${scrubSecrets(err?.message || String(err))}`);
        throw new Error(`Could not launch MCP server "${serverName}": ${scrubSecrets(err?.message || String(err))}`);
      }

      session.child = child;
      child.stdin?.on('error', () => {});

      const parser = createJsonRpcStreamParser({
        onMessage(msg) {
          if (!msg || typeof msg !== 'object') return;
          if (Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined) {
            const waiter = session.pending.get(msg.id);
            if (!waiter) return;
            if (msg.error) {
              const code = msg.error.code !== undefined ? ` (${msg.error.code})` : '';
              const message = scrubSecrets(String(msg.error.message || 'MCP JSON-RPC error'));
              waiter.reject(Object.assign(new Error(`MCP error${code}: ${message}`), {
                code: 'MCP_RPC_ERROR',
                rpcCode: msg.error.code,
              }));
            } else {
              waiter.resolve(msg.result);
            }
          }
        },
      });

      child.stdout?.on('data', (chunk) => {
        parser.push(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        session.stderrTail = (session.stderrTail + chunk.toString('utf8')).slice(-2048);
      });
      child.once('error', (err) => {
        if (!child.pid) fleetNamesInUse.delete(fleetName);
        terminateSession(serverName, `MCP server "${serverName}" process error: ${scrubSecrets(err?.message || String(err))}`);
      });
      child.once('close', (code) => {
        fleetNamesInUse.delete(fleetName);
        parser.flush();
        if (sessions.get(serverName) === session) {
          const tail = session.stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ');
          const detail = tail ? ` (${scrubSecrets(tail.slice(0, 240))})` : '';
          terminateSession(serverName, `MCP server "${serverName}" exited (code ${code ?? 'none'})${detail}`);
        }
      });

      const effectiveInitMs = clampTimeout(timeoutMs, initTimeoutMs);
      await sendRequest(session, 'initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'teharness', version: '1.0.0' },
      }, { signal, timeoutMs: effectiveInitMs });

      sendNotification(session, 'notifications/initialized', {});

      const discovered = [];
      let cursor = undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const listRes = await sendRequest(
          session,
          'tools/list',
          cursor ? { cursor } : {},
          { signal, timeoutMs: effectiveInitMs },
        );
        const rows = Array.isArray(listRes?.tools) ? listRes.tools : [];
        for (const tool of rows) {
          if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) continue;
          discovered.push({
            server: serverName,
            name: tool.name.trim(),
            description: typeof tool.description === 'string'
              ? tool.description.replace(/\s+/g, ' ').trim().slice(0, 260)
              : '',
            inputSchema: compactSchema(tool.inputSchema),
            ...(spec === tesolo ? { readOnly: tool.annotations?.readOnlyHint === true } : {}),
          });
        }
        if (typeof listRes?.nextCursor === 'string' && listRes.nextCursor && listRes.nextCursor !== cursor) {
          cursor = listRes.nextCursor;
        } else {
          break;
        }
      }

      session.tools = discovered;
      session.ready = true;
      session.connectPromise = null;
      return session;
    })().catch((err) => {
      if (sessions.get(serverName) === session) {
        terminateSession(serverName, err?.message || 'MCP startup failed');
      }
      throw err;
    });

    session.connectPromise = startPromise;
    return startPromise;
  }

  return {
    configFile: resolved?.file || null,

    listServers() {
      return [...serverSpecs.keys()];
    },

    async listTools({ server = null, query = '', limit = 40, offset = 0, readOnly = false, signal = null, timeoutMs = initTimeoutMs } = {}) {
      const availableServers = [...serverSpecs.keys()];
      if (availableServers.length === 0) {
        return { ok: true, servers: [], tools: [], total: 0, truncated: false, errors: [] };
      }

      let targetServers;
      if (server && String(server).trim()) {
        const resolvedName = resolveServerName(server);
        if (!resolvedName) {
          return {
            ok: false,
            error: `Unknown MCP server "${String(server).trim()}". Available servers: ${availableServers.join(', ')}`,
            servers: availableServers,
            tools: [],
            total: 0,
            truncated: false,
            errors: [],
          };
        }
        targetServers = [resolvedName];
      } else {
        targetServers = availableServers;
      }

      const settled = await Promise.allSettled(
        targetServers.map((name) => ensureConnected(name, { signal, timeoutMs })),
      );
      const allTools = [];
      const errors = [];
      for (let i = 0; i < targetServers.length; i += 1) {
        const name = targetServers[i];
        const outcome = settled[i];
        if (outcome.status === 'fulfilled') {
          allTools.push(...outcome.value.tools.filter((tool) => !readOnly || tool.readOnly !== false));
        } else {
          errors.push({
            server: name,
            error: scrubSecrets(String(outcome.reason?.message || outcome.reason || 'Failed to connect')),
          });
        }
      }

      const needle = String(query || '').trim().toLowerCase();
      const filtered = needle
        ? allTools.filter((t) =>
            t.server.toLowerCase().includes(needle)
            || t.name.toLowerCase().includes(needle)
            || t.description.toLowerCase().includes(needle))
        : allTools;

      const cap = Math.max(1, Math.min(200, Math.round(Number(limit) || 40)));
      const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
      const sliced = filtered.slice(start, start + cap);
      const more = start + sliced.length < filtered.length;
      return {
        ok: errors.length < targetServers.length || targetServers.length === 0,
        servers: availableServers,
        tools: sliced,
        total: filtered.length,
        truncated: more,
        ...(more ? { nextOffset: start + sliced.length } : {}),
        errors,
      };
    },

    async callTool({ server = null, name = '', args = {}, readOnly = false, signal = null, timeoutMs = defaultTimeoutMs } = {}) {
      const toolName = String(name || '').trim();
      const availableServers = [...serverSpecs.keys()];
      if (!toolName) {
        return {
          ok: false,
          isError: true,
          server: server || null,
          name: '',
          output: 'MCP call error: "name" is required.',
        };
      }
      if (availableServers.length === 0) {
        return {
          ok: false,
          isError: true,
          server: server || null,
          name: toolName,
          output: 'MCP call error: no MCP servers are configured for this turn.',
        };
      }

      let resolvedName = resolveServerName(server);
      if (!resolvedName && !server && availableServers.length === 1) {
        resolvedName = availableServers[0];
      }
      if (!resolvedName) {
        return {
          ok: false,
          isError: true,
          server: server || null,
          name: toolName,
          output: `MCP call error: unknown server "${String(server || '').trim()}". Available servers: ${availableServers.join(', ')}`,
        };
      }

      const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      try {
        const session = await ensureConnected(resolvedName, { signal, timeoutMs: Math.min(clampTimeout(timeoutMs, defaultTimeoutMs), initTimeoutMs) });
        let effectiveToolName = toolName;
        if (Array.isArray(session.tools) && session.tools.length > 0 && !session.tools.some((t) => t.name === effectiveToolName)) {
          const dotVariant = effectiveToolName.replace(/_/g, '.');
          const underVariant = effectiveToolName.replace(/\./g, '_');
          const matched = session.tools.find((t) => t.name === dotVariant || t.name === underVariant);
          if (matched) effectiveToolName = matched.name;
        }
        if (session.spec === tesolo && !session.tools.some((t) => t.name === effectiveToolName && (!readOnly || t.readOnly))) {
          return { ok: false, isError: true, server: resolvedName, name: effectiveToolName, output: 'This TESolo tool is unavailable in the current mode.' };
        }
        const result = await sendRequest(session, 'tools/call', {
          name: effectiveToolName,
          arguments: argumentsBySchema(safeArgs, session.tools?.find((t) => t.name === effectiveToolName)?.inputSchema),
        }, { signal, timeoutMs });
        const isError = Boolean(result?.isError);
        const output = formatMcpCallResult(result);
        return {
          ok: !isError,
          isError,
          server: resolvedName,
          name: effectiveToolName,
          output,
        };
      } catch (err) {
        const msg = scrubWorkerRunTokens(scrubSecrets(String(err?.message || err || 'MCP tool call failed')));
        return {
          ok: false,
          isError: true,
          aborted: err?.name === 'AbortError' || Boolean(signal?.aborted),
          server: resolvedName,
          name: toolName,
          output: `MCP tool call failed (${resolvedName}/${toolName}): ${msg}`,
        };
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const name of [...sessions.keys()]) {
        terminateSession(name, 'MCP tool client closed');
      }
    },
  };
}
