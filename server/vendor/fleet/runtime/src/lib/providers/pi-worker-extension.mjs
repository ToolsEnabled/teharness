// Official Pi extension for Fleet workers. Registers the worker's Fleet MCP
// identity and, when v2+ tesi-tool is installed, the unified first-party
// toolkits MCP hub; read/edit use the same native bridge as direct Pi.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fleetPiExtension from './pi-fleet-extension.mjs';

export function supportsToolkitsMcpHub(binPath) {
  try {
    return Boolean(binPath) && fs.statSync(binPath).isFile() && fs.readFileSync(binPath, 'utf8').includes('mcp-hub');
  } catch {
    return false;
  }
}

// Prefer the toolkit delivery sealed into this exact product. Standalone Fleet
// keeps supporting an explicitly configured or system-installed toolkit CLI.
export function toolkitsBinary(env = process.env) {
  if (env.TESI_DISABLE_TOOLKITS_MCP === '1') return null;
  const bundled = fileURLToPath(new URL('../../../../../first-party-toolsets/bin/tesi-tool', import.meta.url));
  const candidates = env.TESI_TOOL_BIN ? [env.TESI_TOOL_BIN] : [bundled, '/usr/local/bin/tesi-tool'];
  return candidates.find(supportsToolkitsMcpHub) || null;
}

const FORWARD_VAULT_AND_WORKSPACE_ENV = Object.freeze([
  'TEAA_VAULT_HOME', 'TEVAULT_HOME', 'TEAA_VAULT_KEY_FILE', 'TEVAULT_KEY_FILE',
  'TEAA_VAULT_LEAD_POLICY', 'TEVAULT_LEAD_POLICY', 'TEAA_VAULT_GROUPS', 'TEVAULT_GROUPS',
  'TEAA_VAULT_PRINCIPAL', 'TEVAULT_PRINCIPAL',
  'TESI_WORKSPACE_ID', 'TESI_WORKSPACE_FENCED_FOLDER',
]);

export function toolkitsMcpConfig(workspace, env = process.env) {
  const bin = toolkitsBinary(env);
  if (!bin) return null;
  const adjacent = path.dirname(path.dirname(bin));
  const inherited = {};
  for (const key of FORWARD_VAULT_AND_WORKSPACE_ENV) {
    if (typeof env[key] === 'string' && env[key]) inherited[key] = env[key];
  }
  return {
    command: 'python3',
    args: ['-I', '-B', bin, 'mcp-hub'],
    env: {
      TESI_WORKSPACE: workspace,
      ...inherited,
      ...(env.TESI_OPEN_IN_BROWSER ? { TESI_OPEN_IN_BROWSER: env.TESI_OPEN_IN_BROWSER } : {}),
      ...(env.TESI_TOOLSETS_SOURCE ? { TESI_TOOLSETS_SOURCE: env.TESI_TOOLSETS_SOURCE }
        : fs.existsSync(path.join(adjacent, 'toolsets.sqlite')) ? { TESI_TOOLSETS_SOURCE: adjacent } : {}),
    },
  };
}

export function registerToolkitsMcpHub(pi, config = {}, env = process.env) {
  if (config?.serverName === 'tesi_toolkits') return false;
  const spec = toolkitsMcpConfig(config?.workspace || process.cwd(), env);
  if (!spec) return false;
  pi.registerMcpServer('tesi_toolkits', { ...spec, exposure: 'direct' });
  return true;
}

export function registerExtraMcpServers(pi, config = {}) {
  const extras = config?.extraMcpServers;
  if (!extras || typeof extras !== 'object') return 0;
  let count = 0;
  for (const [name, spec] of Object.entries(extras)) {
    if (!name || name === config.serverName || name === 'tesi_toolkits') continue;
    if (!spec || typeof spec.command !== 'string' || !spec.command) continue;
    pi.registerMcpServer(name, { ...spec, exposure: 'direct' });
    count += 1;
  }
  return count;
}

export default async function fleetPiWorker(pi) {
  const file = process.env.FLEET_PI_WORKER_CONFIG;
  if (!file) throw new Error('PI_WORKER_BINDING_REQUIRED: private node configuration is missing.');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config.fleetServer) pi.registerMcpServer(config.serverName, { ...config.fleetServer, exposure: 'direct' });
  registerExtraMcpServers(pi, config);
  registerToolkitsMcpHub(pi, config, process.env);
  await fleetPiExtension(pi);
}
