#!/usr/bin/env node
// `workstations` MCP server for TEHarness leads that run on another computer (ToolsEnabled Connect).
//
// The hub starts this server ON THE HUB through the reverse-MCP mux that already carries Knowledge to a remote turn,
// so the remote agent gets no new listener, no shell on the hub and no credential. Every tool call goes to the hub's
// existing loopback worker command with the turn's own run token, so the hub applies the same placement checks as
// any Connect worker (designated workstations of the lead's workspace only; viewer-only computers refused)
// and records each step in the lead's history. The token dies with the turn.
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';

import {
  RESOURCE_ID, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN, isTerminalWorkerStatus, normalizeWorkerHubUrl,
} from '../server/lib/worker-delegation.mjs';
import { REACH_ROSTER_ENV, resolveReachTarget, runCommandObjective } from '../server/lib/workstation-reach.mjs';

const WAIT_MS = Number(process.env.TEHARNESS_REACH_WAIT_MS) > 0 ? Number(process.env.TEHARNESS_REACH_WAIT_MS) : 50_000;
const OUTPUT_LIMIT = 24_000;

const hub = normalizeWorkerHubUrl(process.env.TEHARNESS_HUB_URL);
const leadId = process.env.TEHARNESS_LEAD_ID || '';
const token = process.env.TEHARNESS_RUN_TOKEN || '';
let roster = [];
try {
  const parsed = JSON.parse(process.env[REACH_ROSTER_ENV] || '[]');
  if (Array.isArray(parsed)) roster = parsed.filter((row) => row && typeof row.id === 'string' && typeof row.name === 'string');
} catch {}

const TOOLS = [
  {
    name: 'workstations_list',
    description: 'List the designated workstations of this workspace that this lead can act on (name, id, OS, work folder, online).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'workstation_run',
    description: 'Run one shell command in another workstation\'s work folder (Windows: cmd; Linux/macOS: POSIX shell) and return its exit code and output. Use the hub computer for the hub\'s npm configuration, files or browser.',
    inputSchema: {
      type: 'object',
      properties: { computer: { type: 'string', description: 'Workstation name or id from workstations_list' }, command: { type: 'string' } },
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

async function request(suffix, body, timeoutMs = 20_000) {
  if (!hub || !RESOURCE_ID.test(leadId) || !RUN_TOKEN_PATTERN.test(token)) {
    throw new Error('This lead turn has no reach token (the turn ended or the hub did not attach reach).');
  }
  let response;
  try {
    response = await fetch(`${hub}/api/leads/${leadId}/worker-command${suffix}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: { [RUN_TOKEN_HEADER]: token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error('Could not reach the TEHarness hub worker command.');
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

async function callTool(name, args = {}) {
  if (name === 'workstations_list') return { ok: true, text: rosterText() };
  if (name === 'workstation_run') {
    const target = resolveReachTarget(args.computer, roster);
    const command = String(args.command || '').trim();
    if (!command) throw new Error('command is required.');
    return startStep(args.computer, runCommandObjective({ command, folder: target?.folder, platform: target?.platform }), 'auto');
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
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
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
  }
});
rl.on('close', () => process.exit(0));
