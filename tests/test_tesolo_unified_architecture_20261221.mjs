#!/usr/bin/env node
/**
 * Comprehensive verification suite for the TESolo <-> TEHarness Unified Runtime & Interop Architecture (2026-12-21):
 *   1. Unified context builder (`tesolo-runtime.mjs`): `<= 30,000`-byte (`12,500`-token) hard ceiling,
 *      SHA-256 deduplication, `12,288`-byte `AGENTS.md` cap, oversized (`> 65,536`-byte) ancestor skip,
 *      delta-only subsequent turns, and bounded compaction recovery.
 *   2. ToolsEnabled 1.0.50 API-only CLI launch specs (`codex`, `claude`, `antigravity`, `grok` — zero live
 *      Claude binary execution) + live `tesolo-mcp-server.mjs` stdio JSON-RPC (`NDJSON` + `Content-Length`)
 *      in `ACT` vs `READ` modes.
 *   3. Canonicalized loop guard (`./sample.txt` vs `././sample.txt` blocked at 4th call instead of 12 executions,
 *      cleared after mutating `edit_file`) + fast dead-endpoint failure (3 attempts, zero 32-attempt requeue cascade).
 *   4. Full live HTTP server round-trip (`POST /api/leads/:id/popout-tesolo` -> `<sid>.jsonl` + `actions.sqlite3` +
 *      `win-<token>.json` `adopt_token` -> `GET /api/tesolo/sessions` -> `POST /api/tesolo/join` ->
 *      `POST /api/tesolo/detach` -> `POST /api/tesolo/dock`) preserving messages, CLI `threadId`, and GPU
 *      `modelInstance` slot without reload, plus case-insensitive TUI & owned slash commands.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

delete process.env.TEHARNESS_MCP_CONFIG;
delete process.env.TEHARNESS_RUNTIME_OVERLAY;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const {
  MAX_ONBOARDING_BYTES,
  MAX_ONBOARDING_TOKENS,
  MAX_AGENT_DOC_BYTES,
  MAX_HISTORICAL_ANCESTOR_BYTES,
  buildUnifiedTesoloContext,
  createTesoloContextTracker,
} = await import(path.join(ROOT, 'server/lib/tesolo-runtime.mjs'));

const {
  buildDriverLaunchSpec,
  codexPermissionParams,
  FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS,
  LOCAL_TRANSPORT_RETRY_DELAYS_MS,
} = await import(path.join(ROOT, 'server/lib/engine-drivers.mjs'));

const {
  runTesoloTurn,
  canonicalizeToolCallSignature,
  isReadOnlyShellCommand,
  isMutatingToolCall,
  detectToolCallCycle,
  detectSlidingWindowToolLoop,
  normalizeStepProseForLoopCheck,
  detectRepeatedStepProse,
  DUPLICATE_TOOL_LOOP_BLOCKED_MSG,
  REPEATED_NARRATION_LOOP_BLOCKED_MSG,
} = await import(path.join(ROOT, 'server/lib/tesolo-agent.mjs'));

const { createDoctorEngine } = await import(path.join(ROOT, 'server/lib/doctor-engine.mjs'));

const { TEHARNESS_OWNED_COMMANDS } = await import(path.join(ROOT, 'server/lib/native-commands.mjs'));
const { resolveTesoloExecutable } = await import(path.join(ROOT, 'server/lib/tesolo-launcher.mjs'));
const {
  defaultDesktopLeaseOwner,
  collectDesktopLeaseEntries,
  publishDesktopInternalLease,
  createDesktopLeasePublisher,
} = await import(path.join(ROOT, 'server/lib/tesolo-dock.mjs'));
const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
const { healthyResources } = await import(path.join(ROOT, 'tests/fixture-resources.mjs'));
const { loadTui } = await import(path.join(ROOT, 'tests/ui-vm.mjs'));

function makeTempDir(t, prefix = 'tesolo-unified-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sseBody(chunks) {
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
}

function makeConnRefusedError() {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18199'), { code: 'ECONNREFUSED' }),
  });
}

async function waitUntil(fn, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(25);
  }
  throw new Error('Timed out waiting for condition');
}

test('1. Unified TESolo context builder enforces <=30,000B budget, SHA-256 dedup, >65KB ancestor skip, and delta-only turns', (t) => {
  assert.equal(MAX_ONBOARDING_BYTES, 30_000);
  assert.equal(MAX_ONBOARDING_TOKENS, 12_500);
  assert.equal(MAX_AGENT_DOC_BYTES, 12_288);
  assert.equal(MAX_HISTORICAL_ANCESTOR_BYTES, 65_536);

  const rootDir = makeTempDir(t, 'tesolo-ctx-');
  const childWorkspace = path.join(rootDir, 'project-alpha');
  fs.mkdirSync(childWorkspace, { recursive: true });

  // Oversized > 65,536-byte ancestor AGENTS.md archive MUST be skipped completely
  const ancestorMarker = 'HISTORICAL_ANCESTOR_ARCHIVE_MARKER_DO_NOT_DUMP';
  const bigAncestorContent = `# Legacy Historical Archive\n${ancestorMarker}\n${'A'.repeat(70_000)}\n`;
  fs.writeFileSync(path.join(rootDir, 'AGENTS.md'), bigAncestorContent, 'utf8');

  // Workspace AGENTS.md > 12,288 bytes with a duplicated rule section + unique workspace rule
  const sharedRuleSection = '## Shared Rule Alpha\nAlways run verification checks before marking a task complete.';
  const workspaceUnique = '## Workspace Specific Rule\nTarget the clean unified runtime endpoints.';
  const oversizedWorkspaceDoc = [
    sharedRuleSection,
    workspaceUnique,
    `## Large Notes\n${'B'.repeat(18_000)}`,
  ].join('\n\n');
  fs.writeFileSync(path.join(childWorkspace, 'AGENTS.md'), oversizedWorkspaceDoc, 'utf8');

  const tracker = createTesoloContextTracker();
  const sysPrompt = `TESolo Core System Prompt\n\n${sharedRuleSection}`;
  const bigOverlay = `## Global Overlay Rules\n${sharedRuleSection}\n\n${'G'.repeat(24_000)}`;

  // Turn 1 (Startup): unified package delivered once, <= 30,000 bytes, deduplicated, ancestor skipped
  const turn1 = buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-ctx-1',
    threadId: 'thread-1',
    cwd: childWorkspace,
    mode: 'ACT',
    provider: 'codex',
    systemPrompt: sysPrompt,
    overlayPrefix: bigOverlay,
    userPrompt: 'Implement unified context',
  });

  assert.equal(turn1.phase, 'startup');
  assert.equal(turn1.isFirstTurn, true);
  assert.equal(turn1.deltaOnly, false);
  assert.ok(turn1.byteLength <= MAX_ONBOARDING_BYTES, `Expected <= ${MAX_ONBOARDING_BYTES} bytes, got ${turn1.byteLength}`);
  assert.ok(turn1.estimatedTokens <= MAX_ONBOARDING_TOKENS, `Expected <= ${MAX_ONBOARDING_TOKENS} tokens, got ${turn1.estimatedTokens}`);
  assert.ok(!turn1.systemPrompt.includes(ancestorMarker), 'Oversized >65,536-byte ancestor AGENTS.md must be skipped');
  assert.equal(turn1.skippedAncestors.length, 1);
  assert.equal(turn1.skippedAncestors[0].reason, 'oversized_historical_ancestor');
  assert.ok(turn1.deduplicatedBlocks >= 2, `Expected >=2 duplicate blocks removed, got ${turn1.deduplicatedBlocks}`);
  const sharedOccurrences = turn1.systemPrompt.split('## Shared Rule Alpha').length - 1;
  assert.equal(sharedOccurrences, 1, 'Duplicate SHA-256 rule block must appear exactly once');
  assert.equal(turn1.prompt, 'Implement unified context');
  assert.equal(turn1.env.TESOLO_UNIFIED_CONTEXT, '1');
  assert.equal(turn1.env.TEHARNESS_API_ONLY, '1');

  // Turn 2 (Unchanged rules/docs): delta-only with ZERO re-injected onboarding bytes!
  const turn2 = buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-ctx-1',
    threadId: 'thread-1',
    cwd: childWorkspace,
    mode: 'ACT',
    provider: 'codex',
    systemPrompt: sysPrompt,
    overlayPrefix: bigOverlay,
    userPrompt: 'Now run unit tests',
  });
  assert.equal(turn2.phase, 'delta');
  assert.equal(turn2.isFirstTurn, false);
  assert.equal(turn2.deltaOnly, true);
  assert.equal(turn2.deltaContext, '');
  assert.equal(turn2.deltaByteLength, 0);
  assert.equal(turn2.prompt, 'Now run unit tests');

  // Turn 3 (Workspace AGENTS.md updated + board notice): delta carries ONLY the changed sections + user prompt!
  fs.writeFileSync(path.join(childWorkspace, 'AGENTS.md'), `${workspaceUnique}\n\n## Updated Rule\nCheck delta delivery.`, 'utf8');
  const turn3 = buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-ctx-1',
    threadId: 'thread-1',
    cwd: childWorkspace,
    mode: 'ACT',
    provider: 'codex',
    systemPrompt: sysPrompt,
    overlayPrefix: bigOverlay,
    boardNotice: '[Board Notice] Peer worker finished schema check.',
    userPrompt: 'Continue step 3',
  });
  assert.equal(turn3.phase, 'delta');
  assert.match(turn3.deltaContext, /Updated Workspace AGENTS\.md/);
  assert.match(turn3.deltaContext, /Check delta delivery/);
  assert.match(turn3.deltaContext, /Peer worker finished schema check/);
  assert.ok(!turn3.deltaContext.includes('GGGGGGGGGG'), 'Unchanged global rules must NOT be re-injected on delta turn');

  // Compaction: active rules + recovery summary + verbatim user prompts within <= 30,000 bytes!
  const compacted = buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-ctx-1',
    threadId: 'thread-1',
    cwd: childWorkspace,
    mode: 'ACT',
    provider: 'codex',
    systemPrompt: sysPrompt,
    overlayPrefix: bigOverlay,
    isCompaction: true,
    recoverySummary: `Completed deliverables 1 and 2.\n${'S'.repeat(14_000)}`,
    verbatimUserPrompts: ['Implement unified context', 'Now run unit tests', 'Continue step 3'],
    userPrompt: 'Resume after compaction',
  });
  assert.equal(compacted.phase, 'compaction');
  assert.ok(compacted.byteLength <= MAX_ONBOARDING_BYTES, `Compaction package exceeded 30,000B: ${compacted.byteLength}`);
  assert.match(compacted.compactionPackage, /Compaction Recovery Summary/);
  assert.match(compacted.compactionPackage, /Operator User Prompts \(verbatim\)/);
  assert.match(compacted.compactionPackage, /Implement unified context/);
});

test('2A. ToolsEnabled 1.0.50 API-only launch specs for codex, claude (mock/spec only), antigravity, and grok', (t) => {
  const dir = makeTempDir(t, 'tesolo-specs-');
  const wsDir = path.join(dir, 'ws');
  const stateDir = path.join(dir, 'state');
  const agyHome = path.join(dir, 'agy-home');
  const codexHome = path.join(dir, 'codex-home');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agyHome, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const baseMcpCatalog = path.join(stateDir, 'base-mcp.json');
  fs.writeFileSync(baseMcpCatalog, JSON.stringify({
    mcpServers: {
      knowledge: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      'shared-board': { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      tevault: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      telogins: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    },
  }), { mode: 0o600 });

  const unifiedPrompt = 'TESolo Unified System Prompt v1.0.50';

  // 1) Codex API-only spec
  const codexSpec = buildDriverLaunchSpec('codex', {
    apiOnly: true,
    unifiedSystemPrompt: unifiedPrompt,
    cwd: wsDir,
    mode: 'ACT',
    actPermission: 'full',
    configDir: codexHome,
    mcpConfigFile: baseMcpCatalog,
    stateDir,
  });
  assert.equal(codexSpec.env.TESOLO_UNIFIED_CONTEXT, '1');
  assert.equal(codexSpec.env.TEHARNESS_API_ONLY, '1');
  assert.ok(codexSpec.args.includes('project_doc_max_bytes=0'));
  assert.ok(codexSpec.args.includes(`developer_instructions=${JSON.stringify(unifiedPrompt)}`));
  assert.ok(codexSpec.args.includes('web_search="disabled"'));
  for (const disabledFeature of [
    'shell_tool', 'unified_exec', 'apps', 'browser_use', 'computer_use',
    'view_image', 'multi_agent', 'multi_agent_v2', 'plugins',
  ]) {
    const idx = codexSpec.args.indexOf(disabledFeature);
    assert.ok(idx > 0 && codexSpec.args[idx - 1] === '--disable', `Codex must pass --disable ${disabledFeature}`);
  }
  const skipIdx = codexSpec.args.indexOf('skip_host_skill_discovery');
  assert.ok(skipIdx > 0 && codexSpec.args[skipIdx - 1] === '--enable');
  assert.ok(!codexSpec.args.some((a) => a.includes('features.hooks=false')), 'Must NEVER disable hooks');
  assert.ok(codexSpec.args.some((a) => a.startsWith('mcp_servers.tesolo=')), 'Codex must register tesolo MCP server');
  assert.ok(codexSpec.args.some((a) => a.startsWith('mcp_servers.knowledge=')), 'Codex must retain knowledge MCP server');
  assert.deepEqual(
    codexPermissionParams('ACT', 'full', { apiOnly: true }),
    { sandbox: 'read-only', approvalPolicy: 'never' },
  );

  // 2) Claude API-only spec (pure launch-spec unit assertion — NEVER invokes live claude binary offline unit assertion!)
  const claudeHooks = { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'true' }] }] };
  const claudeSpec = buildDriverLaunchSpec('claude', {
    apiOnly: true,
    unifiedSystemPrompt: unifiedPrompt,
    appendSystemPrompt: 'LEGACY_APPEND_SHOULD_BE_REPLACED',
    cwd: wsDir,
    mode: 'ACT',
    actPermission: 'full',
    claudeHooks,
    mcpConfigFile: baseMcpCatalog,
    stateDir,
  });
  assert.equal(claudeSpec.env.TESOLO_UNIFIED_CONTEXT, '1');
  assert.equal(claudeSpec.env.TEHARNESS_API_ONLY, '1');
  assert.equal(claudeSpec.args[claudeSpec.args.indexOf('--tools') + 1], '');
  assert.equal(claudeSpec.args[claudeSpec.args.indexOf('--setting-sources') + 1], '');
  assert.ok(claudeSpec.args.includes('--disable-slash-commands'));
  assert.ok(claudeSpec.args.includes('--strict-mcp-config'));
  assert.ok(!claudeSpec.args.includes('--append-system-prompt'), '--system-prompt replaces --append-system-prompt in apiOnly mode');
  assert.ok(!claudeSpec.args.includes('--bare'), 'Must NEVER pass --bare');
  assert.equal(claudeSpec.args[claudeSpec.args.indexOf('--system-prompt') + 1], unifiedPrompt);
  const claudeSettingsStr = claudeSpec.args[claudeSpec.args.indexOf('--settings') + 1];
  assert.ok(!claudeSettingsStr.includes('disableAllHooks'), 'Must NEVER pass disableAllHooks');
  const claudeMcpFile = claudeSpec.args[claudeSpec.args.indexOf('--mcp-config') + 1];
  const claudeMcpJson = JSON.parse(fs.readFileSync(claudeMcpFile, 'utf8'));
  assert.ok(claudeMcpJson.mcpServers.tesolo, 'Claude MCP config must include tesolo server');
  assert.ok(claudeMcpJson.mcpServers.knowledge, 'Claude MCP config must retain knowledge server');

  // 3) Antigravity (agy) API-only spec
  const agyHooks = { BeforeAgent: [{ hooks: [{ type: 'command', command: 'true' }] }] };
  const agySpec = buildDriverLaunchSpec('antigravity', {
    apiOnly: true,
    unifiedSystemPrompt: unifiedPrompt,
    cwd: wsDir,
    mode: 'ACT',
    accountHome: agyHome,
    threadId: 'conv-agy-123',
    disableSubagents: true,
    agyHooks,
    mcpConfigFile: baseMcpCatalog,
    stateDir,
  });
  assert.equal(agySpec.env.TESOLO_UNIFIED_CONTEXT, '1');
  assert.equal(agySpec.env.TEHARNESS_API_ONLY, '1');
  assert.equal(agySpec.args[agySpec.args.indexOf('--agent') + 1], 'toolsenabled-tesolo-only');
  assert.ok(agySpec.args.includes('--disable-slash-commands'));
  assert.equal(agySpec.args[agySpec.args.indexOf('--conversation') + 1], 'conv-agy-123');
  assert.ok(agySpec.agyMcp?.stdio.some((s) => s.name === 'tesolo'), 'AGY MCP config must include tesolo');
  assert.ok(agySpec.agyHooks, 'AGY hooks preserved');
  const agyProfileFile = path.join(agyHome, '.gemini', 'config', 'agents', 'toolsenabled-tesolo-only.md');
  assert.ok(fs.existsSync(agyProfileFile), 'toolsenabled-tesolo-only.md written');
  const agyProfileText = fs.readFileSync(agyProfileFile, 'utf8');
  assert.match(agyProfileText, /name: "toolsenabled-tesolo-only"/);
  assert.match(agyProfileText, /tools: \[\]/);
  assert.match(agyProfileText, /mainAgent: true/);
  assert.match(agyProfileText, /subagent: false/);
  assert.match(agyProfileText, /commandExecutionPolicy: "off"/);
  assert.match(agyProfileText, /skills: \[\]/);
  assert.match(agyProfileText, /plugins: \[\]/);
  assert.ok(agyProfileText.includes(unifiedPrompt));

  // 4) Grok API-only spec
  const grokSpec = buildDriverLaunchSpec('grok', {
    apiOnly: true,
    unifiedSystemPrompt: unifiedPrompt,
    cwd: wsDir,
    mode: 'ACT',
    actPermission: 'full',
    mcpConfigFile: baseMcpCatalog,
    stateDir,
  });
  assert.equal(grokSpec.env.TESOLO_UNIFIED_CONTEXT, '1');
  assert.equal(grokSpec.env.TEHARNESS_API_ONLY, '1');
  assert.equal(grokSpec.env.GROK_SUBAGENTS, '0');
  assert.equal(grokSpec.env.GROK_MEMORY, '0');
  assert.equal(grokSpec.env.GROK_CAMPAIGNS, '0');
  assert.equal(grokSpec.env.GROK_CURSOR_MCPS_ENABLED, '0');
  assert.equal(grokSpec.env.GROK_CLAUDE_MCPS_ENABLED, '0');
  for (const flag of ['--no-auto-update', '--no-subagents', '--no-memory', '--disable-web-search', '--agent-profile']) {
    assert.ok(grokSpec.args.includes(flag), `Grok args missing ${flag}: ${grokSpec.args.join(' ')}`);
  }
  const grokProfilePath = grokSpec.args[grokSpec.args.indexOf('--agent-profile') + 1];
  assert.equal(grokProfilePath, path.join(stateDir, 'grok-profiles', 'grok-tesolo-only.md'));
  const grokProfileText = fs.readFileSync(grokProfilePath, 'utf8');
  assert.match(grokProfileText, /agentsMd: false/);
  assert.match(grokProfileText, /discoverSkills: false/);
  assert.match(grokProfileText, /injectDefaultTools: false/);
  assert.match(grokProfileText, /GrokBuild:search_tool/);
  assert.match(grokProfileText, /GrokBuild:use_tool/);
  assert.ok(grokProfileText.includes(unifiedPrompt));
  assert.ok(grokSpec.mcpServers.some((s) => s.name === 'tesolo'), 'Grok ACP mcpServers must include tesolo');
});

test('2B. Live tesolo-mcp-server.mjs stdio JSON-RPC (NDJSON + Content-Length) in ACT vs READ mode', async (t) => {
  const wsDir = makeTempDir(t, 'tesolo-mcp-stdio-');
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'alpha line\nbeta line\n', 'utf8');
  const serverScript = path.join(ROOT, 'server/lib/tesolo-mcp-server.mjs');

  async function withMcpChild(mode, fn) {
    const child = spawn(process.execPath, [serverScript, '--cwd', wsDir, '--mode', mode], {
      cwd: wsDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => {
      try { child.kill('SIGTERM'); } catch {}
    });

    let rawBuf = Buffer.alloc(0);
    const waiters = new Map();

    const deliver = (msg) => {
      if (msg && msg.id !== undefined && waiters.has(msg.id)) {
        const resolve = waiters.get(msg.id);
        waiters.delete(msg.id);
        resolve(msg);
      }
    };

    child.stdout.on('data', (chunk) => {
      rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      while (rawBuf.length > 0) {
        let ws = 0;
        while (ws < rawBuf.length && (rawBuf[ws] === 0x0d || rawBuf[ws] === 0x0a)) ws += 1;
        if (ws > 0) rawBuf = rawBuf.subarray(ws);
        if (!rawBuf.length) break;

        const head = rawBuf.subarray(0, Math.min(48, rawBuf.length)).toString('ascii');
        if (/^Content-Length:/i.test(head)) {
          const sep = rawBuf.indexOf('\r\n\r\n');
          if (sep < 0) break;
          const m = /Content-Length:\s*(\d+)/i.exec(rawBuf.subarray(0, sep).toString('ascii'));
          const len = Number(m[1]);
          if (rawBuf.length < sep + 4 + len) break;
          const body = rawBuf.subarray(sep + 4, sep + 4 + len).toString('utf8');
          rawBuf = rawBuf.subarray(sep + 4 + len);
          deliver(JSON.parse(body));
          continue;
        }
        const nl = rawBuf.indexOf(0x0a);
        if (nl < 0) break;
        const line = rawBuf.subarray(0, nl).toString('utf8').trim();
        rawBuf = rawBuf.subarray(nl + 1);
        if (line) deliver(JSON.parse(line));
      }
    });

    let nextId = 1;
    const rpc = (method, params = {}, framing = 'ndjson') => {
      const id = nextId++;
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      const p = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`MCP RPC timeout on ${method}`));
        }, 8_000);
        timer.unref?.();
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
      if (framing === 'content-length') {
        child.stdin.write(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`);
      } else {
        child.stdin.write(`${payload}\n`);
      }
      return p;
    };

    try {
      await fn({ rpc, child });
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.once('close', resolve));
    }
  }

  // ACT mode: NDJSON + Content-Length framing, read_file, edit_file / workspace_patch_file, run_command / computer_exec
  await withMcpChild('ACT', async ({ rpc, child }) => {
    const initRes = await rpc('initialize', { protocolVersion: '2024-11-05' }, 'content-length');
    assert.equal(initRes.result.serverInfo.name, 'tesolo');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

    const listed = await rpc('tools/list', {}, 'ndjson');
    const names = listed.result.tools.map((tool) => tool.name);
    for (const expected of [
      'read_file', 'write_file', 'edit_file', 'list_dir', 'glob_files', 'grep_search', 'run_command',
      'workspace_read_file', 'workspace_write_file', 'workspace_patch_file', 'workspace_list', 'workspace_glob', 'workspace_search', 'computer_exec',
    ]) {
      assert.ok(names.includes(expected), `ACT tools/list missing ${expected}`);
    }

    const r1 = await rpc('tools/call', { name: 'read_file', arguments: { path: './hello.txt' } }, 'ndjson');
    assert.equal(r1.result.isError, false);
    assert.match(r1.result.content[0].text, /alpha line/);

    const patched = await rpc('tools/call', {
      name: 'workspace_patch_file',
      arguments: { path: 'hello.txt', oldText: 'beta line', newText: 'gamma patched line' },
    }, 'content-length');
    assert.equal(patched.result.isError, false);
    assert.match(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'), /gamma patched line/);

    const cmdRes = await rpc('tools/call', {
      name: 'run_command',
      arguments: { command: 'printf "tesolo-exec-ok"' },
    }, 'ndjson');
    assert.equal(cmdRes.result.isError, false);
    assert.match(cmdRes.result.content[0].text, /tesolo-exec-ok/);
  });

  // READ mode: mutating tools omitted from tools/list AND hard-blocked on tools/call!
  await withMcpChild('READ', async ({ rpc }) => {
    await rpc('initialize', { protocolVersion: '2024-11-05' });
    const listed = await rpc('tools/list');
    const names = listed.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('workspace_read_file'));
    assert.ok(!names.includes('edit_file'), 'READ tools/list must omit edit_file');
    assert.ok(!names.includes('run_command'), 'READ tools/list must omit run_command');

    const editBlocked = await rpc('tools/call', {
      name: 'edit_file',
      arguments: { path: 'hello.txt', target: 'alpha line', replacement: 'mutated' },
    });
    assert.equal(editBlocked.result.isError, true);
    assert.match(editBlocked.result.content[0].text, /Permission denied/);

    const cmdBlocked = await rpc('tools/call', {
      name: 'run_command',
      arguments: { command: 'echo should_not_run' },
    });
    assert.equal(cmdBlocked.result.isError, true);
    assert.match(cmdBlocked.result.content[0].text, /Permission denied/);
  });
});

test('3A. Canonicalized loop guard blocks ./sample.txt vs ././sample.txt on 4th call (3 real reads, not 12) and resets on mutation', async (t) => {
  const wsDir = makeTempDir(t, 'tesolo-loop-guard-');
  const sampleFile = path.join(wsDir, 'sample.txt');
  fs.writeFileSync(sampleFile, 'value = 1\n', 'utf8');

  // Verify canonical signature equivalence across path spellings and key order
  const sigA = canonicalizeToolCallSignature({ name: 'read_file', rawArguments: '{"path":"./sample.txt"}' }, wsDir);
  const sigB = canonicalizeToolCallSignature({ name: 'read_file', rawArguments: '{"path":"././sample.txt"}' }, wsDir);
  const sigC = canonicalizeToolCallSignature({ name: 'workspace_read_file', rawArguments: '{"file_path":"sample.txt"}' }, wsDir);
  assert.equal(sigA, sigB);
  assert.equal(sigB, sigC);

  let stepNum = 0;
  const variantPaths = ['./sample.txt', '././sample.txt', 'sample.txt', './sample.txt', '././sample.txt'];
  const toolResults = [];
  let sawToolsStrippedOnFinalStep = false;

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    stepNum += 1;
    if (stepNum <= 5) {
      const p = variantPaths[stepNum - 1];
      return new Response(sseBody([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_loop_${stepNum}`,
                type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ path: p }) },
              }],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    sawToolsStrippedOnFinalStep = !Array.isArray(body.tools) || body.tools.length === 0;
    return new Response(sseBody([
      { choices: [{ delta: { content: 'Synthesized final answer from existing read output.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const res = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:19100/v1',
    model: 'fixture-qwen',
    prompt: 'Inspect sample.txt',
    cwd: wsDir,
    mode: 'ACT',
    promptAuth: false,
    fetchImpl,
    onToolResult: (ev) => toolResults.push(ev),
  });

  assert.equal(res.ok, true, res.error);
  assert.match(res.text, /Synthesized final answer/);
  const realExecutions = res.toolCalls.filter((c) => !c.blockedByLoopGuard);
  const blockedCalls = res.toolCalls.filter((c) => c.blockedByLoopGuard);
  assert.equal(realExecutions.length, 3, `Expected exactly 3 real read_file executions (not 12!), got ${realExecutions.length}`);
  assert.equal(blockedCalls.length, 2, '4th and 5th calls must be blocked before execution');
  assert.equal(toolResults[3].ok, false);
  assert.equal(toolResults[3].output, DUPLICATE_TOOL_LOOP_BLOCKED_MSG);
  assert.equal(sawToolsStrippedOnFinalStep, true, '5th repeat must set activeToolDefs=[] for clean final synthesis');

  // Verify mutating edit_file clears read-only signatures so legitimate read -> edit -> re-read works cleanly!
  let mutStep = 0;
  const mutFetch = async () => {
    mutStep += 1;
    const seq = [
      { name: 'read_file', args: { path: './sample.txt' } },
      { name: 'read_file', args: { path: '././sample.txt' } },
      { name: 'edit_file', args: { path: 'sample.txt', target: 'value = 1', replacement: 'value = 2' } },
      { name: 'read_file', args: { path: './sample.txt' } },
      { name: 'read_file', args: { path: '././sample.txt' } },
    ];
    if (mutStep <= seq.length) {
      const item = seq[mutStep - 1];
      return new Response(sseBody([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_mut_${mutStep}`,
                type: 'function',
                function: { name: item.name, arguments: JSON.stringify(item.args) },
              }],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(sseBody([
      { choices: [{ delta: { content: 'Updated and verified value = 2.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const mutRes = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:19100/v1',
    model: 'fixture-qwen',
    prompt: 'Update sample.txt',
    cwd: wsDir,
    mode: 'ACT',
    promptAuth: false,
    fetchImpl: mutFetch,
  });
  assert.equal(mutRes.ok, true);
  assert.equal(mutRes.toolCalls.filter((c) => c.blockedByLoopGuard).length, 0, 'Mutating edit_file must clear read-only loop signatures');
  assert.match(fs.readFileSync(sampleFile, 'utf8'), /value = 2/);
});

test('3B. Fast dead-endpoint failure completes in 3 attempts with zero 32-attempt requeue multiplication', async (t) => {
  assert.deepEqual([...FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS], [2_000, 4_000]);
  assert.ok(LOCAL_TRANSPORT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) >= 60_000);

  const dir = makeTempDir(t, 'tesolo-dead-ep-');
  let attempts = 0;
  const fetchImpl = async (url) => {
    if (!String(url).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ ok: false }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    attempts += 1;
    throw makeConnRefusedError();
  };

  const srv = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(dir, 'state'),
    defaultWorkspace: dir,
    execMode: 'live-cli',
    quiet: true,
    probeVersionsOnStart: false,
    attachConnectors: false,
    readResources: healthyResources,
    resourceCheckIntervalMs: 50,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    doctorRunAgent: async () => ({ ok: true, mode: 'live-cli', text: 'Diagnosed dead local endpoint.' }),
    runtimeOverlayPath: false,
    fetchImpl,
    // Fast 2-retry schedule matching FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS arity (3 total attempts)
    transportRetryDelaysMs: [10, 20],
    transientTurnRetryDelaysMs: [30, 30, 30],
  });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen();

  const api = async (p, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  await api('/api/telogins', {
    action: 'add_custom_provider',
    id: 'dead-local',
    kind: 'api-key',
    label: 'Dead Local Slot',
    preset: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:18199/v1',
    model: 'fixture-local-model',
  });
  const created = await api('/api/leads', {
    name: 'DeadEndpointLead',
    provider: 'custom',
    customProviderId: 'dead-local',
    model: 'fixture-local-model',
    mode: 'ACT',
    workspace: dir,
  });
  const leadId = created.json.lead.id;

  await api(`/api/leads/${leadId}/message`, { text: 'Ping dead endpoint', mode: 'ACT' });

  const settledLead = await waitUntil(async () => {
    const st = await api('/api/state');
    const lead = (st.json.leads || []).find((l) => l.id === leadId);
    const msg = lead?.messages?.find((m) => m.role === 'assistant' && !m.streaming && m.turnFailed !== undefined);
    return msg ? { lead, msg } : null;
  }, 6_000);

  // Wait an extra 120ms beyond transientTurnRetryDelaysMs (30ms) to confirm ZERO Guard 2 requeue multiplication!
  await sleep(120);
  assert.equal(attempts, 3, `Expected exactly 3 attempts (1 initial + 2 retries), got ${attempts}`);
  assert.equal(settledLead.msg.turnFailed, true);
  assert.equal(settledLead.msg.autoRetryScheduled, undefined, 'Must NOT schedule Guard 2 requeue cascade after exhausting 3-attempt dead-endpoint check');
  assert.equal(settledLead.lead.queue?.count || 0, 0);
});

test('4. Full live HTTP server round-trip: popout-tesolo -> sessions -> join -> detach -> dock preserving messages, CLI threadId, and GPU slot lease without reload + slash commands', async (t) => {
  const dir = makeTempDir(t, 'tesolo-dock-rt-');
  const stateDir = path.join(dir, 'state');
  const wsDir = path.join(dir, 'workspace');
  const tesoloStateDir = path.join(dir, 'tesolo-state');
  const hermesHome = path.join(dir, 'hermes-home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(tesoloStateDir, { recursive: true });
  fs.mkdirSync(hermesHome, { recursive: true });

  // Mock instance-runner logging every invocation to verify zero-reload GPU handoff order (attach adoptToken BEFORE detach leadId, and NEVER --stop-if-last!)
  const runnerLogFile = path.join(dir, 'runner-calls.jsonl');
  const mockRunnerScript = path.join(dir, 'mock-instance-runner.mjs');
  fs.writeFileSync(mockRunnerScript, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(runnerLogFile)}, JSON.stringify(args) + '\\n');
const cmd = args[0];
const slotIdx = args.indexOf('--slot');
const slot = slotIdx >= 0 ? Number(args[slotIdx + 1]) : 3;
if (cmd === 'attach') {
  process.stdout.write(JSON.stringify({ ok: true, attached: true, slot, target: 'l4', allocation_id: 'alloc-slot-3', attachment_id: 'att-' + Date.now() }) + '\\n');
} else if (cmd === 'detach') {
  process.stdout.write(JSON.stringify({ ok: true, detached: true, stopped_slot: false, still_assigned: ['handoff'] }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ ok: true, slots: { 3: { slot: 3, active: true, healthy: true, target: 'l4', allocation_id: 'alloc-slot-3', instance_slots: 2 } } }) + '\\n');
}
`, { mode: 0o755 });

  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: mockRunnerScript,
    hermesHome,
    desktopBaseUrl: 'http://127.0.0.1:19100/v1',
  }), { mode: 0o600 });

  const srv = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: wsDir,
    tesoloStateDir,
    hermesHome,
    execMode: 'live-cli',
    quiet: true,
    readResources: healthyResources,
    resourceCheckIntervalMs: 50,
    probeVersionsOnStart: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    doctorRunAgent: async () => ({ ok: true, mode: 'live-cli', text: 'Mock doctor.' }),
    runtimeOverlayPath: false,
    fetchImpl: async (reqUrl) => {
      if (String(reqUrl).endsWith('/chat/completions')) {
        return new Response(sseBody([
          { choices: [{ delta: { content: 'GPU slot 3 response verified.' }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen();

  const api = async (p, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  // --- Part A: GPU-bound lead round-trip (Colab Slot 3, allocation alloc-slot-3) ---
  const attached = await api('/api/instances/attach', {
    slot: 3,
    target: 'l4',
    allocationId: 'alloc-slot-3',
    modelFamily: 'qwen4-35b',
    leadName: 'GPU Quant Lead',
    leadAction: 'spawn',
    workspace: wsDir,
  });
  assert.equal(attached.status, 200, JSON.stringify(attached.json));
  const gpuLeadId = attached.json.lead.id;

  // Run a live turn on the GPU lead so it has real user + assistant messages
  await api(`/api/leads/${gpuLeadId}/message`, { text: 'Verify tensor layout on slot 3', mode: 'ACT' });
  await waitUntil(async () => {
    const st = await api('/api/state');
    const l = st.json.leads.find((x) => x.id === gpuLeadId);
    return l?.messages?.some((m) => m.role === 'assistant' && !m.streaming && /GPU slot 3 response verified/.test(m.text || '')) ? l : null;
  });

  // 1) Pop out GPU lead -> POST /api/leads/:id/popout-tesolo
  const popGpu = await api(`/api/leads/${gpuLeadId}/popout-tesolo`, { spawnWindow: false });
  assert.equal(popGpu.status, 200, JSON.stringify(popGpu.json));
  assert.equal(popGpu.json.ok, true);
  const gpuSid = popGpu.json.sid;
  const adoptToken = popGpu.json.adoptToken;
  assert.match(gpuSid, /^[a-f0-9]{24}$/);
  assert.ok(adoptToken, 'GPU popout must mint adoptToken');
  assert.ok(fs.existsSync(popGpu.json.chatPath), '<sid>.jsonl written');
  assert.equal(fs.statSync(popGpu.json.chatPath).mode & 0o777, 0o600, '<sid>.jsonl must have 0600 permissions');

  // Verify <sid>.jsonl transcript contents
  const jsonlRows = fs.readFileSync(popGpu.json.chatPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(jsonlRows.length, 1);
  assert.equal(jsonlRows[0].user, 'Verify tensor layout on slot 3');
  assert.match(jsonlRows[0].answer, /GPU slot 3 response verified/);

  // Verify actions.sqlite3 (`saved_chats` + `chats`) via python3 stdlib sqlite3
  const dbCheck = spawnSync('python3', [
    '-I', '-c',
    'import json, sqlite3, sys; db=sqlite3.connect(sys.argv[1]); '
    + 'sc=db.execute("SELECT chat, workspace, label FROM saved_chats WHERE chat=?", (sys.argv[2],)).fetchone(); '
    + 'ch=db.execute("SELECT domain, chat FROM chats WHERE chat=?", (sys.argv[2],)).fetchone(); '
    + 'print(json.dumps({"saved": sc, "chat": ch}))',
    path.join(tesoloStateDir, 'actions.sqlite3'),
    gpuSid,
  ], { encoding: 'utf8' });
  assert.equal(dbCheck.status, 0, dbCheck.stderr);
  const dbRows = JSON.parse(dbCheck.stdout.trim());
  assert.equal(dbRows.saved[0], gpuSid);
  assert.equal(dbRows.saved[2], 'GPU Quant Lead');
  assert.equal(dbRows.chat[1], gpuSid);

  // Verify win-<token>.json and <sid>.json (`window_pid: 0`, `adopt_token: <token>`, `session_id` + `sid`)
  const winTokenFile = path.join(hermesHome, 'window-instances', `win-${adoptToken}.json`);
  const sidWinFile = path.join(hermesHome, 'window-instances', `${gpuSid}.json`);
  assert.ok(fs.existsSync(winTokenFile), 'win-<token>.json must exist');
  assert.ok(fs.existsSync(sidWinFile), '<sid>.json must exist');
  const winRec = JSON.parse(fs.readFileSync(winTokenFile, 'utf8'));
  assert.equal(winRec.window_pid, 0);
  assert.equal(winRec.adopt_token, adoptToken);
  assert.equal(winRec.sid, gpuSid);
  assert.equal(winRec.session_id, gpuSid);
  assert.equal(winRec.slot, 3);
  assert.equal(winRec.allocation_id, 'alloc-slot-3');
  assert.ok(!String(popGpu.json.launchCommand || '').includes('TESOLO_WINDOW_PID=$$'), 'Popout launchCommand must NOT set TESOLO_WINDOW_PID=$$ (would bypass adoption)');
  assert.ok(String(popGpu.json.launchCommand || '').includes('unset TESOLO_WINDOW_PID'), 'Popout launchCommand must clear inherited window PIDs before adoption');
  assert.notEqual(winRec.model, 'qwen-personal-1', 'Must not hardcode personal model fallback');

  // Verify resolveTesoloExecutable prefers bundled bin/tesolo.mjs by default, and checks
  // current/tesolo_native.py before legacy tesolo_native.py when TEHARNESS_USE_EXTERNAL_TESOLO=1
  const fakeHome = makeTempDir(t, 'tesolo-exe-home-');
  const curPy = path.join(fakeHome, '.local', 'share', 'tesolo', 'current', 'tesolo_native.py');
  const legPy = path.join(fakeHome, '.local', 'share', 'tesolo', 'tesolo_native.py');
  fs.mkdirSync(path.dirname(curPy), { recursive: true });
  fs.writeFileSync(curPy, '# current\n');
  fs.writeFileSync(legPy, '# legacy\n');
  const bundledTesoloBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tesolo.mjs');
  const bundledExe = resolveTesoloExecutable({ HOME: fakeHome, PATH: '' });
  assert.equal(bundledExe.command, process.execPath);
  assert.deepEqual(bundledExe.prefixArgs, [bundledTesoloBin]);
  const resolvedExe = resolveTesoloExecutable({ HOME: fakeHome, PATH: '', TEHARNESS_USE_EXTERNAL_TESOLO: '1' });
  assert.match(resolvedExe.command, /(?:^|[\\/])python3?(?:\.exe)?$/i);
  assert.deepEqual(resolvedExe.prefixArgs, ['-EsB', curPy]);

  // Verify runner call order: attach adoptToken BEFORE detach gpuLeadId, and NEVER --stop-if-last!
  const runnerCalls = fs.readFileSync(runnerLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const adoptAttachIdx = runnerCalls.findIndex((a) => a[0] === 'attach' && a.includes(adoptToken));
  const leadDetachIdx = runnerCalls.findIndex((a) => a[0] === 'detach' && a.includes(gpuLeadId));
  assert.ok(adoptAttachIdx >= 0, `Expected attach --window-id ${adoptToken}, got ${JSON.stringify(runnerCalls)}`);
  assert.ok(leadDetachIdx > adoptAttachIdx, 'Must attach adoptToken BEFORE detaching TEHarness leadId');
  assert.ok(!runnerCalls[leadDetachIdx].includes('--stop-if-last'), 'Pop-out detach must NEVER pass --stop-if-last');

  // 2) GET /api/tesolo/sessions
  const listed = await api('/api/tesolo/sessions');
  assert.equal(listed.status, 200);
  const foundGpuSession = listed.json.sessions.find((s) => s.sid === gpuSid);
  assert.ok(foundGpuSession, 'GET /api/tesolo/sessions must list popped-out session');
  assert.equal(foundGpuSession.title, 'GPU Quant Lead');

  // 3) POST /api/tesolo/join (live-links without double-claiming GPU slot!)
  const runnerCallsBeforeJoin = fs.readFileSync(runnerLogFile, 'utf8').trim().split('\n').length;
  const joined = await api('/api/tesolo/join', { sid: gpuSid, pid: process.pid });
  assert.equal(joined.status, 200, JSON.stringify(joined.json));
  assert.equal(joined.json.ok, true);
  assert.equal(joined.json.mode, 'linked');
  assert.ok(joined.json.leadId);
  assert.ok(joined.json.services?.mcpConfigFile, 'join must return shared mcpConfigFile');
  assert.equal(joined.json.lead.tesoloLink.sid, gpuSid);
  assert.equal(joined.json.lead.tesoloLink.mode, 'linked');
  const runnerCallsAfterJoin = fs.readFileSync(runnerLogFile, 'utf8').trim().split('\n').length;
  assert.equal(runnerCallsAfterJoin, runnerCallsBeforeJoin, 'POST /api/tesolo/join must NOT double-claim GPU slot');

  // 4) POST /api/tesolo/detach (unlinks & archives shadow linked lead, never stopping GPU)
  const detached = await api('/api/tesolo/detach', { sid: gpuSid });
  assert.equal(detached.status, 200);
  assert.equal(detached.json.ok, true);
  assert.equal(detached.json.archivedShadowLead, true);
  const runnerCallsAfterDetach = fs.readFileSync(runnerLogFile, 'utf8').trim().split('\n').length;
  assert.equal(runnerCallsAfterDetach, runnerCallsBeforeJoin, 'POST /api/tesolo/detach must NEVER stop or detach GPU');

  // Simulate active standalone TESolo window file to verify active-windows/<sid>.docked.json signal on dock!
  const activeWinDir = path.join(tesoloStateDir, 'active-windows');
  fs.mkdirSync(activeWinDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(activeWinDir, `${gpuSid}.json`), JSON.stringify({
    sid: gpuSid,
    pid: process.pid,
    alive: true,
    cwd: wsDir,
  }), { mode: 0o600 });

  // 5) POST /api/tesolo/dock (re-acquires TEHarness GPU lease & restores focused lead + messages + modelInstance!)
  const dockedGpu = await api('/api/tesolo/dock', { sid: gpuSid });
  assert.equal(dockedGpu.status, 200, JSON.stringify(dockedGpu.json));
  assert.equal(dockedGpu.json.ok, true);
  assert.equal(dockedGpu.json.handoffLease, true);
  assert.equal(dockedGpu.json.state.activeLeadId, dockedGpu.json.leadId);
  assert.equal(dockedGpu.json.lead.modelInstance.slot, 3);
  assert.equal(Boolean(dockedGpu.json.lead.modelInstance.detached), false);
  assert.equal(dockedGpu.json.lead.modelInstance.allocationId, 'alloc-slot-3');
  assert.equal(dockedGpu.json.lead.messages.length, 2);
  assert.equal(dockedGpu.json.lead.messages[0].text, 'Verify tensor layout on slot 3');
  assert.match(dockedGpu.json.lead.messages[1].text, /GPU slot 3 response verified/);
  assert.ok(fs.existsSync(path.join(activeWinDir, `${gpuSid}.docked.json`)), 'active-windows/<sid>.docked.json written');

  // --- Part B: CLI lead round-trip preserving CLI threadId across popout -> dock ---
  const cliSid = 'abcdef0123456789abcdef01';
  const dockedCli = await api('/api/tesolo/dock', {
    sid: cliSid,
    name: 'Codex Arch Lead',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    threadId: 'thread-codex-preserve-99',
    cwd: wsDir,
    messages: [
      { role: 'user', content: 'Audit unified runtime' },
      { role: 'assistant', content: 'Unified runtime verified clean.' },
    ],
  });
  assert.equal(dockedCli.status, 200);
  assert.equal(dockedCli.json.lead.provider, 'codex');
  assert.equal(dockedCli.json.lead.threadId, 'thread-codex-preserve-99');
  assert.equal(dockedCli.json.lead.cliSessionId, 'thread-codex-preserve-99');

  // Pop out the CLI lead via alias `/api/leads/:id/detach-teharness` and dock back from disk by sid alone!
  const popCli = await api(`/api/leads/${dockedCli.json.leadId}/detach-teharness`, { spawnWindow: false });
  assert.equal(popCli.status, 200);
  assert.equal(popCli.json.sid, cliSid);
  assert.ok(popCli.json.chatPath.includes(path.join('chats', 'codex', `${cliSid}.jsonl`)));

  const redockedCli = await api('/api/tesolo/dock', { sid: cliSid });
  assert.equal(redockedCli.status, 200);
  assert.equal(redockedCli.json.lead.provider, 'codex');
  assert.equal(redockedCli.json.lead.threadId, 'thread-codex-preserve-99');
  assert.equal(redockedCli.json.lead.cliSessionId, 'thread-codex-preserve-99');
  assert.equal(redockedCli.json.lead.messages.length, 2);
  assert.equal(redockedCli.json.lead.messages[0].text, 'Audit unified runtime');
  assert.equal(redockedCli.json.lead.messages[1].text, 'Unified runtime verified clean.');

  // Verify top-level fallback fields (slot, windowToken, providerSession.thread) without nested windowInstance/threadId
  const fallbackSid = 'fedcba9876543210fedcba98';
  const dockedFallbackCli = await api('/api/tesolo/dock', {
    sid: fallbackSid,
    name: 'Fallback Thread Lead',
    provider: 'codex',
    cwd: wsDir,
    providerSession: { name: 'codex', thread: 'thread-fallback-77' },
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
  });
  assert.equal(dockedFallbackCli.status, 200);
  assert.equal(dockedFallbackCli.json.lead.threadId, 'thread-fallback-77');

  const fallbackGpuSid = '11223344556677889900aabb';
  const fallbackTok = 'tokfallbackslot3';
  fs.writeFileSync(path.join(hermesHome, 'window-instances', `win-${fallbackTok}.json`), JSON.stringify({
    window_token: fallbackTok,
    window_pid: process.pid,
    slot: 3,
    target: 'l4',
    allocation_id: 'alloc-slot-3',
  }));
  const dockedFallbackGpu = await api('/api/tesolo/dock', {
    sid: fallbackGpuSid,
    name: 'Fallback GPU Lead',
    provider: 'local',
    slot: 3,
    target: 'l4',
    windowToken: fallbackTok,
    allocationId: 'alloc-slot-3',
    cwd: wsDir,
    messages: [{ role: 'user', content: 'gpu hi' }, { role: 'assistant', content: 'gpu hello' }],
  });
  assert.equal(dockedFallbackGpu.status, 200);
  assert.equal(dockedFallbackGpu.json.lead.modelInstance.slot, 3);
  assert.equal(dockedFallbackGpu.json.handoffLease, true);
  const updatedFallbackWin = JSON.parse(fs.readFileSync(path.join(hermesHome, 'window-instances', `win-${fallbackTok}.json`), 'utf8'));
  assert.equal(updatedFallbackWin.skip_stop_on_release, true);

  // --- Part C: Owned commands & case-insensitive TUI handleSlashCommand ---
  for (const cmd of ['/join-teharness', '/detach-teharness', '/dock-teharness', '/pop-out', '/pop-in']) {
    assert.ok(TEHARNESS_OWNED_COMMANDS.has(cmd), `TEHARNESS_OWNED_COMMANDS must include ${cmd}`);
  }

  const unrefd = (fn) => (cb, ms, ...rest) => { const h = fn(cb, ms, ...rest); h?.unref?.(); return h; };
  const tuiCalls = [];
  const tui = loadTui({
    createAwayView: () => ({ banner: null, dismiss() {}, saveExit() {}, scroll() { return false; } }),
    fetch: async (reqUrl, init) => {
      const p = new URL(String(reqUrl), 'http://127.0.0.1:46281').pathname;
      const method = init?.method || 'GET';
      tuiCalls.push({ method, path: p, body: init?.body ? JSON.parse(init.body) : null });
      if (p === '/api/tesolo/sessions') {
        return Response.json({ ok: true, sessions: [{ sid: cliSid, title: 'Codex Arch Lead', active: true }] });
      }
      if (p === '/api/tesolo/dock') {
        return Response.json({ ok: true, sid: cliSid, leadId: 'lead-docked-1', leadName: 'Codex Arch Lead' });
      }
      if (p.endsWith('/popout-tesolo')) {
        return Response.json({ ok: true, sid: cliSid, spawnedWindow: true, launchCommand: 'tesolo --resume ' + cliSid });
      }
      return Response.json({ ok: true });
    },
    globals: {
      setInterval: unrefd(setInterval),
      clearInterval,
      setTimeout: unrefd(setTimeout),
      clearTimeout,
    },
  });
  tui.applyHubState({
    execMode: 'live-cli',
    activeLeadId: 'lead-tui-1',
    leads: [{ id: 'lead-tui-1', name: 'TUI Lead', provider: 'codex', status: 'ready', messages: [] }],
  });

  await tui.handleSlashCommand('/JOIN-TEHARNESS');
  assert.equal(tuiCalls.at(-1).path, '/api/tesolo/sessions');

  await tui.handleSlashCommand('/dock-TEHarness #1');
  assert.equal(tuiCalls.at(-1).path, '/api/tesolo/dock');
  assert.equal(tuiCalls.at(-1).body.sid, cliSid);

  await tui.handleSlashCommand('/detach-TEHarness');
  assert.equal(tuiCalls.at(-1).path, '/api/leads/lead-tui-1/popout-tesolo');

  await tui.handleSlashCommand('/pop-out');
  assert.equal(tuiCalls.at(-1).path, '/api/leads/lead-tui-1/popout-tesolo');

  await tui.handleSlashCommand(`/pop-in ${cliSid}`);
  assert.equal(tuiCalls.at(-1).path, '/api/tesolo/dock');
  assert.equal(tuiCalls.at(-1).body.sid, cliSid);
});

test('5. Desktop /internal/leases publisher schema, heartbeat, sibling preservation, and withdrawal', async (t) => {
  const wsDir = makeTempDir(t, 'tesolo-desk-lease-ws-');
  const stateDir = makeTempDir(t, 'tesolo-desk-lease-state-');
  const tesoloStateDir = makeTempDir(t, 'tesolo-desk-lease-tstate-');
  const hermesHome = makeTempDir(t, 'tesolo-desk-lease-hermes-');
  fs.mkdirSync(path.join(hermesHome, 'window-instances'), { recursive: true });
  fs.mkdirSync(path.join(tesoloStateDir, 'active-windows'), { recursive: true });

  const postedLeases = [];
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/internal/leases')) {
      const body = JSON.parse(String(init.body || '{}'));
      postedLeases.push({
        url: u,
        headers: init.headers || {},
        body,
      });
      return new Response(JSON.stringify({
        ok: true,
        owner: body.owner,
        count: Array.isArray(body.leases) ? body.leases.length : 0,
        ttl_s: body.ttl_s,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  // Unit check: legacy payload normalization upgrades to canonical { owner, leases: [...], ttl_s }
  const upgraded = await publishDesktopInternalLease(
    'http://127.0.0.1:19100/v1',
    { lease_id: 'lead-legacy', owner: 'teharness@unit', ttl_sec: 120, slot: 0 },
    { fetchImpl: fakeFetch },
  );
  assert.equal(upgraded.ok, true);
  assert.equal(postedLeases.at(-1).body.owner, 'teharness@unit');
  assert.equal(postedLeases.at(-1).body.ttl_s, 120);
  assert.equal(postedLeases.at(-1).body.leases.length, 1);
  assert.equal(postedLeases.at(-1).body.leases[0].id, 'lead-legacy');
  assert.equal(postedLeases.at(-1).headers.connection, 'close');

  // Unit check: collectDesktopLeaseEntries excludes non-custom, detached, managed, and archived leads
  const entries = collectDesktopLeaseEntries({
    leads: [
      { id: 'lead-desk-1', name: 'Desk One', provider: 'custom', customProviderId: 'qwen-personal-1', status: 'ready', modelInstance: { target: 'desktop', slot: null, detached: false, presetId: 'desktop-qwen4-35b-balanced' } },
      { id: 'lead-desk-2', name: 'Desk Two', provider: 'custom', customProviderId: 'qwen-personal-1', status: 'ready' },
      { id: 'lead-detached', name: 'Detached', provider: 'custom', customProviderId: 'qwen-personal-1', modelInstance: { target: 'desktop', slot: null, detached: true } },
      { id: 'lead-noncustom', name: 'Frontier', provider: 'codex', customProviderId: null, modelInstance: { target: 'desktop', slot: null, detached: false } },
      { id: 'lead-managed', name: 'Rental', provider: 'custom', customProviderId: 'tools-enabled-managed', modelInstance: { target: 'h100', managedId: 'rent-1', detached: false } },
    ],
    activeRuns: new Set(['lead-desk-1']),
    customProviders: [{ id: 'qwen-personal-1', baseUrl: 'http://127.0.0.1:19100/v1' }],
    desktopEndpointUrl: 'http://127.0.0.1:19100/v1',
    pid: 4242,
  });
  assert.deepEqual(entries.map((e) => e.id).sort(), ['lead-desk-1', 'lead-desk-2']);
  const e1 = entries.find((e) => e.id === 'lead-desk-1');
  assert.equal(e1.kind, 'teharness');
  assert.equal(e1.pid, '4242');
  assert.equal(e1.status, 'working');
  assert.equal(e1.preset_id, 'desktop-qwen4-35b-balanced');

  // Direct publisher heartbeat + withdrawal lifecycle
  let liveLeads = [{
    id: 'lead-hb-1',
    name: 'Heartbeat Lead',
    provider: 'custom',
    customProviderId: 'qwen-personal-1',
    status: 'ready',
    modelInstance: { target: 'desktop', slot: null, detached: false, presetId: 'desktop-qwen4-35b-balanced' },
  }];
  postedLeases.length = 0;
  const pub = createDesktopLeasePublisher({
    getState: () => ({ leads: liveLeads }),
    getCustomProviders: () => [{ id: 'qwen-personal-1', baseUrl: 'http://127.0.0.1:19100/v1' }],
    getDesktopBaseUrl: () => 'http://127.0.0.1:19100/v1',
    fetchImpl: fakeFetch,
    intervalMs: 250,
    ttlSeconds: 90,
    owner: defaultDesktopLeaseOwner(),
    enabled: true,
  });
  pub.start();
  t.after(() => pub.stop());
  await sleep(620);
  pub.stop();
  assert.ok(postedLeases.length >= 2, `expected startup + periodic heartbeat posts, got ${postedLeases.length}`);
  for (const call of postedLeases) {
    assert.equal(call.body.owner, defaultDesktopLeaseOwner().slice(0, 64));
    assert.equal(call.body.ttl_s, 90);
    assert.deepEqual(call.body.leases.map((x) => x.id), ['lead-hb-1']);
  }
  // Empty withdrawal once last Desktop lead detaches
  liveLeads = [];
  const withdrawn = await pub.publishNow();
  assert.equal(withdrawn.ok, true);
  assert.equal(withdrawn.count, 0);
  assert.deepEqual(postedLeases.at(-1).body.leases, []);
  const skipped = await pub.publishNow();
  assert.equal(skipped.skipped, true);

  // Full live hub integration: dock preserves sibling Desktop lead; popout publishes distinct handoff owner + refreshes TEHarness leases
  postedLeases.length = 0;
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: wsDir,
    execMode: 'mock',
    tesoloStateDir,
    hermesHome,
    fetchImpl: fakeFetch,
    desktopLeaseHeartbeat: true,
    desktopLeaseIntervalMs: 60_000,
    desktopLeaseTtlSeconds: 90,
    resources: healthyResources,
    terminalSpawnImpl: () => ({ unref() {} }),
  });
  const { url } = await hub.listen();
  t.after(async () => { await hub.close(); });

  const api = async (p, body = null, method = null) => {
    const res = await fetch(`${url}${p}`, {
      method: method || (body ? 'POST' : 'GET'),
      headers: body ? { 'content-type': 'application/json', connection: 'close' } : { connection: 'close' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  // Seed two Desktop leads by docking two Desktop TESolo sessions
  const dock1 = await api('/api/tesolo/dock', {
    sid: 'aaaa1111bbbb2222cccc3333',
    name: 'Desktop Lead Alpha',
    provider: 'local',
    slot: 0,
    target: 'desktop',
    cwd: wsDir,
    messages: [{ role: 'user', content: 'alpha' }, { role: 'assistant', content: 'ok alpha' }],
  });
  assert.equal(dock1.status, 200);
  const alphaId = dock1.json.leadId;

  const dock2 = await api('/api/tesolo/dock', {
    sid: 'dddd4444eeee5555ffff6666',
    name: 'Desktop Lead Beta',
    provider: 'local',
    slot: 0,
    target: 'desktop',
    cwd: wsDir,
    messages: [{ role: 'user', content: 'beta' }, { role: 'assistant', content: 'ok beta' }],
  });
  assert.equal(dock2.status, 200);
  const betaId = dock2.json.leadId;

  await sleep(40);
  const tehPosts = postedLeases.filter((p) => String(p.body.owner || '').startsWith('teharness@'));
  assert.ok(tehPosts.length >= 2, 'docking Desktop leads must publish teharnes@ leases');
  const latestAfterTwo = tehPosts.at(-1).body;
  assert.equal(latestAfterTwo.ttl_s >= 90, true);
  assert.deepEqual(latestAfterTwo.leases.map((x) => x.id).sort(), [alphaId, betaId].sort(),
    'docking 2nd Desktop lead must preserve sibling Desktop lead lease!');

  // Pop out Beta -> publishes handoff lease under distinct `tesolo-handoff` owner AND keeps Alpha under `teharness@*`
  postedLeases.length = 0;
  const popBeta = await api(`/api/leads/${betaId}/popout-tesolo`, { spawnWindow: false });
  assert.equal(popBeta.status, 200);
  await sleep(40);
  const handoffPost = postedLeases.find((p) => p.body.owner === 'tesolo-handoff');
  assert.ok(handoffPost, 'popout must publish Desktop handoff lease under owner=tesolo-handoff');
  assert.equal(handoffPost.body.ttl_s, 120);
  assert.equal(handoffPost.body.leases.length, 1);
  assert.match(handoffPost.body.leases[0].id, /^win-/);
  const postPopTeh = postedLeases.filter((p) => String(p.body.owner || '').startsWith('teharness@')).at(-1);
  assert.ok(postPopTeh, 'popout must refresh TEHarness owner leases');
  assert.deepEqual(postPopTeh.body.leases.map((x) => x.id), [alphaId]);

  // Detach last Desktop lead Alpha -> withdraws TEHarness leases cleanly (`leases: []`)
  postedLeases.length = 0;
  const detAlpha = await api('/api/instances/detach', { leadId: alphaId, slot: 0 });
  assert.equal(detAlpha.status, 200);
  await sleep(40);
  const finalTeh = postedLeases.filter((p) => String(p.body.owner || '').startsWith('teharness@')).at(-1);
  assert.ok(finalTeh, 'detaching last Desktop lead must publish empty withdrawal');
  assert.deepEqual(finalTeh.body.leases, []);
});

test('6. tesolo-agent.mjs recovers from UND_ERR_SOCKET by forcing connection: close on retry', async (t) => {
  const wsDir = makeTempDir(t, 'tesolo-socket-retry-');
  const seenHeaders = [];
  let attempt = 0;

  const fakeFetch = async (_url, init = {}) => {
    attempt += 1;
    seenHeaders.push({ ...(init.headers || {}) });
    if (attempt === 1) {
      const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      throw new TypeError('fetch failed', { cause });
    }
    const sse = [
      'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"role":"assistant","content":"Recovered cleanly on fresh socket."},"finish_reason":null}]}\n\n',
      'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };

  const turn = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:19100/v1',
    apiKey: '',
    model: 'qwen-personal-1',
    prompt: 'ping',
    systemPrompt: 'Be concise.',
    cwd: wsDir,
    toolsEnabled: false,
    transportRetryDelaysMs: [10, 20],
    fetchImpl: fakeFetch,
  });

  assert.equal(turn.ok, true, `expected recovered turn, got error=${turn.error}`);
  assert.equal(attempt, 2);
  assert.equal(seenHeaders[0].connection, undefined, 'initial attempt uses normal pooling');
  assert.equal(seenHeaders[1].connection, 'close', 'retry after UND_ERR_SOCKET must force fresh TCP socket');
  assert.match(turn.text, /Recovered cleanly on fresh socket/);
});

test('7. Loop guard breaks lead-d5ff5a period-6 read-only run_command cycle and 122x repeated narration', async (t) => {
  const wsDir = makeTempDir(t, 'tesolo-d5ff5a-loop-');

  // 7A. Read-only shell classification
  const cycleCmds = [
    'grep -A 5 "handshakeTimeoutMs" sample.mjs | head -20',
    'grep -B 10 "function codexRequest" sample.mjs | grep -A 15 "timeout"',
    'grep -A 30 "function codexRequest" sample.mjs | head -50',
    'grep -B 10 "thread/resume" sample.mjs | grep -A 15 "startThread"',
    'grep -A 100 "async function openCodexThread" sample.mjs | head -40',
    'grep -B 20 "function codexRequest" sample.mjs | grep -A 15 "connect"',
  ];
  for (const cmd of cycleCmds) {
    assert.equal(isReadOnlyShellCommand(cmd), true, `expected read-only: ${cmd}`);
    assert.equal(isMutatingToolCall({ name: 'run_command', rawArguments: JSON.stringify({ command: cmd }) }), false);
  }
  for (const mutCmd of [
    'sed -i "s/a/b/" sample.mjs',
    'echo hi > sample.mjs',
    'rm -f sample.mjs',
    'git commit -m "test"',
    'systemctl --user restart foo.service',
  ]) {
    assert.equal(isReadOnlyShellCommand(mutCmd), false, `expected mutating: ${mutCmd}`);
    assert.equal(isMutatingToolCall({ name: 'run_command', rawArguments: JSON.stringify({ command: mutCmd }) }), true);
  }

  // 7B. Replay exact period-6 read-only run_command cycle (must stop well before 40-252 calls!)
  fs.writeFileSync(path.join(wsDir, 'sample.mjs'), 'function codexRequest() {}\n// handshakeTimeoutMs\n', 'utf8');
  let stepIdx = 0;
  let realExecCount = 0;
  let sawLoopWarning = false;
  const fakeFetchCycle = async (_url, init = {}) => {
    const reqBody = JSON.parse(String(init.body || '{}'));
    if (reqBody.messages?.some((m) => m.role === 'user' && /Loop check:/i.test(String(m.content || '')))) {
      sawLoopWarning = true;
    }
    if (!Array.isArray(reqBody.tools) || reqBody.tools.length === 0) {
      const sse = [
        'data: {"id":"c-fin","choices":[{"index":0,"delta":{"role":"assistant","content":"Synthesized final answer after loop guard."},"finish_reason":null}]}\n\n',
        'data: {"id":"c-fin","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const cmd = cycleCmds[stepIdx % cycleCmds.length];
    stepIdx += 1;
    const tcId = `call_${stepIdx}`;
    const args = JSON.stringify({ command: cmd });
    const sse = [
      `data: {"id":"c-${stepIdx}","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":${JSON.stringify(tcId)},"type":"function","function":{"name":"run_command","arguments":${JSON.stringify(args)}}}]},"finish_reason":null}]}\n\n`,
      `data: {"id":"c-${stepIdx}","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const cycleRes = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:19100/v1',
    model: 'qwen4-35b',
    prompt: 'Inspect codexRequest',
    systemPrompt: 'Be concise.',
    cwd: wsDir,
    toolsEnabled: true,
    maxSteps: 40,
    fetchImpl: fakeFetchCycle,
    onToolResult: ({ ok }) => { if (ok) realExecCount += 1; },
  });
  assert.equal(cycleRes.ok, true);
  assert.equal(sawLoopWarning, true, 'must inject Loop check warning on 3rd repeat of period-6 cycle');
  assert.ok(realExecCount <= 14, `period-6 cycle must break by ~13 executions (got ${realExecCount})`);
  assert.match(cycleRes.text, /Synthesized final answer/);

  // 7C. Replay exact lead-d5ff5a repeated narration across steps (must warn on 3rd, hard-stop on 4th — NEVER 122x!)
  let proseStep = 0;
  let sawProseWarning = false;
  const repeatedNarration = "I'll check the actual error in the Codex CLI logs to understand what's happening during the failed runs.";
  const fakeFetchProse = async (_url, init = {}) => {
    const reqBody = JSON.parse(String(init.body || '{}'));
    if (reqBody.messages?.some((m) => m.role === 'user' && /same narration text/i.test(String(m.content || '')))) {
      sawProseWarning = true;
    }
    proseStep += 1;
    const tcId = `pcall_${proseStep}`;
    // Even with distinct commands every step, repeated narration >= 4 times must hard-stop!
    const args = JSON.stringify({ command: `echo step_${proseStep}` });
    const sse = [
      `data: {"id":"p-${proseStep}","choices":[{"index":0,"delta":{"role":"assistant","content":${JSON.stringify(repeatedNarration)},"tool_calls":[{"index":0,"id":${JSON.stringify(tcId)},"type":"function","function":{"name":"run_command","arguments":${JSON.stringify(args)}}}]},"finish_reason":null}]}\n\n`,
      `data: {"id":"p-${proseStep}","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const proseRes = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:19100/v1',
    model: 'qwen4-35b',
    prompt: 'Check logs',
    systemPrompt: 'Be concise.',
    cwd: wsDir,
    toolsEnabled: true,
    maxSteps: 30,
    fetchImpl: fakeFetchProse,
  });
  assert.equal(proseRes.ok, false);
  assert.equal(proseRes.error, REPEATED_NARRATION_LOOP_BLOCKED_MSG);
  assert.equal(sawProseWarning, true, 'must warn once on 3rd identical narration');
  assert.equal(proseStep, 4, `must hard-stop on 4th repeated narration (got ${proseStep} steps)`);
});

test('8. Local retry budget keeps full 93s LOCAL_TRANSPORT_RETRY_DELAYS_MS and uniform 10s CLI health probe + Doctor fallback', async (t) => {
  // 8A. Verify server wires full 93s LOCAL_TRANSPORT_RETRY_DELAYS_MS for local models (no 6s truncation)
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server/teharness-server.mjs'), 'utf8');
  assert.equal(LOCAL_TRANSPORT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0), 93_000);
  assert.ok(!serverSrc.includes('localBooting ? LOCAL_TRANSPORT_RETRY_DELAYS_MS : FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS'),
    'server must NOT truncate local-model retries from 93s down to 6s');

  // 8B. Verify uniform 10000ms CLI driver health timeout (no antigravity 8s vs codex/grok 3s bias)
  const driversSrc = fs.readFileSync(path.join(ROOT, 'server/lib/engine-drivers.mjs'), 'utf8');
  assert.ok(!driversSrc.includes("provider === 'antigravity' ? 8000 : 3000"),
    'probeDriverHealth must not penalize codex/grok/claude with 3000ms vs antigravity 8000ms');
  assert.match(driversSrc, /timeoutMs \?\? \(provider === 'ollama' \? 3000 : 10000\)/);
  assert.match(serverSrc, /async function probeDrivers\(discovery = null, cliTimeoutMs = 10000\)/);

  // 8C. Verify Doctor probes custom local endpoint /health and falls back along its list to an enabled healthy CLI (skipping disabled claude)
  const state = { leads: [], execMode: 'live-cli' };
  const customProviders = [
    { id: 'qwen-personal-1', label: 'Qwen Personal 1', protocol: 'openai', baseUrl: 'http://127.0.0.1:19100/v1', model: 'qwen4-35b', enabled: true },
  ];
  let desktopUp = false;
  const escalationCalls = [];
  const docEngine = createDoctorEngine({
    getState: () => state,
    teloginsStore: {
      getPublicCustomProviders: () => customProviders,
      getPublicSnapshot: () => ({
        customProviders,
        detectedClis: {
          claude: { installed: true, healthy: true, version: '2.1.0' },
          codex: { installed: true, healthy: true, version: '0.118.0' },
          antigravity: { installed: true, healthy: true, version: '1.6.1' },
          grok: { installed: true, healthy: true, version: '1.0.116' },
        },
        accounts: [
          { provider: 'claude', enabled: false, health: 'disabled' },
          { provider: 'codex', enabled: true, health: 'healthy' },
          { provider: 'antigravity', enabled: true, health: 'healthy' },
          { provider: 'grok', enabled: true, health: 'healthy' },
        ],
      }),
    },
    store: { getHealth: () => ({ healthy: true }), appendEvent: () => {} },
    apiClient: { telemetry: { localLlmReachable: false } },
    probeCustomEndpoints: true,
    fetchImpl: async (u) => {
      if (String(u).includes('127.0.0.1:19100')) {
        if (!desktopUp) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    runDoctorAgent: async (req) => {
      escalationCalls.push(req.route);
      return { ok: true, mode: 'live-cli', text: 'Diagnosed cleanly via fallback.' };
    },
  });

  // Only the fallback list of the doctor menu decides who stands in (rule of 2026-12-22).
  docEngine.updatePolicy({ targetId: 'custom:qwen-personal-1:qwen4-35b', fallbackTargets: ['claude', 'codex'], autoEscalate: true });
  const wakeDown = await docEngine.wake({ reason: 'Desktop unreachable fallback test', escalate: true, role: 'lead-doctor' });
  assert.equal(wakeDown.ok, true);
  assert.equal(escalationCalls.length, 1);
  assert.equal(escalationCalls[0].provider, 'codex', 'must fall back to enabled healthy codex (and never disabled claude) when :19100 is down');
  const snapDown = docEngine.getSnapshot();
  const customRowDown = snapDown.failoverChain.find((r) => r.provider === 'custom');
  assert.equal(customRowDown.ready, false);
  assert.equal(customRowDown.reason, 'custom-endpoint-unreachable');

  // Now bring Desktop :19100 up (advance TTL via direct fresh engine) and verify Doctor uses custom:qwen-personal-1 again!
  desktopUp = true;
  const stateUp = { leads: [], execMode: 'live-cli' };
  const docEngineUp = createDoctorEngine({
    getState: () => stateUp,
    teloginsStore: {
      getPublicCustomProviders: () => customProviders,
      getPublicSnapshot: () => ({
        customProviders,
        detectedClis: {
          claude: { installed: true, healthy: true },
          codex: { installed: true, healthy: true },
        },
        accounts: [
          { provider: 'claude', enabled: false, health: 'disabled' },
          { provider: 'codex', enabled: true, health: 'healthy' },
        ],
      }),
    },
    store: { getHealth: () => ({ healthy: true }), appendEvent: () => {} },
    apiClient: { telemetry: { localLlmReachable: true } },
    probeCustomEndpoints: true,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    runDoctorAgent: async (req) => {
      escalationCalls.push(req.route);
      return { ok: true, mode: 'custom-full', text: 'Repaired via local Qwen.' };
    },
  });
  docEngineUp.updatePolicy({ targetId: 'custom:qwen-personal-1:qwen4-35b', autoEscalate: true });
  await docEngineUp.wake({ reason: 'Desktop online test', escalate: true, role: 'lead-doctor' });
  assert.equal(escalationCalls.at(-1).provider, 'custom');
  assert.equal(escalationCalls.at(-1).customProviderId, 'qwen-personal-1');
});

test('9. Qwen mid-turn steering injects queued operator steer between tool steps without aborting turn', async (t) => {
  const wsDir = makeTempDir(t, 'tesolo-midturn-steer-');
  fs.writeFileSync(path.join(wsDir, 'note.txt'), 'alpha\n', 'utf8');
  const pendingSteers = [];
  let callNum = 0;
  let sawSteerOnStep2 = false;

  const fakeFetch = async (_url, init = {}) => {
    callNum += 1;
    const body = JSON.parse(String(init.body || '{}'));
    if (callNum === 1) {
      const args = JSON.stringify({ path: 'note.txt' });
      const sse = [
        `data: {"id":"s1","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"st1","type":"function","function":{"name":"read_file","arguments":${JSON.stringify(args)}}}]},"finish_reason":null}]}\n\n`,
        'data: {"id":"s1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    sawSteerOnStep2 = body.messages.some((m) => m.role === 'user' && String(m.content || '').includes('Focus only on beta'));
    const sse = [
      'data: {"id":"s2","choices":[{"index":0,"delta":{"role":"assistant","content":"Pivoted cleanly to beta with note.txt already read."},"finish_reason":null}]}\n\n',
      'data: {"id":"s2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const turn = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:19100/v1',
    model: 'qwen4-35b',
    prompt: 'Inspect note.txt',
    systemPrompt: 'Be concise.',
    cwd: wsDir,
    toolsEnabled: true,
    fetchImpl: fakeFetch,
    onToolCall: () => {
      // Simulate operator sending a mid-turn steer while tool 1 is executing
      pendingSteers.push({ text: 'Focus only on beta' });
    },
    drainSteerMessages: () => pendingSteers.splice(0, pendingSteers.length),
  });
  assert.equal(turn.ok, true);
  assert.equal(callNum, 2);
  assert.equal(sawSteerOnStep2, true, 'Step 2 must receive the mid-turn steer message');
  assert.match(turn.text, /Pivoted cleanly to beta/);
});
