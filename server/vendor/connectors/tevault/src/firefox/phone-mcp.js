// Resolve both capabilities in the workspace catalog before starting a phone session.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function assignedPhoneClient(env) {
  const file = env.TEHARNESS_MCP_CONFIG || env.TEVAULT_PHONE_MCP_CONFIG;
  if (!file || !path.isAbsolute(file)) return null;
  let servers;
  try { servers = JSON.parse(readFileSync(file, 'utf8')).mcpServers; } catch { return null; }
  const assigned = new Map();
  for (const name of ['owner-phone-mcp', 'tephoneuse']) {
    const row = servers?.[name];
    if (!row || row.disabled === true || row.enabled === false || typeof row.command !== 'string') return null;
    const args = row.args ?? [];
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return null;
    if ([row.command, ...args].some(arg => /^dot-access(?:-for-dot|-call|[.]mjs)?(?:[.]cmd|[.]exe)?$/i.test(path.win32.basename(arg)))) return null;
    assigned.set(name, row);
  }
  return (source, tool, args, timeout) => callPhone(assigned.get(source), env, tool, args, timeout);
}

function callPhone(row, env, tool, args, timeout) {
  return new Promise(resolve => {
    const child = spawn(row.command, row.args || [], {
      env: { ...env, ...row.env }, cwd: row.cwd, windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let sent = false, done = false, buffer = '', received = 0;
    const finish = (status, stdout = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      resolve({ status, stdout });
    };
    // After dispatch, a missing reply has an unknown outcome and must never be replayed.
    const failure = () => finish(sent ? 3 : 1);
    const timer = setTimeout(failure, timeout);
    const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    child.once('error', failure);
    child.once('close', failure);
    child.stdin.on('error', failure);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      received += Buffer.byteLength(chunk);
      if (received > 4 * 1024 * 1024) return failure();
      buffer += chunk;
      let end;
      while (!done && (end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { return failure(); }
        if (msg.jsonrpc !== '2.0') return failure();
        if (!sent && msg.id === 1) {
          if (!msg.result?.serverInfo || !msg.result?.capabilities?.tools) return failure();
          send({ method: 'notifications/initialized' });
          sent = true;
          send({ id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
        } else if (sent && msg.id === 2) {
          if (msg.error || !msg.result) return failure();
          const content = msg.result.structuredContent;
          const text = content === undefined ? msg.result.content?.find(c => c.type === 'text')?.text : JSON.stringify(content);
          if (typeof text !== 'string') return failure();
          finish(msg.result.isError ? 1 : 0, text);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26',
      capabilities: {}, clientInfo: { name: 'tevault', version: '1' } } });
  });
}
