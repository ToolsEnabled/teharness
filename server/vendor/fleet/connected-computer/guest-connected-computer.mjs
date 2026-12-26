#!/usr/bin/env node
// Native TEHarness MCP adapter for connected-computer file tools.
// Supports workspace spaceId scoping and optional light folder fencing (fencedSubpath).
// No device credentials or identity selectors exist in the guest.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Writable} from 'node:stream';

const MAX_FILE_BYTES = 131072, MAX_RESPONSE = 1048576, MAX_INPUT = 1048576;
const PAIR_RE = /^pair-[a-f0-9]{32}$/;
const SPACE_RE = /^(?:uws_[a-f0-9]{24}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63})$/;

const schemas = {
  status: {},
  list: {path: {type: 'string', maxLength: 1024}},
  read: {path: {type: 'string', maxLength: 1024}, maxBytes: {type: 'integer', minimum: 1, maximum: MAX_FILE_BYTES}},
  write: {path: {type: 'string', maxLength: 1024}, base64: {type: 'string', maxLength: 174764}},
};

// Normalize a relative path inside an optional fenced subpath (light folder fencing).
export function scopeRelativePath(relPath, fencedSubpath = null) {
  const cleanPart = (value) => {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string' || value.includes('\0') || /[\x00-\x1f]/.test(value)) throw Error('params_invalid');
    if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) throw Error('path_escape');
    const parts = value.split(/[\\/]/).filter(p => p !== '' && p !== '.');
    if (parts.some(p => p === '..' || p.includes(':') || /[ .]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) {
      throw Error('path_escape');
    }
    return parts.join('/');
  };
  const sub = cleanPart(fencedSubpath);
  const rel = cleanPart(relPath);
  if (!sub) return rel;
  return rel ? `${sub}/${rel}` : sub;
}

export function createGuestDeviceAdapter({
  brokerUrl = process.env.TESI_DEVICE_BROKER_URL || process.env.TESI_CONNECTED_COMPUTER_URL || 'http://127.0.0.1:4470',
  tokenFile = process.env.TESI_DEVICE_TOKEN_FILE || process.env.TESI_CONNECTED_COMPUTER_TOKEN_FILE || '/etc/tesi/model-token',
  token: explicitToken = process.env.TESI_CONNECTED_COMPUTER_TOKEN || null,
  accountId = process.env.TESI_WORKSPACE_ACCOUNT_ID || null,
  spaceId = process.env.TESI_WORKSPACE_SPACE_ID || process.env.TESI_WORKSPACE_ID || null,
  allowedPairIds = null,
  fencedSubpath = process.env.TESI_CONNECTED_FENCED_SUBPATH || null,
  fetchImpl = fetch,
} = {}) {
  const base = new URL(brokerUrl);
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw Error('loopback_broker_required');
  }
  if (spaceId !== null && !SPACE_RE.test(spaceId)) throw Error('space_id_invalid');
  const pairAllow = Array.isArray(allowedPairIds) ? new Set(allowedPairIds) : null;
  const cleanAccountId = typeof accountId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(accountId.trim())
    ? accountId.trim()
    : null;

  const tools = Object.entries(schemas).map(([op, fields]) => ({
    name: 'connected_computer_' + op,
    description: `${op === 'status' ? 'Show connection, pause state and chosen folder' : op + ' files only in the chosen folder'} on this workspace's connected computer. No program execution. ${op === 'write' ? 'Never retry an uncertain write; read the file to check first.' : ''}`,
    inputSchema: {
      type: 'object',
      properties: {...fields, pairId: {type: 'string', pattern: '^pair-[a-f0-9]{32}$'}},
      required: ['read', 'write'].includes(op) ? (op === 'write' ? ['path', 'base64'] : ['path']) : [],
      additionalProperties: false,
    },
    annotations: {readOnlyHint: op !== 'write', destructiveHint: op === 'write', idempotentHint: op !== 'write', openWorldHint: true},
  }));

  const fail = (error, extra = {}) => ({isError: true, content: [{type: 'text', text: JSON.stringify({error, ...extra})}]});

  function readCapabilityToken() {
    if (typeof explicitToken === 'string' && explicitToken.trim()) {
      const trimmed = explicitToken.trim();
      if (/[\r\n]/.test(trimmed)) throw Error();
      return trimmed;
    }
    const st = fs.lstatSync(tokenFile);
    if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0) || st.size > 4096) throw Error();
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!token || /[\r\n]/.test(token)) throw Error();
    return token;
  }

  return {
    tools,
    async call(name, args = {}) {
      const op = name.replace(/^connected_computer_/, '');
      if (!tools.some(t => t.name === name)) return fail('op_unsupported');
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(schemas[op], k) && k !== 'pairId')) return fail('params_invalid');
      if (args.pairId !== undefined && !PAIR_RE.test(args.pairId)) return fail('params_invalid');
      if (pairAllow && args.pairId !== undefined && !pairAllow.has(args.pairId)) return fail('device_workspace_not_attached');
      if (pairAllow && op !== 'status' && pairAllow.size === 0) return fail('device_workspace_not_attached');
      if ((['read', 'write'].includes(op) && typeof args.path !== 'string')
        || (args.path !== undefined && (typeof args.path !== 'string' || Buffer.byteLength(args.path) > 1024))
        || (args.maxBytes !== undefined && (!Number.isSafeInteger(args.maxBytes) || args.maxBytes < 1 || args.maxBytes > MAX_FILE_BYTES))
        || (op === 'write' && (typeof args.base64 !== 'string' || args.base64.length > 174764 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.base64)))) {
        return fail('params_invalid');
      }
      const {pairId, ...rawParams} = args;
      const params = {...rawParams};
      if (op !== 'status' && (fencedSubpath || params.path !== undefined)) {
        try { params.path = scopeRelativePath(params.path ?? '', fencedSubpath); }
        catch (err) { return fail(err.message === 'path_escape' ? 'path_escape' : 'params_invalid'); }
      }
      let token;
      try { token = readCapabilityToken(); } catch { return fail('vm_capability_unavailable'); }

      try {
        const response = await fetchImpl(new URL('/v1/device/call', base), {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            ...(cleanAccountId ? {'x-tesi-account-id': cleanAccountId} : {}),
          },
          body: JSON.stringify({op, params, ...(pairId ? {pairId} : {}), ...(spaceId ? {spaceId} : {})}),
          signal: AbortSignal.timeout(35000),
        });
        let bytes = 0;
        const chunks = [];
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE) throw Error('response_bound');
          chunks.push(chunk);
        }
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!response.ok && op === 'write' && (value.error === 'write_outcome_unknown' || (response.status >= 500 && !['device_offline', 'relay_closed', 'device_unconfigured'].includes(value.error)))) {
          return fail('write_outcome_unknown', {outcome: 'unknown', replayAllowed: false, message: 'Read the file to check before making another write.'});
        }
        if (!response.ok) {
          return fail(
            typeof value.error === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(value.error) ? value.error : 'device_unavailable',
            value.error === 'write_outcome_unknown' ? {outcome: 'unknown', replayAllowed: false, message: 'Read the file to check before making another write.'} : {},
          );
        }
        const resultValue = value && Object.hasOwn(value, 'value') ? value.value : value;
        if (op === 'status' && pairAllow && Array.isArray(resultValue?.computers)) {
          return {isError: false, content: [{type: 'text', text: JSON.stringify({...resultValue, computers: resultValue.computers.filter(c => pairAllow.has(c.pairId))})}]};
        }
        return {isError: false, content: [{type: 'text', text: JSON.stringify(resultValue)}]};
      } catch {
        return fail(op === 'write' ? 'write_outcome_unknown' : 'device_unavailable', op === 'write' ? {outcome: 'unknown', replayAllowed: false} : {});
      }
    },
  };
}

const IGNORED_MCP_PIPE_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
]);

export function serveGuestMcp(adapter, input = process.stdin, output = process.stdout) {
  let pending = Buffer.alloc(0), work = Promise.resolve(), outputClosed = false, frames = null;
  const stopInput = () => {
    outputClosed = true;
    pending = Buffer.alloc(0);
    if (frames) {
      try { input.unpipe(frames); } catch {}
    }
    try { input.destroy(); } catch {}
  };
  if (output && typeof output.on === 'function') {
    const onOutputError = (err) => {
      stopInput();
      if (IGNORED_MCP_PIPE_CODES.has(err?.code)) return;
      const listeners = typeof output.listeners === 'function' ? output.listeners('error') : [];
      const hasExternal = listeners.some((fn) => !fn?.__teharnessPipeGuard);
      const guards = listeners.filter((fn) => fn?.__teharnessPipeGuard);
      if (!hasExternal && (guards.length === 0 || guards[guards.length - 1] === onOutputError)) {
        throw err;
      }
    };
    onOutputError.__teharnessPipeGuard = true;
    output.on('error', onOutputError);
  }
  const writeOut = (line) => {
    if (outputClosed || !output || output.destroyed || output.writableEnded || output.writable === false) {
      stopInput();
      return;
    }
    try {
      output.write(line);
    } catch (err) {
      stopInput();
      if (!IGNORED_MCP_PIPE_CODES.has(err?.code)) throw err;
    }
  };
  const send = (id, value) => writeOut(JSON.stringify({jsonrpc: '2.0', id, result: value}) + '\n');
  async function handle(raw) {
    if (outputClosed || !output || output.destroyed || output.writableEnded || output.writable === false) {
      stopInput();
      return;
    }
    let message;
    try { message = JSON.parse(raw); } catch { writeOut(JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Invalid JSON'}}) + '\n'); return; }
    if (!message || message.id === undefined) return;
    const {id, method, params = {}} = message;
    if (method === 'initialize') return send(id, {protocolVersion: '2024-11-05', capabilities: {tools: {}}, serverInfo: {name: 'tesi-connected-computer', version: '2.0.0'}});
    if (method === 'ping') return send(id, {});
    if (method === 'tools/list') return send(id, {tools: adapter.tools});
    if (method === 'tools/call' && typeof params.name === 'string') return send(id, await adapter.call(params.name, params.arguments));
    writeOut(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32601, message: 'Method not available'}}) + '\n');
  }
  frames = new Writable({
    write(chunk, _encoding, done) {
      if (outputClosed) {
        stopInput();
        return done();
      }
      pending = Buffer.concat([pending, chunk]);
      const lines = [];
      for (;;) {
        const newline = pending.indexOf(10);
        if (newline < 0) break;
        if (newline > MAX_INPUT) return done(Error('request_size'));
        lines.push(pending.subarray(0, newline).toString('utf8'));
        pending = pending.subarray(newline + 1);
      }
      if (pending.length > MAX_INPUT) return done(Error('request_size'));
      work = work.then(async () => {
        for (const line of lines) {
          if (outputClosed) break;
          await handle(line);
        }
      });
      work.then(() => done(), done);
    },
  });
  frames.on('error', () => { stopInput(); });
  input.pipe(frames);
  return () => work;
}

const isDirectGuestComputerEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); }
})();
if (isDirectGuestComputerEntry) {
  const rawAllowed = process.env.TESI_ALLOWED_PAIR_IDS !== undefined
    ? process.env.TESI_ALLOWED_PAIR_IDS
    : process.env.TESI_WORKSPACE_PAIR_IDS;
  const allowed = rawAllowed !== undefined ? rawAllowed.split(',').map(s => s.trim()).filter(Boolean) : null;
  try {
    serveGuestMcp(createGuestDeviceAdapter({
      brokerUrl: process.env.TESI_DEVICE_BROKER_URL || process.env.TESI_CONNECTED_COMPUTER_URL || 'http://127.0.0.1:4470',
      tokenFile: process.env.TESI_DEVICE_TOKEN_FILE || process.env.TESI_CONNECTED_COMPUTER_TOKEN_FILE || '/etc/tesi/model-token',
      accountId: process.env.TESI_WORKSPACE_ACCOUNT_ID || null,
      spaceId: process.env.TESI_WORKSPACE_SPACE_ID || process.env.TESI_WORKSPACE_ID || null,
      allowedPairIds: allowed,
      fencedSubpath: process.env.TESI_CONNECTED_FENCED_SUBPATH || null,
    }));
  } catch {
    process.stderr.write('Connected-computer tools are unavailable.\n');
    process.exitCode = 2;
  }
}
