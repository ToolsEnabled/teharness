'use strict';

// Reaching the computers in the registry.
//
// list()  measures every enrolled computer (the shipped host sampler, run on
//         that computer through its own probe transport) and reports whether it
//         answered. A computer that does not answer is simply not reachable;
//         nothing waits on it.
// call()  hands one contract operation to a computer, over its dispatch
//         transport, using the CURRENT Fleet tool names (fleet.contract.submit,
//         .inspect, .amend, .answer, .cancel, .determinacy, .options,
//         .library). The retired V2 names (agent.spawn, agent.wait,
//         system.status) are never sent: a V6 runtime refuses them.
//
// A destination that does not advertise the tool is reported as a qualification
// refusal (remote: true), not as a transient failure, so placement stops
// choosing it instead of retrying it.
//
// A destination that RAN and answered with its own refusal (an MCP tool result
// with isError, or a json-stdio command that printed a refusal and exited
// non-zero) is that refusal: its code and a bounded, terminal-safe message,
// remote: true and final for the call. Only a transport failure (spawn error,
// timeout, signal, a closed connection, or no readable refusal at all) is an
// unreachable computer.

const { spawn } = require('node:child_process');
const path = require('node:path');
const resources = require('./fleet-host-resources');
const secrets = require('./secret-patterns');
const { terminalDisplayText } = require('./terminal-safe-text');

const CONTRACT_TOOLS = Object.freeze({
  resume: 'fleet.contract.resume', submit: 'fleet.contract.submit', inspect: 'fleet.contract.inspect', amend: 'fleet.contract.amend',
  answer: 'fleet.contract.answer', cancel: 'fleet.contract.cancel', determinacy: 'fleet.contract.determinacy',
  options: 'fleet.contract.options', library: 'fleet.contract.library', review: 'fleet.contract.review',
  // Read-only: the routed event relay (fleet-v5-contract-routing.js startEventRelay).
  events: 'fleet.contract.events',
});
const DISPATCH_TOOL = method => Object.hasOwn(CONTRACT_TOOLS, method) ? CONTRACT_TOOLS[method] : null;

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// ------------------------------------------------------------ destination refusals
const FLEET_CODE = /^FLEET_[A-Z0-9_]{1,100}$/;
const CODE_SHAPE = /^[A-Z][A-Z0-9_]{1,127}$/;
// The one non-FLEET_ code the product's MCP server already publishes (mcp-server.js publicCode).
const PASSTHROUGH_CODES = new Set(['TREE_DELEGATION_REFUSED']);
// Codes this hub mints about its own registry, catalog, binding and transport. A
// destination answering with one would read as a statement about THIS hub, so it
// is reported as a destination refusal that names the code instead.
const HUB_LOCAL_CODE = /^(?:FLEET_COMPUTERS?_|FLEET_V5_COMPUTER_|FLEET_V5_ROUTING_|FLEET_V5_CATALOG_|FLEET_V5_REMOTE_)/;
// The Fleet call CLI prints this when its own attachment or deadline failed:
// the destination did not refuse, and the call may have run.
const OUTCOME_UNKNOWN = 'FLEET_CALL_OUTCOME_UNKNOWN';
const REFUSAL_MESSAGE_MAX = 600;

/** Destination text made safe to show: credentials redacted, controls made visible, one bounded line. */
function safeText(value, max, { tail = false } = {}) {
  if (typeof value !== 'string' || !value) return '';
  const text = secrets.redactCredentialPairs(tail ? value : value.slice(0, 16384));
  if (secrets.plaintextCredentialOutsideGeneratedIds(text)) return '[redacted credential-shaped text]';
  const chars = Array.from(terminalDisplayText(text).replace(/\s+/g, ' ').trim());
  if (chars.length <= max) return chars.join('');
  return tail ? '...' + chars.slice(-(max - 3)).join('') : chars.slice(0, max - 3).join('') + '...';
}

/** The {code, message} of a refusal record ({code,...} or {error:{code,...}}), or null. */
function refusalIn(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const details = value.error && typeof value.error === 'object' && !Array.isArray(value.error) ? value.error : value;
  if (!(typeof details.code === 'string' && CODE_SHAPE.test(details.code)) && !Number.isSafeInteger(details.code)) return null;
  return { code: details.code, message: typeof details.message === 'string' ? details.message
    : typeof details.reason === 'string' ? details.reason : '' };
}

function lastJsonObject(text) {
  const whole = String(text || '').trim();
  if (!whole) return null;
  const lines = [whole, ...whole.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{')).reverse().slice(0, 8)];
  for (const line of lines) {
    try { const value = JSON.parse(line); if (value && typeof value === 'object' && !Array.isArray(value)) return value; }
    catch { /* not one JSON object */ }
  }
  return null;
}

/** A refusal a json-stdio destination printed (stdout JSON, stderr JSON, or the CLI's "CODE: message" line). */
function printedRefusal(stdout, stderr) {
  const found = refusalIn(lastJsonObject(stdout)) || refusalIn(lastJsonObject(stderr));
  if (found) return found;
  const line = String(stderr || '').trim().split(/\r?\n/).at(-1) || '';
  const match = /^(FLEET_[A-Z0-9_]{1,100}): (.+)$/.exec(line);
  return match ? { code: match[1], message: match[2] } : null;
}

function refusalError(tool, { code, message }) {
  const text = safeText(message, REFUSAL_MESSAGE_MAX);
  if (Number.isSafeInteger(code))
    return fail(code === -32602 ? 'FLEET_COMPUTER_TOOL_REFUSED' : 'FLEET_COMPUTER_CALL_REFUSED',
      text || 'The destination refused the call.', { remote: true, destinationRefusal: true });
  if (code === OUTCOME_UNKNOWN)
    return fail('FLEET_V5_COMPUTER_UNREACHABLE', `The destination could not confirm ${tool}; its outcome is unknown (${OUTCOME_UNKNOWN}).`,
      { delivered: true, destinationCode: code });
  if ((FLEET_CODE.test(code) || PASSTHROUGH_CODES.has(code)) && !HUB_LOCAL_CODE.test(code))
    return fail(code, text || 'The destination refused the call.', { remote: true, destinationRefusal: true });
  return fail('FLEET_COMPUTER_CALL_REFUSED', `The destination refused ${tool} with ${code}${text ? ': ' + text : '.'}`,
    { remote: true, destinationRefusal: true, destinationCode: code });
}

/** Run a command, give it `input`, and collect bounded stdout. Never throws for a non-zero exit. */
function runBounded({ command, args, timeoutMs, input = null, env, maxBytes = 8 * 1024 * 1024 }) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'], env }); }
    catch (error) { return resolve({ ok: false, code: error.code || 'SPAWN_FAILED', stdout: '', stderr: String(error.message || error) }); }
    let stdout = '', stderr = '', settled = false, overflow = false;
    const done = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } done({ ok: false, code: 'TIMEOUT', stdout, stderr }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (stdout.length + chunk.length > maxBytes) { overflow = true; try { child.kill('SIGKILL'); } catch { /* gone */ } return; } stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < 64 * 1024) stderr += chunk; });
    child.on('error', error => done({ ok: false, code: error.code || 'SPAWN_FAILED', stdout, stderr: String(error.message || error) }));
    child.on('close', status => done(overflow ? { ok: false, code: 'OUTPUT_TOO_LARGE', stdout: '', stderr }
      : { ok: status === 0, code: status === 0 ? null : 'EXIT_' + status, stdout, stderr }));
    if (input !== null) child.stdin.end(input); else child.stdin.end();
  });
}

/** One MCP stdio conversation: initialize, tools/list, one tools/call. */
function mcpCall({ command, args, timeoutMs, env, tool, parameters }) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'], env }); }
    catch (error) { return resolve({ ok: false, code: error.code || 'SPAWN_FAILED', message: String(error.message || error) }); }
    let buffer = '', stderr = '', settled = false, advertised = null, sent = false;
    // `delivered` says whether the call ever reached the destination. A call
    // that was never sent can be placed somewhere else; a lost answer cannot.
    const done = value => { if (settled) return; settled = true; clearTimeout(timer); try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(value.ok ? value : { delivered: sent, ...value }); };
    const timer = setTimeout(() => done({ ok: false, code: 'TIMEOUT', message: 'The destination did not answer in time.', stderr }), timeoutMs);
    const send = message => { try { child.stdin.write(JSON.stringify(message) + '\n'); } catch { /* the close handler reports it */ } };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (stderr.length < 64 * 1024) stderr += chunk; });
    child.stdout.on('data', chunk => {
      buffer += chunk;
      while (buffer.includes('\n')) {
        const n = buffer.indexOf('\n'), line = buffer.slice(0, n);
        buffer = buffer.slice(n + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) return done({ ok: false, code: 'INITIALIZE_REFUSED', message: message.error.message || 'initialize refused', stderr });
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (message.id === 2) {
          advertised = Array.isArray(message.result?.tools) ? message.result.tools.map(row => row.name) : [];
          if (!advertised.includes(tool))
            return done({ ok: false, remote: true, code: 'FLEET_COMPUTER_TOOL_NOT_ADVERTISED', advertised,
              message: `The destination's capability profile does not advertise "${tool}".`, stderr });
          sent = true;
          send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool, arguments: parameters } });
        } else if (message.id === 3) {
          if (message.error) return done({ ok: false, remote: true, code: message.error.code === -32602 ? 'FLEET_COMPUTER_TOOL_REFUSED' : 'FLEET_COMPUTER_CALL_REFUSED',
            message: safeText(message.error.message, REFUSAL_MESSAGE_MAX) || 'The destination refused the call.', advertised, stderr });
          const structured = message.result?.structuredContent;
          // A tool error carries the destination's refusal as {error:{code,message}}
          // in structuredContent (mcp-server.js toolError). It is never a contract record.
          if (message.result?.isError === true) {
            const text = Array.isArray(message.result?.content) ? message.result.content.find(row => row?.type === 'text')?.text : null;
            const refusal = refusalIn(structured) || (typeof text === 'string' ? refusalIn(lastJsonObject(text)) : null);
            if (refusal) return done({ ok: false, refusal, advertised, stderr });
            return done({ ok: false, remote: true, code: 'FLEET_COMPUTER_CALL_REFUSED', message: 'The destination reported a tool error.', advertised, stderr });
          }
          if (structured !== undefined) return done({ ok: true, value: structured, advertised });
          const text = Array.isArray(message.result?.content) ? message.result.content.find(row => row?.type === 'text')?.text : null;
          if (typeof text === 'string') {
            try { return done({ ok: true, value: JSON.parse(text), advertised }); }
            catch { return done({ ok: false, remote: true, code: 'FLEET_COMPUTER_RESPONSE_INVALID', message: 'The destination answered with text that is not a contract record.', advertised, stderr }); }
          }
          if (message.result?.isError) return done({ ok: false, remote: true, code: 'FLEET_COMPUTER_CALL_REFUSED', message: 'The destination reported a tool error.', advertised, stderr });
          return done({ ok: false, remote: true, code: 'FLEET_COMPUTER_RESPONSE_INVALID', message: 'The destination answered with no readable result.', advertised, stderr });
        }
      }
    });
    child.on('error', error => done({ ok: false, code: error.code || 'SPAWN_FAILED', message: String(error.message || error), stderr }));
    child.on('close', (status, signal) => done({ ok: false, code: signal ? 'DISCONNECT_SIGNAL_' + signal : 'DISCONNECT',
      message: `The destination connection closed before answering (exit ${status}${signal ? ', signal ' + signal : ''}).`, stderr }));
    send({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fleet-computer-transport', version: '1' } } });
  });
}

/**
 * The registry transport the contract router uses.
 *
 * readRegistry: () => normalized registry (re-read on every list, so adding or
 * withdrawing a computer takes effect without restarting the hub).
 */
function createRegistryTransport({ readRegistry, env = process.env, stateRoot = null, now = () => new Date().toISOString(),
  sampleLocal = null, nowMs = Date.now, dispatchEnv = null, localAgents = null } = {}) {
  if (typeof readRegistry !== 'function') throw new TypeError('A computer registry reader is required.');
  const sampler = sampleLocal || resources.createResourceSampler();
  const resolvedInstanceRoot = (() => {
    try { return require('./worker-instance-mcps').findInstanceRoot({ env, stateRoot }); }
    catch { return null; }
  })();
  // A probe or dispatch command talks to ANOTHER installation. It must not
  // inherit this one's runtime state root, tool allowlist or host identity.
  const childEnv = dispatchEnv || Object.fromEntries(Object.entries(env)
    .filter(([name]) => !name.startsWith('TOOLSENABLED_') && !name.startsWith('HOST_SERVICE_')));
  // Remembered qualification refusals: a destination that cannot take a contract
  // is not retried on every placement, and the reason stays visible.
  const refusals = new Map();

  // THIS computer's own reading. One observation can come back unusable while the
  // computer is plainly able to run the work: a counter file that failed to open once,
  // or a measurement window the loaded host stretched. Nothing on another machine is
  // involved in taking it, so it is taken once more, immediately and bounded, and the
  // better of the two is kept. No value is invented: when both observations are
  // unusable the reading stays the honest unknown it is and placement reports it
  // (fleet-placement.js assess). Admission still decides whether a worker may launch.
  const localRank = state => (state === 'available' ? 2 : state === 'partial' ? 1 : 0);
  async function measureLocal() {
    const take = async () => resources.normalizeResources(await sampler(),
      { now: nowMs(), host: resources.hostIdentity() });
    const first = await take();
    if (first.state === 'available') return first;
    const again = await take();
    return localRank(again.state) >= localRank(first.state) ? again : first;
  }

  // How many agents THIS computer runs and how many its admission would carry now ({ running, capacity }), from the
  // hub that owns this transport. Placement passes a full computer over while another one has room
  // (fleet-placement.js atCapacity). Anything unreadable is left out: the computer is then ranked as before.
  async function localAgentUse() {
    if (typeof localAgents !== 'function') return null;
    try {
      const use = await localAgents();
      return use && Number.isSafeInteger(use.running) && use.running >= 0 && Number.isSafeInteger(use.capacity) && use.capacity >= 1
        ? { running: use.running, capacity: use.capacity } : null;
    } catch { return null; }
  }

  async function measureOne(row) {
    if (row.local) {
      const [measured, agents] = await Promise.all([measureLocal(), localAgentUse()]);
      return { reachable: true, resources: measured, ...(agents ? { agents } : {}) };
    }
    if (!row.probe) return { reachable: false, resources: resources.unknownResources('PROBE_NOT_CONFIGURED') };
    const result = await runBounded({ command: row.probe.command, args: row.probe.args, timeoutMs: row.probe.timeoutMs,
      env: childEnv, maxBytes: 262144 });
    if (!result.ok) return { reachable: false, resources: resources.unknownResources('REMOTE_SAMPLE_' + (result.code || 'FAILED')) };
    let parsed;
    try { parsed = JSON.parse(result.stdout.trim()); } catch { return { reachable: false, resources: resources.unknownResources('REMOTE_SAMPLE_PARSE_ERROR') }; }
    // The remote sampler reports its own host identity; keep it, never borrow ours.
    const host = parsed && typeof parsed === 'object' && parsed.host && typeof parsed.host === 'object' ? parsed.host : null;
    if (!host) return { reachable: true, resources: resources.unknownResources('REMOTE_SAMPLE_HOST_UNKNOWN') };
    return { reachable: true, resources: resources.normalizeResources(parsed, { now: nowMs(), host }) };
  }

  /** Every computer, including this one: what placement ranks. */
  async function measure(computerId) {
    const registry = readRegistry();
    const targets = computerId === undefined ? registry.computers : registry.computers.filter(row => row.computerId === computerId);
    const rows = await Promise.all(targets.map(async row => {
      const extraMeta = {
        ...(row.allowWorkers === false ? { allowWorkers: false } : {}),
        ...(row.workspaces ? { workspaces: row.workspaces } : {}),
        ...(row.connectedPairId ? { connectedPairId: row.connectedPairId } : {}),
        ...(row.platform ? { platform: row.platform } : {}),
        ...(row.folder ? { folder: row.folder } : {}),
      };
      if (!row.enrolled) return { computerId: row.computerId, binding: row.binding, runtimeRevision: row.runtimeRevision,
        ...extraMeta,
        enrolled: false, reachable: false, local: row.local, qualified: false, refusal: 'NOT_ENROLLED',
        resources: resources.unknownResources('NOT_ENROLLED'), lastSeenAt: null };
      if (row.allowWorkers === false) {
        const measured = row.probe ? await measureOne(row) : { reachable: false, resources: resources.unknownResources('WORKERS_DISABLED') };
        return { computerId: row.computerId, binding: row.binding, runtimeRevision: row.runtimeRevision,
          ...extraMeta,
          enrolled: true, reachable: measured.reachable, local: row.local,
          qualified: false, refusal: 'WORKERS_DISABLED',
          resources: measured.resources, lastSeenAt: measured.reachable ? now() : null };
      }
      const measured = await measureOne(row);
      const refusal = refusals.get(row.computerId) || null;
      return { computerId: row.computerId, binding: row.binding, runtimeRevision: row.runtimeRevision,
        ...extraMeta,
        enrolled: true, reachable: measured.reachable, local: row.local,
        qualified: refusal === null, ...(refusal ? { refusal } : {}),
        resources: measured.resources, ...(measured.agents ? { agents: measured.agents } : {}),
        lastSeenAt: measured.reachable ? now() : null };
    }));
    return rows;
  }

  async function call(peer, method, args) {
    const registry = readRegistry();
    const row = registry.computers.find(entry => entry.computerId === peer?.computerId);
    if (!row) throw fail('FLEET_V5_COMPUTER_UNKNOWN', 'The requested computerId is not in the computer registry.');
    if (!row.enrolled) throw fail('FLEET_V5_COMPUTER_NOT_ENROLLED', 'That computer is no longer enrolled here.');
    if (row.allowWorkers === false) throw fail('FLEET_V5_COMPUTER_WORKERS_DISABLED', 'Worker launches are disabled on that computer.');
    if (row.local) throw fail('FLEET_COMPUTER_LOCAL_DISPATCH', 'The local computer is served by its own native contract service.');
    const tool = DISPATCH_TOOL(method);
    if (tool === null) throw fail('FLEET_COMPUTER_METHOD_UNSUPPORTED', `Contract method "${method}" has no routed tool.`, { remote: true });
    if (row.dispatch.kind === 'json-stdio') {
      const activeScope = require('./fleet-workspace-scope').currentWorkspaceScope();
      const productTree = path.resolve(__dirname, '../../../../..');
      const effectiveInstanceRoot = resolvedInstanceRoot
        || (typeof env?.TESI_INSTANCE_ROOT === 'string' && env.TESI_INSTANCE_ROOT.trim() ? env.TESI_INSTANCE_ROOT.trim() : null)
        || (typeof env?.TEAA_INSTANCE_ROOT === 'string' && env.TEAA_INSTANCE_ROOT.trim() ? env.TEAA_INSTANCE_ROOT.trim() : null);
      const dispatchCallEnv = {
        ...childEnv,
        TESI_PRODUCT_TREE: productTree,
        ...(effectiveInstanceRoot ? { TESI_INSTANCE_ROOT: effectiveInstanceRoot, TEAA_INSTANCE_ROOT: effectiveInstanceRoot } : {}),
        ...(activeScope
          ? {
              TESI_WORKSPACE_SCOPE_JSON: JSON.stringify(activeScope),
              ...(activeScope.spaceId ? { TESI_WORKSPACE_ID: activeScope.spaceId } : {}),
              ...(activeScope.fencedFolder ? { TESI_WORKSPACE_FENCED_FOLDER: activeScope.fencedFolder } : {}),
            }
          : {}),
      };
      const result = await runBounded({ command: row.dispatch.command, args: [...row.dispatch.args, tool],
        timeoutMs: row.dispatch.timeoutMs, input: JSON.stringify(args ?? {}), env: dispatchCallEnv });
      if (!result.ok) {
        // A command that exited on its own with a printed refusal answered. A
        // timeout, signal (EXIT_null), spawn failure or oversized output did not.
        const refusal = /^EXIT_\d+$/.test(result.code) ? printedRefusal(result.stdout, result.stderr) : null;
        if (refusal) throw refusalError(tool, refusal);
        throw fail(result.code === 'TIMEOUT' ? 'FLEET_COMPUTER_DISPATCH_TIMEOUT' : 'FLEET_V5_COMPUTER_UNREACHABLE',
          `The destination did not answer ${tool} (${result.code}).`, { delivered: result.code === 'TIMEOUT' });
      }
      try { return JSON.parse(result.stdout); }
      catch { throw fail('FLEET_V5_REMOTE_RESPONSE_INVALID', 'The destination answered with text that is not a contract record.', { remote: true }); }
    }
    const result = await mcpCall({ command: row.dispatch.command, args: row.dispatch.args, timeoutMs: row.dispatch.timeoutMs,
      env: childEnv, tool, parameters: args ?? {} });
    if (result.ok) { refusals.delete(row.computerId); return result.value; }
    // A refusal of THIS operation (workspace, revision, owner...) is not a
    // qualification gap: it is not remembered against the computer.
    if (result.refusal) throw refusalError(tool, result.refusal);
    if (result.remote === true) {
      refusals.set(row.computerId, result.code);
      throw fail(result.code, result.message, { remote: true, ...(result.advertised ? { advertised: result.advertised } : {}) });
    }
    const tail = safeText(String(result.stderr || ''), 400, { tail: true });
    throw fail(result.code === 'TIMEOUT' ? 'FLEET_COMPUTER_DISPATCH_TIMEOUT' : 'FLEET_V5_COMPUTER_UNREACHABLE',
      `The destination did not answer ${tool} (${result.code}).${tail ? ' ' + tail : ''}`,
      { delivered: result.delivered === true });
  }

  async function readOutput(peer, relPath, { spaceId = null, fencedSubpath = null, maxBytes = 131072 } = {}) {
    const registry = readRegistry();
    const row = registry.computers.find(entry => entry.computerId === peer?.computerId);
    if (!row || !row.enrolled || row.local || row.dispatch?.kind !== 'json-stdio') {
      throw fail('FLEET_COMPUTER_OUTPUT_UNAVAILABLE', 'Peer output read is not configured for this computer.');
    }
    const baseArgs = row.dispatch.args.filter(arg => arg !== '--dispatch');
    const extraArgs = ['--read-output', String(relPath || '')];
    if (spaceId && !baseArgs.includes('--space-id')) extraArgs.push('--space-id', spaceId);
    if (fencedSubpath) extraArgs.push('--fenced-subpath', fencedSubpath);
    const result = await runBounded({
      command: row.dispatch.command,
      args: [...baseArgs, ...extraArgs],
      timeoutMs: Math.min(row.dispatch.timeoutMs || 60000, 60000),
      env: childEnv,
      maxBytes: Math.max(262144, maxBytes * 2 + 65536),
    });
    if (!result.ok) {
      throw fail('FLEET_COMPUTER_OUTPUT_READ_FAILED', `Could not read declared output from destination (${result.code || 'FAILED'}).`);
    }
    let parsed;
    try { parsed = JSON.parse(result.stdout.trim()); }
    catch { throw fail('FLEET_COMPUTER_OUTPUT_READ_FAILED', 'Destination returned unreadable output JSON.'); }
    if (!parsed || typeof parsed.base64 !== 'string') {
      throw fail('FLEET_COMPUTER_OUTPUT_READ_FAILED', 'Destination returned invalid output payload.');
    }
    const bytes = Buffer.from(parsed.base64, 'base64');
    if (bytes.length > maxBytes) {
      throw fail('FLEET_COMPUTER_OUTPUT_TOO_LARGE', 'Declared output exceeds maximum synchronized size.');
    }
    return bytes;
  }

  async function writeInput(peer, relPath, bytes, { spaceId = null, fencedSubpath = null, maxBytes = 131072 } = {}) {
    const registry = readRegistry();
    const row = registry.computers.find(entry => entry.computerId === peer?.computerId);
    if (!row || !row.enrolled || row.local || row.dispatch?.kind !== 'json-stdio') {
      throw fail('FLEET_COMPUTER_INPUT_WRITE_UNAVAILABLE', 'Peer input staging is not configured for this computer.');
    }
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
    if (buf.length > maxBytes) {
      throw fail('FLEET_COMPUTER_INPUT_TOO_LARGE', 'Declared input exceeds maximum synchronized size.');
    }
    const baseArgs = row.dispatch.args.filter(arg => arg !== '--dispatch');
    const extraArgs = ['--max-bytes', String(maxBytes), '--write-input', String(relPath || '')];
    if (spaceId && !baseArgs.includes('--space-id')) extraArgs.push('--space-id', spaceId);
    if (fencedSubpath) extraArgs.push('--fenced-subpath', fencedSubpath);
    const result = await runBounded({
      command: row.dispatch.command,
      args: [...baseArgs, ...extraArgs],
      timeoutMs: Math.min(row.dispatch.timeoutMs || 60000, 60000),
      input: JSON.stringify({ base64: buf.toString('base64') }) + '\n',
      env: childEnv,
      maxBytes: 262144,
    });
    if (!result.ok) {
      throw fail('FLEET_COMPUTER_INPUT_WRITE_FAILED', `Could not stage declared input on destination (${result.code || 'FAILED'}).`);
    }
    return { ok: true, bytes: buf.length };
  }

  // The contract router's catalog is a catalog of OTHER computers: this one is
  // served by its own native contract service and never introduced as a peer.
  const list = async computerId => (await measure(computerId)).filter(row => row.local !== true);

  return Object.freeze({ authoritativeCatalog: true, list, measure, call, readOutput, writeInput, forgetRefusal: id => refusals.delete(id), refusalFor: id => refusals.get(id) || null });
}

module.exports = Object.freeze({ createRegistryTransport, CONTRACT_TOOLS, mcpCall, runBounded });
