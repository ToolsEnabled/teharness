import { setTimeout as delay } from 'node:timers/promises';

import {
  RESOURCE_ID, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN, isTerminalWorkerStatus, normalizeWorkerHubUrl,
} from '../server/lib/worker-delegation.mjs';

const USAGE = `teharness worker start --task "<text>" [--computer <id>] [--teci-api] [--provider <p>] [--model <m>] [--effort <e>] [--folder <path>] [--wait]
teharness worker status [<id>]
teharness worker result <id>

--computer <id>  Use an authorized Connect pair, computer ID, or auto. Defaults to auto Fleet placement when Fleet is on (else local).
                 Connect workers use the providers advertised by the selected computer.`;

function parseStart(args) {
  const values = new Set(['task', 'computer', 'provider', 'model', 'effort', 'folder']);
  const body = {};
  let wait = false;
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : '';
    if (key === 'wait' && !wait) {
      wait = true;
      continue;
    }
    if (key === 'teci-api' && !Object.hasOwn(body, 'kind')) {
      body.kind = 'teci-api';
      continue;
    }
    const field = key === 'computer' ? 'computerId' : key;
    if (!values.has(key) || Object.hasOwn(body, field) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('Invalid or repeated worker start option. See teharness worker --help.');
    }
    body[field] = args[++i];
  }
  if (!body.task?.trim()) throw new Error('worker start requires --task with a nonempty objective.');
  if (body.computerId !== undefined && !RESOURCE_ID.test(body.computerId)) {
    throw new Error('--computer requires a computer ID.');
  }
  return { body, wait };
}

export async function runWorkerCommand(args, { env = process.env } = {}) {
  const [action, ...rest] = args;
  if (action === '--help' || action === '-h' || action === 'help') {
    console.log(USAGE);
    return 0;
  }
  const hub = normalizeWorkerHubUrl(env.TEHARNESS_HUB_URL);
  const leadId = env.TEHARNESS_LEAD_ID;
  const token = env.TEHARNESS_RUN_TOKEN;
  if (!hub || !RESOURCE_ID.test(leadId || '') || !RUN_TOKEN_PATTERN.test(token || '')) {
    throw new Error('Worker commands require an active local TEHarness Work lead turn.');
  }
  const endpoint = `${hub}/api/leads/${leadId}/worker-command`;
  const request = async (suffix, body) => {
    let response;
    try {
      response = await fetch(endpoint + suffix, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          [RUN_TOKEN_HEADER]: token,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error('Could not reach the local TEHarness worker command. Check the worker list before retrying a start.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) throw new Error(data.message || data.error || `Worker command failed (HTTP ${response.status}).`);
    return data;
  };

  if (action === 'start') {
    const { body, wait } = parseStart(rest);
    const started = await request('', body);
    console.log(JSON.stringify(started));
    if (!wait) return 0;
    const id = started.worker?.id;
    if (!RESOURCE_ID.test(id || '')) throw new Error('Worker start returned an invalid worker ID.');
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      const status = await request(`/${id}`);
      if (isTerminalWorkerStatus(status.worker.status)) {
        const result = await request(`/${id}/result`);
        console.log(JSON.stringify(result));
        return result.worker.status === 'done' ? 0 : 1;
      }
      await delay(500);
    }
    throw new Error(`Worker ${id} is still pending. Use teharness worker status ${id} to check it.`);
  }

  const [id] = rest;
  if (!['status', 'result'].includes(action) || rest.length > 1
    || (id && !RESOURCE_ID.test(id)) || (action === 'result' && !id)) {
    throw new Error('Expected worker start, status [id], or result <id>. See teharness worker --help.');
  }
  const data = await request(id ? `/${id}${action === 'result' ? '/result' : ''}` : '');
  console.log(JSON.stringify(data));
  return 0;
}
