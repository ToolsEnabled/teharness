#!/usr/bin/env node
// `workstations` MCP server for TEHarness leads that run on another computer (ToolsEnabled Connect).
//
// The hub starts this server ON THE HUB through the reverse-MCP mux that already carries Knowledge to a remote turn,
// so the remote agent gets no new listener, no shell on the hub and no credential. Every tool call goes to the hub's
// existing loopback worker command with the turn's own run token, so the hub applies the same placement checks as
// any Connect worker (designated workstations of the lead's workspace only; viewer-only computers refused)
// and records each step in the lead's history. The token dies with the turn.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';

import {
  RESOURCE_ID, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN, isTerminalWorkerStatus, normalizeWorkerHubUrl,
} from '../server/lib/worker-delegation.mjs';
import { REACH_ROSTER_ENV, resolveReachTarget, runCommandObjective } from '../server/lib/workstation-reach.mjs';

const WAIT_MS = Number(process.env.TEHARNESS_REACH_WAIT_MS) > 0 ? Number(process.env.TEHARNESS_REACH_WAIT_MS) : 90_000;
const START_TIMEOUT_MS = Number(process.env.TEHARNESS_REACH_START_TIMEOUT_MS) > 0
  ? Number(process.env.TEHARNESS_REACH_START_TIMEOUT_MS)
  : 90_000;
const POLL_TIMEOUT_MS = Number(process.env.TEHARNESS_REACH_POLL_TIMEOUT_MS) > 0
  ? Number(process.env.TEHARNESS_REACH_POLL_TIMEOUT_MS)
  : 30_000;
const OUTPUT_LIMIT = 24_000;
const IDEMPOTENCY_HEADER = 'x-teharness-idempotency-key';

const hub = normalizeWorkerHubUrl(process.env.TEHARNESS_HUB_URL);
const leadId = process.env.TEHARNESS_LEAD_ID || '';
// The reach token is minted once per hub process and the hub re-mints it on
// restart, but this server process may outlive the hub. Re-read the current
// token from the per-turn MCP catalog file on every call so a surviving
// process never presents a stale token; fall back to the startup env. The
// process is pinned to its own catalog file (TEHARNESS_MCP_CATALOG_SUFFIX,
// 'act' or 'read') so a READ process never adopts an ACT token and a worker
// process (no suffix) never adopts a lead token.
function currentRunToken() {
  const dir = process.env.TEHARNESS_MCP_CATALOG_DIR;
  const suffix = process.env.TEHARNESS_MCP_CATALOG_SUFFIX;
  if (dir && leadId && (suffix === 'act' || suffix === 'read')) {
    try {
      const cat = JSON.parse(fs.readFileSync(path.join(dir, `${leadId}-${suffix}.json`), 'utf8'));
      // The hub writes the catalog as { mcpServers: ... }; accept the legacy
      // { servers: ... } envelope too.
      const fresh = cat?.mcpServers?.workstations?.env?.TEHARNESS_RUN_TOKEN
        || cat?.servers?.workstations?.env?.TEHARNESS_RUN_TOKEN;
      if (typeof fresh === 'string' && fresh) return fresh;
    } catch {}
  }
  return process.env.TEHARNESS_RUN_TOKEN || '';
}
const token = currentRunToken();
let roster = [];
try {
  const parsed = JSON.parse(process.env[REACH_ROSTER_ENV] || '[]');
  if (Array.isArray(parsed)) roster = parsed.filter((row) => row && typeof row.id === 'string' && typeof row.name === 'string');
} catch {}

import { formatDirectExecOutput } from '../server/lib/workstation-exec.mjs';

const TOOLS = [
  {
    name: 'workstations_list',
    description: 'List the designated workstations of this workspace that this lead can act on (name, id, OS, work folder, online).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'workstation_run',
    description: 'Run one shell command directly in another workstation\'s work folder in 0 LLM tokens (no AI worker spawned; Windows: cmd; Linux/macOS: POSIX shell) and return its exact exit code, stdout, and stderr. Use workstation_task only when you need a full AI agent.',
    inputSchema: {
      type: 'object',
      properties: {
        computer: { type: 'string', description: 'Workstation name or id from workstations_list' },
        command: { type: 'string', description: 'Exact shell command to execute directly' },
        cwd: { type: 'string', description: 'Optional working directory on the target workstation (inside its workspace folder)' },
        timeoutSec: { type: 'number', description: 'Optional command timeout in seconds (1-300, default 120)' },
      },
      required: ['computer', 'command'], additionalProperties: false,
    },
  },
  {
    name: 'workstation_task',
    description: 'Do a step on another workstation with a full agent there (read or write files in its work folder, install, open a browser there) and return the result.',
    inputSchema: {
      type: 'object',
      properties: {
        computer: { type: 'string', description: 'Workstation name or id from workstations_list' },
        task: { type: 'string' },
        provider: { type: 'string', enum: ['auto', 'codex', 'claude', 'antigravity', 'agy', 'gemini', 'grok'] },
      },
      required: ['computer', 'task'], additionalProperties: false,
    },
  },
  {
    name: 'workstation_status',
    description: 'Wait for a step that was still running and return its result.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
];

function rosterText() {
  if (!roster.length) return 'No designated workstations are listed for this lead.';
  return roster.map((row) => `- ${row.name} (id ${row.id}; ${row.platform || 'unknown OS'}; folder ${row.folder || 'not set'}; ${row.online ? 'online' : (row.status || 'offline')}${row.hub ? '; hub computer' : ''})`).join('\n');
}

async function request(suffix, body, timeoutMs = body ? START_TIMEOUT_MS : POLL_TIMEOUT_MS) {
  const freshToken = currentRunToken();
  if (!hub || !RESOURCE_ID.test(leadId) || !RUN_TOKEN_PATTERN.test(freshToken)) {
    throw new Error('This lead turn has no reach token (the turn ended or the hub did not attach reach).');
  }
  const idempotencyKey = body ? `reach_${crypto.randomBytes(12).toString('hex')}` : null;
  const retryDelays = [0, 350, 900, 1800];
  let response = null;
  for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
    if (retryDelays[attempt] > 0) await delay(retryDelays[attempt]);
    try {
      response = await fetch(`${hub}/api/leads/${leadId}/worker-command${suffix}`, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          [RUN_TOKEN_HEADER]: freshToken,
          'x-teharness-reach': '1',
          ...(idempotencyKey ? { [IDEMPOTENCY_HEADER]: idempotencyKey } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch {
      if (attempt === retryDelays.length - 1) {
        throw new Error('Could not reach the TEHarness hub worker command.');
      }
    }
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true) throw new Error(data.message || data.error || `Hub refused the step (HTTP ${response.status}).`);
  return data;
}

function resultText(worker, target) {
  const out = [worker.error, worker.output].filter(Boolean).join('\n').trim();
  const clipped = out.length > OUTPUT_LIMIT ? `${out.slice(0, OUTPUT_LIMIT)}\n[truncated; full output: teharness worker result ${worker.id}]` : out;
  return `${target ? `${target} ` : ''}step ${worker.id} ${worker.status}:\n${clipped || '(no output recorded)'}`;
}

async function waitFor(id, label) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const status = await request(`/${id}`);
    if (isTerminalWorkerStatus(status.worker.status)) {
      const full = await request(`/${id}/result?consumed=1`);
      return { done: true, ok: full.worker.status === 'done', text: resultText(full.worker, label) };
    }
    await delay(500);
  }
  return { done: false, ok: true, text: `${label ? `${label} ` : ''}step ${id} is still running. Call workstation_status {"id":"${id}"} to wait for its result.` };
}

async function startStep(computerRef, task, provider) {
  const target = resolveReachTarget(computerRef, roster);
  if (!target) {
    throw new Error(`"${computerRef}" is not a designated workstation of this workspace. Designated workstations:\n${rosterText()}`);
  }
  const body = { task, computerId: target.id };
  const normProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const mappedProvider = (normProvider === 'agy' || normProvider === 'gemini') ? 'antigravity' : normProvider;
  if (mappedProvider && mappedProvider !== 'auto') body.provider = mappedProvider;
  const started = await request('', body);
  const id = started.worker?.id;
  if (!RESOURCE_ID.test(id || '')) throw new Error('The hub returned no step id.');
  return waitFor(id, target.name);
}

async function runDirectExec(computerRef, command, { folder, timeoutSec } = {}) {
  const freshToken = currentRunToken();
  if (!hub || !RESOURCE_ID.test(leadId) || !RUN_TOKEN_PATTERN.test(freshToken)) {
    throw new Error('This lead turn has no reach token (the turn ended or the hub did not attach reach).');
  }
  const target = resolveReachTarget(computerRef, roster);
  if (!target) {
    throw new Error(`"${computerRef}" is not a designated workstation of this workspace. Designated workstations:\n${rosterText()}`);
  }
  const reqTimeoutSec = Number.isFinite(Number(timeoutSec)) ? Math.min(300, Math.max(1, Math.round(Number(timeoutSec)))) : 120;
  const payload = {
    computerId: target.id,
    command,
    ...(typeof folder === 'string' && folder.trim() ? { folder: folder.trim() } : {}),
    timeoutSec: reqTimeoutSec,
  };
  let response;
  try {
    response = await fetch(`${hub}/api/leads/${leadId}/workstation-exec`, {
      method: 'POST',
      redirect: 'error',
      headers: { [RUN_TOKEN_HEADER]: freshToken, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout((reqTimeoutSec + 15) * 1000),
    });
  } catch {
    throw new Error('Could not reach the TEHarness hub direct exec endpoint.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true) {
    throw new Error(data.message || data.error || `Hub refused direct exec (HTTP ${response.status}).`);
  }
  return { ok: true, text: formatDirectExecOutput(data.exec) };
}

async function callTool(name, args = {}) {
  if (name === 'workstations_list') return { ok: true, text: rosterText() };
  if (name === 'workstation_run') {
    const command = String(args.command || '').trim();
    if (!command) throw new Error('command is required.');
    return runDirectExec(args.computer, command, { folder: args.cwd, timeoutSec: args.timeoutSec });
  }
  if (name === 'workstation_task') {
    const task = String(args.task || '').trim();
    if (!task) throw new Error('task is required.');
    return startStep(args.computer, task, args.provider);
  }
  if (name === 'workstation_status') {
    if (!RESOURCE_ID.test(String(args.id || ''))) throw new Error('id must be a step id returned by this server.');
    return waitFor(String(args.id), '');
  }
  throw new Error(`Unknown tool ${name}.`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin });
let inFlight = 0;
let stdinClosed = false;
const maybeExit = () => { if (stdinClosed && inFlight === 0) process.exit(0); };
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  inFlight += 1;
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'teharness-workstations', version: '1.0.0' },
      } });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      let result;
      try {
        const out = await callTool(params?.name, params?.arguments || {});
        result = { content: [{ type: 'text', text: out.text }], isError: !out.ok };
      } catch (err) {
        result = { content: [{ type: 'text', text: String(err?.message || err) }], isError: true };
      }
      send({ jsonrpc: '2.0', id, result });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } });
  } finally {
    inFlight -= 1;
    maybeExit();
  }
});
rl.on('close', () => { stdinClosed = true; maybeExit(); });
