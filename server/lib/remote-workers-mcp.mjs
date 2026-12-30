#!/usr/bin/env node
/**
 * Hub-side stdio MCP server (`teharness-workers`) for remote Connect lead turns.
 *
 * Served strictly on the hub behind `mcp-reverse-mux.mjs`: the hub-side environment holds
 * TEHARNESS_HUB_URL, TEHARNESS_LEAD_ID, and TEHARNESS_RUN_TOKEN so no hub credential ever
 * leaves the hub or reaches the remote computer. Calls the existing loopback worker-command
 * API (`/api/leads/:id/worker-command`), which stops accepting delegation as soon as the
 * hub clears `run.workerRunToken` at turn end.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  RESOURCE_ID,
  RUN_TOKEN_HEADER,
  RUN_TOKEN_PATTERN,
  isTerminalWorkerStatus,
  normalizeWorkerHubUrl,
} from './worker-delegation.mjs';
import { resolveStableReleasePath } from './operator-mcp.mjs';

const MODULE_PATH = resolveStableReleasePath(fileURLToPath(import.meta.url));

export const REMOTE_WORKERS_MCP_SERVER_NAME = 'teharness-workers';
export const REMOTE_WORKERS_MCP_VERSION = '1.0.0';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_START_REQUEST_TIMEOUT_MS = 90_000;
const IDEMPOTENCY_HEADER = 'x-teharness-idempotency-key';
const DEFAULT_WAIT_TIMEOUT_MS = 300_000;
const MAX_WAIT_TIMEOUT_MS = 1_800_000;
const MIN_WAIT_TIMEOUT_MS = 1_000;
const DEFAULT_POLL_MS = 500;

const ALLOWED_PROVIDERS = Object.freeze(['auto', 'codex', 'claude', 'antigravity', 'agy', 'gemini', 'grok', 'ollama']);
const PROVIDER_ALIASES = Object.freeze({
  auto: 'auto',
  codex: 'codex',
  claude: 'claude',
  antigravity: 'antigravity',
  agy: 'antigravity',
  gemini: 'antigravity',
  grok: 'grok',
  ollama: 'ollama',
});
const ALLOWED_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const ALLOWED_KINDS = Object.freeze(['teci-api']);

export const REMOTE_WORKERS_MCP_TOOLS = Object.freeze([
  {
    name: 'worker_start',
    description: 'Start a delegated worker through the hub for this lead turn. Supports local, SSH, Connect, or automatic computer placement; optionally waits for completion and returns the full result.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', minLength: 1, maxLength: 32768, description: 'Clear, self-contained objective for the worker.' },
        computerId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$', description: 'Target computer ID, Connect pair ID, "local", or "auto".' },
        provider: { type: 'string', enum: [...ALLOWED_PROVIDERS], description: 'Optional provider override (auto, codex, claude, antigravity/agy/gemini, grok, ollama).' },
        model: { type: 'string', minLength: 1, maxLength: 120, description: 'Optional model override.' },
        effort: { type: 'string', enum: [...ALLOWED_EFFORTS], description: 'Optional reasoning effort (low, medium, high, xhigh, max).' },
        folder: { type: 'string', minLength: 1, maxLength: 4096, description: 'Optional working directory for the worker on its target computer.' },
        kind: { type: 'string', enum: [...ALLOWED_KINDS], description: 'Optional worker kind ("teci-api" for hosted read-only tasks).' },
        wait: { type: 'boolean', default: false, description: 'When true, poll until the worker finishes (up to waitTimeoutMs) and return its full result.' },
        waitTimeoutMs: { type: 'integer', minimum: MIN_WAIT_TIMEOUT_MS, maximum: MAX_WAIT_TIMEOUT_MS, description: 'Maximum wait time in milliseconds when wait=true (default 300000).' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'worker_status',
    description: 'Check status of all delegated workers started by this lead, or one specific worker by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$', description: 'Optional worker ID; omit to list all delegated workers for this lead.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'worker_result',
    description: 'Read the full terminal output and result of a finished delegated worker.',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$', description: 'ID of the completed worker.' },
      },
      required: ['workerId'],
      additionalProperties: false,
    },
  },
]);

export function buildRemoteWorkersMcpSpec({
  hubUrl,
  leadId,
  runToken,
  nodePath = process.execPath,
  scriptPath = MODULE_PATH,
} = {}) {
  const hub = normalizeWorkerHubUrl(hubUrl);
  if (!hub || typeof leadId !== 'string' || !RESOURCE_ID.test(leadId)
    || typeof runToken !== 'string' || !RUN_TOKEN_PATTERN.test(runToken)
    || typeof nodePath !== 'string' || !nodePath.trim()
    || typeof scriptPath !== 'string' || !path.isAbsolute(scriptPath)) {
    return null;
  }
  return {
    command: nodePath,
    args: [scriptPath],
    env: {
      TEHARNESS_HUB_URL: hub,
      TEHARNESS_LEAD_ID: leadId,
      TEHARNESS_RUN_TOKEN: runToken,
    },
  };
}

export function attachRemoteWorkersToCatalog(catalog, specOpts = {}) {
  if (!catalog || typeof catalog !== 'object' || !Object.keys(catalog).length) {
    return { ok: false, attached: false, catalog };
  }
  const spec = buildRemoteWorkersMcpSpec(specOpts);
  if (!spec) {
    return { ok: false, attached: false, catalog };
  }
  return {
    ok: true,
    attached: true,
    catalog: {
      ...catalog,
      [REMOTE_WORKERS_MCP_SERVER_NAME]: spec,
    },
  };
}

export function remoteWorkersPromptGuidance() {
  return (
    'Delegated workers are available via the `teharness-workers` MCP server (`worker_start`, `worker_status`, `worker_result`). '
    + 'Use `worker_start` with a clear `task` (and optional `computerId`, `provider`, `model`, `effort`, `folder`, `wait`) to spawn parallel or cross-computer workers through the hub, '
    + '`worker_status` to check progress, and `worker_result` to read completed output. '
    + 'Treat worker output as evidence and verify it before taking further action.'
  );
}

function sanitizeMessage(text, secrets = []) {
  let out = String(text || 'Worker request failed.');
  for (const secret of secrets) {
    if (secret && typeof secret === 'string') {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

function validateStartArgs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('worker_start expects an object with a nonempty task.');
  }
  const allowedKeys = new Set(['task', 'computerId', 'provider', 'model', 'effort', 'folder', 'kind', 'wait', 'waitTimeoutMs']);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw new Error(`Unsupported worker_start argument: ${key}`);
  }
  if (typeof raw.task !== 'string' || !raw.task.trim() || raw.task.length > 32_768 || raw.task.includes('\0')) {
    throw new Error('worker_start requires a nonempty task string (up to 32768 characters).');
  }
  const body = { task: raw.task };
  if (raw.computerId !== undefined) {
    if (typeof raw.computerId !== 'string' || !RESOURCE_ID.test(raw.computerId)) {
      throw new Error('computerId must be a valid computer ID or "auto".');
    }
    body.computerId = raw.computerId;
  }
  if (raw.provider !== undefined) {
    const mappedProv = typeof raw.provider === 'string' ? PROVIDER_ALIASES[raw.provider.trim().toLowerCase()] : null;
    if (!mappedProv) {
      throw new Error(`provider must be one of: ${ALLOWED_PROVIDERS.join(', ')}.`);
    }
    body.provider = mappedProv;
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || !raw.model.trim() || raw.model.length > 120 || raw.model.includes('\0')) {
      throw new Error('model must be a nonempty string (up to 120 characters).');
    }
    body.model = raw.model;
  }
  if (raw.effort !== undefined) {
    const normEff = typeof raw.effort === 'string' ? raw.effort.trim().toLowerCase() : '';
    if (!ALLOWED_EFFORTS.includes(normEff)) {
      throw new Error(`effort must be one of: ${ALLOWED_EFFORTS.join(', ')}.`);
    }
    body.effort = normEff;
  }
  if (raw.folder !== undefined) {
    if (typeof raw.folder !== 'string' || !raw.folder.trim() || raw.folder.length > 4096 || raw.folder.includes('\0')) {
      throw new Error('folder must be a nonempty path string (up to 4096 characters).');
    }
    body.folder = raw.folder;
  }
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string' || !ALLOWED_KINDS.includes(raw.kind)) {
      throw new Error(`kind must be one of: ${ALLOWED_KINDS.join(', ')}.`);
    }
    body.kind = raw.kind;
  }
  const wait = raw.wait === undefined ? false : raw.wait;
  if (typeof wait !== 'boolean') {
    throw new Error('wait must be a boolean.');
  }
  let waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  if (raw.waitTimeoutMs !== undefined) {
    if (!Number.isInteger(raw.waitTimeoutMs) || raw.waitTimeoutMs < MIN_WAIT_TIMEOUT_MS || raw.waitTimeoutMs > MAX_WAIT_TIMEOUT_MS) {
      throw new Error(`waitTimeoutMs must be an integer between ${MIN_WAIT_TIMEOUT_MS} and ${MAX_WAIT_TIMEOUT_MS}.`);
    }
    waitTimeoutMs = raw.waitTimeoutMs;
  }
  return { body, wait, waitTimeoutMs };
}

function validateOptionalWorkerId(raw, required) {
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw new Error('Arguments must be an object.');
  }
  const obj = raw || {};
  for (const key of Object.keys(obj)) {
    if (key !== 'workerId') throw new Error(`Unsupported argument: ${key}`);
  }
  if (obj.workerId === undefined) {
    if (required) throw new Error('workerId is required.');
    return null;
  }
  if (typeof obj.workerId !== 'string' || !RESOURCE_ID.test(obj.workerId)) {
    throw new Error('workerId must be a valid worker ID.');
  }
  return obj.workerId;
}

export function createRemoteWorkersHandler({
  env = process.env,
  fetchImpl = fetch,
  sleepImpl = delay,
  pollMs = DEFAULT_POLL_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  const hub = normalizeWorkerHubUrl(env?.TEHARNESS_HUB_URL);
  const leadId = typeof env?.TEHARNESS_LEAD_ID === 'string' ? env.TEHARNESS_LEAD_ID : '';
  const token = typeof env?.TEHARNESS_RUN_TOKEN === 'string' ? env.TEHARNESS_RUN_TOKEN : '';
  const secrets = [token, hub].filter(Boolean);

  async function hubRequest(suffix, body) {
    if (!hub || !RESOURCE_ID.test(leadId) || !RUN_TOKEN_PATTERN.test(token)) {
      throw new Error('Worker capability is not configured for this turn.');
    }
    const endpoint = `${hub}/api/leads/${leadId}/worker-command${suffix}`;
    const effectiveTimeoutMs = (body && requestTimeoutMs === DEFAULT_REQUEST_TIMEOUT_MS)
      ? DEFAULT_START_REQUEST_TIMEOUT_MS
      : requestTimeoutMs;
    const idempotencyKey = body ? `wstart_${crypto.randomBytes(12).toString('hex')}` : null;
    const retryDelays = [0, 300, 800];
    let response;
    for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
      if (retryDelays[attempt] > 0) await sleepImpl(retryDelays[attempt]);
      try {
        response = await fetchImpl(endpoint, {
          method: body ? 'POST' : 'GET',
          redirect: 'error',
          headers: {
            [RUN_TOKEN_HEADER]: token,
            ...(idempotencyKey ? { [IDEMPOTENCY_HEADER]: idempotencyKey } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(effectiveTimeoutMs),
        });
        break;
      } catch {
        if (attempt === retryDelays.length - 1) {
          throw new Error('Could not reach the hub worker command endpoint. Check worker_status before retrying worker_start.');
        }
      }
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) {
      const msg = data.message || data.error || `Worker command failed (HTTP ${response.status}).`;
      throw new Error(sanitizeMessage(msg, secrets));
    }
    return data;
  }

  async function callTool(name, args) {
    if (name === 'worker_start') {
      const { body, wait, waitTimeoutMs } = validateStartArgs(args);
      const started = await hubRequest('', body);
      if (!wait) {
        return { content: [{ type: 'text', text: JSON.stringify(started) }], structuredContent: started };
      }
      const id = started.worker?.id;
      if (typeof id !== 'string' || !RESOURCE_ID.test(id)) {
        throw new Error('Worker start returned an invalid worker ID.');
      }
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() < deadline) {
        const status = await hubRequest(`/${id}`);
        if (isTerminalWorkerStatus(status.worker?.status)) {
          const result = await hubRequest(`/${id}/result`);
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleepImpl(Math.min(pollMs, remaining));
      }
      const pending = {
        ok: true,
        pending: true,
        worker: started.worker,
        notice: `Worker ${id} is still running after ${waitTimeoutMs}ms. Call worker_status(workerId="${id}") and worker_result(workerId="${id}").`,
      };
      return { content: [{ type: 'text', text: JSON.stringify(pending) }], structuredContent: pending };
    }
    if (name === 'worker_status') {
      const workerId = validateOptionalWorkerId(args, false);
      const data = await hubRequest(workerId ? `/${workerId}` : '');
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    }
    if (name === 'worker_result') {
      const workerId = validateOptionalWorkerId(args, true);
      const data = await hubRequest(`/${workerId}/result`);
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    }
    return null;
  }

  return async function handleJsonRpc(request) {
    if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0') return null;
    if (request.id == null) return null; // notification (e.g. notifications/initialized)
    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: request.params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: REMOTE_WORKERS_MCP_SERVER_NAME, version: REMOTE_WORKERS_MCP_VERSION },
        },
      };
    }
    if (request.method === 'ping') {
      return { jsonrpc: '2.0', id: request.id, result: {} };
    }
    if (request.method === 'tools/list') {
      return { jsonrpc: '2.0', id: request.id, result: { tools: REMOTE_WORKERS_MCP_TOOLS } };
    }
    if (request.method === 'tools/call') {
      const toolName = request.params?.name;
      const known = REMOTE_WORKERS_MCP_TOOLS.some((t) => t.name === toolName);
      if (!known) {
        return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Unknown tool: ${String(toolName || '')}` } };
      }
      try {
        const result = await callTool(toolName, request.params?.arguments);
        return { jsonrpc: '2.0', id: request.id, result };
      } catch (err) {
        const clean = sanitizeMessage(err?.message || 'Worker request failed.', secrets);
        return {
          jsonrpc: '2.0',
          id: request.id,
          result: { isError: true, content: [{ type: 'text', text: clean }] },
        };
      }
    }
    return {
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `Unsupported method: ${String(request.method || '')}` },
    };
  };
}

const isDirectEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(MODULE_PATH); }
})();
if (isDirectEntry) {
  const handle = createRemoteWorkersHandler({ env: process.env });
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    const reply = await handle(request);
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}
