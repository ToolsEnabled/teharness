import readline from 'node:readline';
import { normalizeWorkerHubUrl, RESOURCE_ID, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN } from './worker-delegation.mjs';

const tool = {
  name: 'sign_in_browser',
  description: 'Open or check the current sign-in request in the user’s workspace browser. TEVault fills the exact site and account opaquely. The result reports verified browser identity or a remaining user action.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

async function call() {
  const hub = normalizeWorkerHubUrl(process.env.TEHARNESS_HUB_URL);
  const lead = process.env.TEHARNESS_LEAD_ID;
  const token = process.env.TEHARNESS_RUN_TOKEN;
  if (!hub || !RESOURCE_ID.test(lead || '') || !RUN_TOKEN_PATTERN.test(token || '')) throw new Error();
  const res = await fetch(hub + '/api/leads/' + lead + '/browser-sign-in', {
    method: 'POST', headers: { [RUN_TOKEN_HEADER]: token }, redirect: 'error',
  });
  if (!res.ok) throw new Error();
  const { message, code } = await res.json();
  // The authorization code is delivered only here, in the immediate tool
  // result; persisted tool history redacts it via scrubSecrets.
  const text = code ? `${message}\nAuthorization code: ${code}` : message;
  return { content: [{ type: 'text', text }] };
}

for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (request?.jsonrpc !== '2.0' || request.id == null) continue;
  let result, error;
  if (request.method === 'initialize') {
    result = { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'teharness-browser', version: '1.0.0' } };
  } else if (request.method === 'tools/list') result = { tools: [tool] };
  else if (request.method === 'ping') result = {};
  else if (request.method === 'tools/call' && request.params?.name === tool.name &&
      Object.keys(request.params.arguments || {}).length === 0) {
    try { result = await call(); }
    catch { result = { isError: true, content: [{ type: 'text', text: 'This browser request is unavailable.' }] }; }
  } else error = { code: -32601, message: 'Unsupported browser request.' };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) }) + '\n');
}
