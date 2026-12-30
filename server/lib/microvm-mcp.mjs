/**
 * microvm-mcp.mjs — Native stdio MCP server giving leads and workers inside a
 * Tier-3 (`microvm-luks2`) workspace direct, strictly scoped file & shell access
 * inside their running KVM + guest-side LUKS2 MicroVM over its 0600 portal socket.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { callPortalSocket } from './workspace-microvm-runtime.mjs';

export const MICROVM_MCP_TOOLS = Object.freeze([
  {
    name: 'microvm_status',
    description: 'Inspect the running KVM MicroVM for this workspace: guest kernel version, LUKS2 dm-crypt unlock status, /workspace ext4 mount space, and uptime.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'microvm_list',
    description: 'List files and subdirectories inside the MicroVM encrypted /workspace filesystem.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside /workspace (defaults to ".").' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'microvm_read',
    description: 'Read a file from the MicroVM encrypted /workspace filesystem.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside /workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'microvm_write',
    description: 'Write a file atomically inside the MicroVM encrypted /workspace filesystem (encrypted at rest inside guest LUKS2 volume).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside /workspace.' },
        content: { type: 'string', description: 'UTF-8 file content to write.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'microvm_delete',
    description: 'Delete a file or empty directory inside the MicroVM encrypted /workspace filesystem.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside /workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'microvm_exec',
    description: 'Execute a shell command inside the isolated KVM MicroVM guest kernel (cwd confined to /workspace, zero host network, zero host filesystem access).',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'POSIX shell command to run inside the MicroVM.' },
        cwd: { type: 'string', description: 'Optional relative directory inside /workspace.' },
        timeout_ms: { type: 'integer', minimum: 500, maximum: 300000, description: 'Command timeout in milliseconds (default 30000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
]);

export async function serveMicroVmMcp({
  socketPath = process.env.TEHARNESS_MICROVM_PORTAL_SOCK || '',
  workspaceId = process.env.TEHARNESS_WORKSPACE_ID || '',
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const send = (value) => output.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  let reqCounter = 0;
  let queue = Promise.resolve();

  const callVm = (payload, timeoutMs = 35000) => {
    const next = queue.catch(() => {}).then(async () => {
      // Wait briefly if the workspace MicroVM is finishing its startup boot right after hub restart.
      if (socketPath && !fs.existsSync(socketPath)) {
        const deadline = Date.now() + 12000;
        while (!fs.existsSync(socketPath) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      return callPortalSocket(socketPath, payload, { timeoutMs });
    });
    queue = next;
    return next;
  };

  async function handleTool(name, args = {}) {
    const id = `mcp-${++reqCounter}`;
    if (name === 'microvm_status') {
      const resp = await callVm({ id, op: 'status' }, 8000);
      return { workspaceId, ...resp };
    }
    if (name === 'microvm_list') {
      const resp = await callVm({
        id,
        op: 'list',
        path_b64: Buffer.from(String(args.path || '.'), 'utf8').toString('base64'),
      });
      if (!resp.ok) throw new Error(resp.error || resp.code || 'list_failed');
      return {
        workspaceId,
        entries: (resp.entries || []).map((e) => ({
          name: Buffer.from(e.name_b64 || '', 'base64').toString('utf8'),
          type: e.type,
          size: e.size,
        })),
      };
    }
    if (name === 'microvm_read') {
      const resp = await callVm({
        id,
        op: 'read',
        path_b64: Buffer.from(String(args.path || ''), 'utf8').toString('base64'),
      });
      if (!resp.ok) throw new Error(resp.error || resp.code || 'read_failed');
      return {
        workspaceId,
        path: String(args.path || ''),
        size: resp.size,
        content: Buffer.from(resp.data_b64 || '', 'base64').toString('utf8'),
      };
    }
    if (name === 'microvm_write') {
      const resp = await callVm({
        id,
        op: 'write',
        path_b64: Buffer.from(String(args.path || ''), 'utf8').toString('base64'),
        data_b64: Buffer.from(String(args.content ?? ''), 'utf8').toString('base64'),
      });
      if (!resp.ok) throw new Error(resp.error || resp.code || 'write_failed');
      return { workspaceId, path: String(args.path || ''), bytesWritten: resp.bytesWritten };
    }
    if (name === 'microvm_delete') {
      const resp = await callVm({
        id,
        op: 'delete',
        path_b64: Buffer.from(String(args.path || ''), 'utf8').toString('base64'),
      });
      if (!resp.ok) throw new Error(resp.error || resp.code || 'delete_failed');
      return { workspaceId, path: String(args.path || ''), deleted: true };
    }
    if (name === 'microvm_exec') {
      const tms = Math.max(500, Math.min(300000, Number(args.timeout_ms) || 30000));
      const resp = await callVm({
        id,
        op: 'exec',
        cmd_b64: Buffer.from(String(args.command || ''), 'utf8').toString('base64'),
        ...(args.cwd ? { cwd_b64: Buffer.from(String(args.cwd), 'utf8').toString('base64') } : {}),
        timeout_ms: tms,
      }, tms + 5000);
      if (!resp.ok) throw new Error(resp.error || resp.code || 'exec_failed');
      return {
        workspaceId,
        exitCode: resp.exitCode,
        timedOut: Boolean(resp.timedOut),
        stdout: Buffer.from(resp.stdout_b64 || '', 'base64').toString('utf8'),
        stderr: Buffer.from(resp.stderr_b64 || '', 'base64').toString('utf8'),
      };
    }
    throw new Error(`Unknown MicroVM MCP tool: ${name}`);
  }

  const pending = new Set();
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id === undefined) return; // notification

    const task = (async () => {
      try {
        if (msg.method === 'initialize') {
          send({
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'teharness-microvm', version: '1.0.0' },
            },
          });
          return;
        }
        if (msg.method === 'ping') {
          send({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === 'tools/list') {
          send({ id: msg.id, result: { tools: MICROVM_MCP_TOOLS } });
          return;
        }
        if (msg.method === 'tools/call') {
          const toolName = msg.params?.name;
          const toolArgs = msg.params?.arguments || {};
          try {
            const res = await handleTool(toolName, toolArgs);
            send({
              id: msg.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
                isError: false,
              },
            });
          } catch (err) {
            send({
              id: msg.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message, code: err.code || 'MICROVM_ERROR' }) }],
                isError: true,
              },
            });
          }
          return;
        }
        send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      } catch (err) {
        send({ id: msg.id, error: { code: -32603, message: err?.message || 'internal_error' } });
      }
    })();
    pending.add(task);
    task.finally(() => pending.delete(task));
  });

  await new Promise((resolve) => rl.once('close', resolve));
  await Promise.allSettled([...pending]);
}
