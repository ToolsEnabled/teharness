import readline from 'node:readline';
import { createLocalTeloginsStore } from './telogins-local.mjs';
import { meantModel, parseAgyModelEffortSuffix } from './model-catalog.mjs';
import { userStateDirectory } from './state-migration.mjs';

export const TELOGINS_TOOLS = Object.freeze([
  { name: 'telogins_presented_models', description: 'List models currently available to a lead or worker without exposing credentials.',
    inputSchema: { type: 'object', properties: { role: { type: 'string', enum: ['both','lead','worker'] }, computerId: { type: 'string' } }, additionalProperties: false } },
  { name: 'telogins_accounts_health', description: 'Return opaque account-seat health and quota policy.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'telogins_select_seat', description: 'Select the highest-priority eligible seat for a presented model.',
    inputSchema: { type: 'object', properties: { model: { type: 'string' }, role: { type: 'string', enum: ['both','lead','worker'] }, computerId: { type: 'string' } }, required: ['model'], additionalProperties: false } },
]);

export function createTeloginsMcpHandler(store) {
  return async (name, args = {}) => {
    if (name === 'telogins_presented_models') return { ok: true, models: store.presentAvailableModels(args) };
    if (name === 'telogins_accounts_health') {
      const snap = store.getPublicSnapshot();
      return { ok: true, accounts: snap.accounts.map(({ id, provider, enabled, health, planType, roleGrant, lastResort,
        creditsAllowed, quotaWindows }) => ({ id, provider, enabled, health, planType, roleGrant, lastResort, creditsAllowed, quotaWindows })) };
    }
    if (name === 'telogins_select_seat') {
      const presented = store.presentAvailableModels(args);
      const requested = parseAgyModelEffortSuffix(args.model)?.base || String(args.model || '').trim();
      const rows = presented.map((row) => ({ ...row, id: row.model }));
      const model = presented.find((row) => row.model.toLowerCase() === String(args.model || '').trim().toLowerCase())
        || meantModel(rows, requested)?.row;
      return model ? { ok: true, model: model.model, provider: model.provider, seatId: model.selectedSeatId,
        usingLastResort: model.usingLastResort } : { ok: false, code: 'MODEL_UNAVAILABLE' };
    }
    return null;
  };
}

export async function serveTeloginsMcp({ store = null, stateDir = null, input = process.stdin, output = process.stdout } = {}) {
  const local = store || createLocalTeloginsStore({ stateDir: stateDir || process.env.TEHARNESS_STATE_DIR || userStateDirectory() });
  const call = createTeloginsMcpHandler(local);
  const send = value => output.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const pending = new Set();
  const handle = async msg => {
    if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} },
      serverInfo: { name: 'telogins', version: '1.0.0' } } });
    if (msg.method === 'tools/list') return send({ id: msg.id, result: { tools: TELOGINS_TOOLS } });
    if (msg.method === 'tools/call') {
      const result = await call(msg.params?.name, msg.params?.arguments || {});
      if (!result) return send({ id: msg.id, error: { code: -32602, message: 'Unknown tool' } });
      return send({ id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
        isError: result.ok === false } });
    }
    if (msg.id != null && msg.method !== 'notifications/initialized') send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
  };
  const rl = readline.createInterface({ input });
  rl.on('line', line => {
    let msg; try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
    const promise = handle(msg).finally(() => pending.delete(promise)); pending.add(promise);
  });
  await new Promise(resolve => rl.on('close', resolve));
  await Promise.allSettled([...pending]);
}
