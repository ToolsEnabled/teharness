// Knowledge for TEHarness turns that run on ToolsEnabled Connect computers (connected workstations).
//
// 2026-12-05 root fix. Remote lead/worker turns were dispatched with NO MCP servers for two days: the bundled
// connected-computer transport looked for legacy host-layout helpers that TEHarness does not ship, and every miss was
// silent. Now:
//   - the hub resolves the turn's OWN workspace Knowledge (workspace-knowledge.mjs: host store for the owner's
//     workspaces, a dedicated isolated store for fenced/family/customer workspaces) into a server catalog;
//   - the transport (vendor/fleet/connected-computer/guest-connected-work.mjs) runs that catalog through the ported
//     reverse-MCP mux (mcp-reverse-mux.mjs) so the remote CLI's Knowledge calls are served on the hub;
//   - a turn that cannot get Knowledge is refused by default with a visible reason (strict), and
//     knowledgeAttachSelfCheck() proves the whole path with a real Knowledge server before a build may ship.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureIsolatedWorkspaceKnowledge } from './workspace-knowledge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_TEHARNESS_CLI = path.resolve(HERE, '..', '..', 'bin', 'teharness.mjs');
export const BUNDLED_KNOWLEDGE_PY = path.resolve(HERE, '..', 'vendor', 'knowledge', 'knowledge.py');

// Strict/notice policy, the miss notice and the refusal message live in the transport
// (vendor/fleet/connected-computer/guest-connected-work.mjs) so every caller shares one wording.

// Connect runtimes that cannot carry reverse-MCP for a provider. Source of truth: a Windows work runtime before
// 2.1.27 refuses Gemini/Antigravity submits that carry mcpServers ("antigravity_mcp_unavailable", device-work.mjs).
// 2.1.27 and later carry it through Antigravity's per-run --gemini_dir and say so in their probe as
// reverseMcpCapabilities: { gemini: true }. Only that freshly probed flag enables it; it is never inferred for an
// older runtime.
export function knowledgeCapableOnConnect(provider, platform, { reverseMcpCapabilities = null } = {}) {
  const p = String(provider || '').toLowerCase();
  const os_ = String(platform || '').toLowerCase();
  if ((p === 'antigravity' || p === 'gemini') && (os_ === 'win32' || os_.startsWith('win'))) {
    if (reverseMcpCapabilities && typeof reverseMcpCapabilities === 'object' && reverseMcpCapabilities.gemini === true) {
      return { ok: true, reason: null };
    }
    return { ok: false, reason: 'win32_gemini_mcp_unsupported' };
  }
  return { ok: true, reason: null };
}

// knowledgeScope: the object returned by resolveWorkspaceKnowledge() (or the server's resolveLeadKnowledgeScope()).
export function buildRemoteTurnMcpCatalog({
  knowledgeScope,
  workspaceId = null,
  nodePath = process.execPath,
  teharnessCli = BUNDLED_TEHARNESS_CLI,
  knowledgePy = BUNDLED_KNOWLEDGE_PY,
} = {}) {
  if (!knowledgeScope || typeof knowledgeScope !== 'object') return { ok: false, reason: 'workspace_knowledge_unresolved' };
  const configFile = knowledgeScope.configFile;
  if (typeof configFile !== 'string' || !path.isAbsolute(configFile)) return { ok: false, reason: 'workspace_knowledge_config_missing' };
  if (!fs.existsSync(configFile)) return { ok: false, reason: 'workspace_knowledge_config_not_found' };
  if (!fs.existsSync(teharnessCli)) return { ok: false, reason: 'teharness_cli_missing_in_build' };
  if (!fs.existsSync(knowledgePy)) return { ok: false, reason: 'knowledge_server_missing_in_build' };
  const isolated = Boolean(knowledgeScope.isolated);
  const wsId = workspaceId || knowledgeScope.workspaceId || null;
  const knowledge = {
    command: nodePath,
    args: [teharnessCli, 'connector', 'knowledge', '--config', configFile],
    env: {
      PYTHONDONTWRITEBYTECODE: '1',
      TEHARNESS_KNOWLEDGE_CONFIG: configFile,
      ...(isolated ? { TEHARNESS_KNOWLEDGE_ISOLATED: '1' } : {}),
      ...(wsId ? { TEHARNESS_WORKSPACE_ID: String(wsId) } : {}),
    },
  };
  return {
    ok: true,
    reason: null,
    catalog: { knowledge },
    scope: {
      ...(wsId ? { spaceId: String(wsId), workspaceId: String(wsId) } : {}),
      knowledgeScope: knowledgeScope.knowledgeScope || (isolated ? `workspace:${wsId}` : 'host'),
      ownerKnowledgeAllowed: !isolated,
    },
    configFile,
    isolated,
  };
}

// Real end-to-end probe: a throwaway isolated store, a catalog built exactly as for a remote turn, the ported mux, and
// the bundled Knowledge server answering initialize + tools/list + project_list over mux frames.
export async function probeKnowledgeAttach({ createReverseMcpMux, timeoutMs = 45_000 } = {}) {
  if (typeof createReverseMcpMux !== 'function') return { ok: false, reason: 'reverse_mcp_mux_missing_in_build' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kattach-'));
  let mux = null;
  try {
    let configFile;
    try {
      configFile = ensureIsolatedWorkspaceKnowledge(path.join(tmp, 'kb'), { workspaceName: 'Knowledge attach self-check' });
    } catch (err) {
      return { ok: false, reason: `probe_store_init_failed:${String(err?.code || err?.message || err).slice(0, 120)}` };
    }
    const built = buildRemoteTurnMcpCatalog({
      knowledgeScope: { isolated: true, configFile, workspaceId: 'ws-selfcheck', knowledgeScope: 'workspace:ws-selfcheck' },
    });
    if (!built.ok) return { ok: false, reason: built.reason };
    const pending = new Map();
    const buffers = new Map();
    const closes = [];
    mux = createReverseMcpMux({
      runId: 'wrun_selfcheck',
      lead: { name: 'knowledge-attach-self-check' },
      serverCatalog: built.catalog,
      workspaceTargets: built.scope,
      ownerKnowledgeAllowed: false,
      backendIdleMs: 0,
      sendFrame: ({ channelId, data }) => {
        const buf = (buffers.get(channelId) || '') + String(data || '');
        const parts = buf.split('\n');
        buffers.set(channelId, parts.pop());
        for (const line of parts) {
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          const waiter = pending.get(msg?.id);
          if (waiter) { pending.delete(msg.id); waiter(msg); }
        }
        return Promise.resolve();
      },
      sendClose: ({ reason }) => { closes.push(String(reason || '')); return Promise.resolve(); },
    });
    const deadline = Date.now() + timeoutMs;
    const rpc = (id, method, params) => new Promise((resolve, reject) => {
      const left = deadline - Date.now();
      if (left <= 0) { reject(new Error('timeout')); return; }
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout:${method}${closes.length ? `:${closes.at(-1)}` : ''}`)); }, left);
      pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      mux.onPush({ t: 'mcp.frame', channelId: 'selfcheck-1', data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n` });
    });
    mux.onPush({ t: 'mcp.open', channelId: 'selfcheck-1', serverName: 'knowledge' });
    if (closes.length) return { ok: false, reason: `mux_refused:${closes[0]}` };
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teharness-selfcheck', version: '1' } });
    if (!init?.result) return { ok: false, reason: `initialize_failed:${JSON.stringify(init?.error || init).slice(0, 160)}` };
    mux.onPush({ t: 'mcp.frame', channelId: 'selfcheck-1', data: `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` });
    const list = await rpc(2, 'tools/list', {});
    const tools = (list?.result?.tools || []).map((tool) => tool?.name).filter(Boolean);
    if (!tools.includes('project_list')) return { ok: false, reason: 'knowledge_tools_missing', tools: tools.slice(0, 20) };
    const call = await rpc(3, 'tools/call', { name: 'project_list', arguments: {} });
    const text = (call?.result?.content || []).map((c) => c?.text || '').join('\n');
    if (!/getting-started/.test(text)) return { ok: false, reason: 'knowledge_store_unreadable', detail: text.slice(0, 200) };
    return { ok: true, reason: null, tools: tools.length, serverInfo: init.result.serverInfo || null };
  } catch (err) {
    return { ok: false, reason: `probe_failed:${String(err?.message || err).slice(0, 160)}` };
  } finally {
    try { mux?.closeAll('selfcheck_done'); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}
