// Add a locally installed TESolo tool set to one GPU lead. Keep the standard
// TEHarness catalog separate. Only the mode name is saved with the lead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveWorkspacePolicy } from './workspace-policy.mjs';
import { createToolBuilderStore } from './toolbuilder.mjs';

const run = promisify(execFile);
const common = ['off', 'on'];
const BUILTIN_MODES = ['off', 'minimal', 'on', 'full'];
export function validToolMode(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name);
}
export function instanceToolMode(binding) {
  if (binding?.tools === false) return 'off';
  return validToolMode(binding?.toolsMode) ? binding.toolsMode : 'on';
}
export function extendedToolMode(mode) {
  return validToolMode(mode) && !common.includes(mode);
}

function nativeProgram(override) {
  const name = process.platform === 'win32' ? 'tesolo-native.exe' : 'tesolo-native';
  const folders = [path.join(os.homedir(), '.local', 'bin'), ...(process.env.PATH || '').split(path.delimiter)];
  const files = override ? [override] : folders.filter(path.isAbsolute).map((dir) => path.join(dir, name));
  for (const file of files) {
    if (!path.isAbsolute(file)) continue;
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}

function blocked({ workspace, cwd, local, connectors, operatorFile, env }) {
  if (!local || !workspace || !cwd || !path.isAbsolute(cwd)) return 'Connect a local workspace folder to enable additional tools.';
  const policy = resolveWorkspacePolicy(workspace);
  if (policy.fencedLocked || workspace.managedBy === 'tesi' || workspace.folderScope === 'restricted' || policy.hostMcps !== 'shared' || policy.isolationMode !== 'standard'
      || policy.knowledgeMode === 'isolated' || policy.vaultScope !== 'shared' || policy.boardSharing !== 'shared') {
    return 'Workspace isolation limits this lead to its own tools.';
  }
  if (!connectors || String(env.TEHARNESS_EXCLUDED_MCPS || '').trim()) {
    return 'The hub excludes connectors. Additional tool sets are unavailable.';
  }
  // A combined tool set must not reintroduce a disabled connector under
  // another name, or take over an existing operator-defined server.
  if (operatorFile) {
    let entries;
    try { entries = JSON.parse(fs.readFileSync(operatorFile, 'utf8')).mcpServers || {}; }
    catch { return 'The hub connector configuration is unavailable.'; }
    if (Object.entries(entries).some(([name, row]) => name.toLowerCase() === 'tesolo' || row?.disabled === true || row?.enabled === false)) {
      return 'The hub has a disabled connector or a reserved TESolo connector name.';
    }
  }
  return '';
}

// Discover only on request or for an opted-in lead. Never send a credential,
// the provider URL, conversation state or a user-supplied command over argv.
export async function discoverInstanceTools({
  lead, workspace, cwd, local, connectors, operatorFile, nativePath, env = process.env, select, signal,
}) {
  const mode = instanceToolMode(lead?.modelInstance);
  const base = { mode, modes: [...common] };
  if (lead?.modelInstance?.tools === false) {
    return { mode: 'off', modes: ['off'], notice: 'Chat only. This model cannot call tools or subagents.' };
  }
  if (common.includes(select)) return base;
  const reason = blocked({ workspace, cwd, local, connectors, operatorFile, env });
  if (reason) return { ...base, notice: reason };
  const command = nativeProgram(nativePath);
  if (!command) return { ...base, notice: 'Install TESolo on this hub to use additional tool sets.' };
  // The optional peer is a separate application. Keep temporary hub
  // capabilities and model credentials out of its child environment.
  const peerEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:TEHARNESS_|TECI_|KNOWLEDGE_OWNER_)/i.test(key) && !/(?:_TOKEN|_API_KEY|_SECRET|_PASSWORD)$/i.test(key)));
  let result;
  try {
    const { stdout } = await run(command, ['--tools-list', '--json', '--workspace', cwd], {
      cwd, env: peerEnv, signal, windowsHide: true, timeout: 8_000, maxBuffer: 256 * 1024,
    });
    result = JSON.parse(stdout);
    if (result?.ok === false || !Array.isArray(result?.modes) || !common.every((name) => result.modes.includes(name))) throw new Error();
  } catch {
    return { ...base, notice: 'TESolo did not return a compatible tool list. Check the hub installation.' };
  }
  const tb = createToolBuilderStore({ env });
  const customNames = tb.listCustomToolsets({ workspace: cwd }).map((t) => t.name);
  const modes = [...new Set([...BUILTIN_MODES.filter((m) => common.includes(m) || result.modes.includes(m)), ...result.modes.filter(validToolMode), ...customNames])];
  const found = { mode, modes };
  const selected = select ?? mode;
  if (!extendedToolMode(selected)) return found;
  if (!modes.includes(selected)) return { ...found, notice: 'This tool set is not installed in the selected workspace.' };
  const spec = { command, env: peerEnv, args: ['--tools-mcp', '--tools', selected, '--workspace', cwd] };
  // Verify only this server. Discovery must never start a worker, a model,
  // a browser, or any of the other MCP servers from the operator catalog.
  const { createMcpToolClient } = await import('./mcp-tool-client.mjs');
  const probe = createMcpToolClient({ cwd, env: { ...env, TEHARNESS_MCP_CONFIG: '' }, tesolo: spec, initTimeoutMs: 8_000 });
  try {
    const tools = await probe.listTools({ server: 'tesolo', limit: 1, signal });
    if (tools.ok && tools.total > 0) return { ...found, spec };
  } catch { /* An unavailable optional connector leaves standard tools intact. */ }
  finally {
    await probe.close();
  }
  return { mode, modes: modes.filter((v) => v !== selected), notice: 'TESolo could not open that tool set. Check the hub installation.' };
}

