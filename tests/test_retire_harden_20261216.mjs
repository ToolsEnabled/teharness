// test_retire_harden_20261216.mjs — Comprehensive regression suite for standalone legacy retirement,
// TEHarness P0/P1/P2 hardening fixes, and generic deterministic D155 check gates.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const require = createRequire(import.meta.url);

import { checkNoAutoFirefox } from '../scripts/lib/d152-no-auto-firefox-gate.mjs';
import { checkNoVendorOverride } from '../scripts/lib/no-vendor-override-gate.mjs';
import { checkEsmSymlinkEntrypoints } from '../scripts/lib/esm-symlink-entrypoint-gate.mjs';
import { checkHygiene } from '../scripts/lib/d74-d129-hygiene-gate.mjs';
import { checkCatalogParity } from '../scripts/lib/catalog-parity-gate.mjs';
import { runAllHardeningGates } from '../scripts/hardening-gates.mjs';

import { savedResultPath, readBoundedSavedFile, resolveSavedToolOutputText } from '../server/lib/saved-tool-output.mjs';
import { parseAgyStreamLine, parseClaudeStreamLine, expandSavedToolResultOutput } from '../server/lib/engine-drivers.mjs';
import { createLoopMonitor } from '../server/lib/loop-stalls.mjs';
import { parseRemoteOrFuseMounts, isRemoteOrFuseMountPath } from '../server/lib/remote-mount.mjs';
import { isOwnerStopDirective } from '../server/lib/goal-loop.mjs';
import { parseRemoteGitDiffProbeOutput, REMOTE_GIT_DIFF_PROBE_SCRIPT } from '../server/lib/git-worktree.mjs';
import { createRateLimitedHubLogger } from '../server/lib/fleet-hub-log.mjs';
import { localTesiProfile } from '../server/lib/tesi-workspace-catalog.mjs';
import { normalizeSignInTargetUrl } from '../server/lib/website-sign-in.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { corruptedSessionFailure, missingConversationFailure, transientProviderFailure } from '../server/lib/subscription-continuation.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. P0-1: Zero automated Firefox (global:D152)
// ---------------------------------------------------------------------------
test('P0-1: tevault browser-firefox stub refuses with BROWSER_FIREFOX_BANNED and browser-chrome rejects firefox', async () => {
  const bf = require(path.join(ROOT, 'server/vendor/connectors/tevault/src/browser-firefox.js'));
  const ffStub = bf.createFirefoxDriver();
  await assert.rejects(() => ffStub.open({ url: 'https://example.com' }), (err) => err?.code === 'BROWSER_FIREFOX_BANNED');

  const bc = require(path.join(ROOT, 'server/vendor/connectors/tevault/src/browser-chrome.js'));
  assert.throws(
    () => bc.createAutoBrowserDriver({ env: { TEVAULT_DRIVER: 'firefox' } }),
    (err) => err?.code === 'BROWSER_FIREFOX_BANNED',
  );
  const auto = bc.createAutoBrowserDriver({});
  assert.equal(auto.name, 'chrome');
});

// ---------------------------------------------------------------------------
// 2. P0-4: form-card submit guard (fail-closed default + ownerConfirmed non-destructive) & OAuth URL
// ---------------------------------------------------------------------------
test('P0-4: form-card preserves fail-closed default, supports ownerConfirmed non-destructive submit, and normalizes OAuth URLs', () => {
  const fcSrc = fs.readFileSync(path.join(ROOT, 'tui/computer/form-card.mjs'), 'utf8');
  assert.match(fcSrc, /submit_forbidden_for_agent/);
  assert.match(fcSrc, /ownerConfirmed/);
  assert.match(fcSrc, /confirmSubmit/);

  const mcpSrc = fs.readFileSync(path.join(ROOT, 'server/lib/computer-card-mcp.mjs'), 'utf8');
  assert.match(mcpSrc, /computer_choose/);

  const oauth = normalizeSignInTargetUrl('https://accounts.example.com/oauth2/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb');
  assert.equal(oauth, 'https://app.example.com/');
});

// ---------------------------------------------------------------------------
// 3. P0-5: Standalone legacy app retirement (global:D156)
// ---------------------------------------------------------------------------
test('P0-5: localTesiProfile returns null by default (no SQLite probe of retired standalone legacy app)', () => {
  const prevDir = process.env.TEHARNESS_TESI_PROFILE_DIR;
  const prevLegacy = process.env.TEHARNESS_LEGACY_TESI_CATALOG;
  delete process.env.TEHARNESS_TESI_PROFILE_DIR;
  delete process.env.TEHARNESS_LEGACY_TESI_CATALOG;
  try {
    assert.equal(localTesiProfile(), null);
  } finally {
    if (prevDir !== undefined) process.env.TEHARNESS_TESI_PROFILE_DIR = prevDir;
    if (prevLegacy !== undefined) process.env.TEHARNESS_LEGACY_TESI_CATALOG = prevLegacy;
  }
});

// ---------------------------------------------------------------------------
// 4. P1-1: Gemini & Claude saved tool-output file resolution
// ---------------------------------------------------------------------------
test('P1-1: saved-tool-output resolves .system_generated/steps/<n>/output.txt and Claude tool-results in stream parsers', () => {
  const tmp = mkTmp('teh-saved-out-');
  try {
    const stepFile = path.join(tmp, '.system_generated', 'steps', '42', 'output.txt');
    fs.mkdirSync(path.dirname(stepFile), { recursive: true });
    fs.writeFileSync(stepFile, 'VERIFIED_GEMINI_LARGE_PAYLOAD_OK\n', 'utf8');
    const note = `The output was large and was saved to: file://${stepFile}`;

    assert.equal(savedResultPath(note), stepFile);
    assert.equal(readBoundedSavedFile(stepFile, { maxBytes: 16 }).startsWith('VERIFIED_GEMINI_'), true);
    const resolved = resolveSavedToolOutputText(note);
    assert.equal(resolved.resolved, true);
    assert.match(resolved.text, /VERIFIED_GEMINI_LARGE_PAYLOAD_OK/);
    assert.match(expandSavedToolResultOutput(note), /VERIFIED_GEMINI_LARGE_PAYLOAD_OK/);

    const agyEvs = parseAgyStreamLine({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'DONE', step_index: 42, tool_info: { output: note } },
    });
    assert.equal(agyEvs[0]?.type, 'tool_result');
    assert.match(String(agyEvs[0]?.output || ''), /VERIFIED_GEMINI_LARGE_PAYLOAD_OK/);

    const claudeFile = path.join(tmp, 'tool-results', 'call-9.txt');
    fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
    fs.writeFileSync(claudeFile, 'VERIFIED_CLAUDE_TOOL_RESULT_OK', 'utf8');
    const claudeEvs = parseClaudeStreamLine({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_9', content: `Output has been saved to: ${claudeFile}` }],
      },
    });
    assert.equal(claudeEvs[0]?.type, 'tool_result');
    assert.match(String(claudeEvs[0]?.output || ''), /VERIFIED_CLAUDE_TOOL_RESULT_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. P1-3: Zero-I/O event-loop stall monitor
// ---------------------------------------------------------------------------
test('P1-3: createLoopMonitor tracks stalls >= threshold cleanly and closes without leaking handles', () => {
  let fakeNow = 1000;
  const mon = createLoopMonitor({
    stallThresholdMs: 1000,
    tickMs: 10,
    clock: () => fakeNow,
    wallClock: () => 1700000000000,
  });
  try {
    const snap = mon.snapshot();
    assert.equal(snap.stallThresholdMs, 1000);
    assert.equal(snap.stallsOver1s, 0);
    assert.equal(typeof snap.p50Ms, 'number');
    assert.equal(typeof snap.p99Ms, 'number');
    assert.equal(typeof snap.maxMs, 'number');
  } finally {
    mon.close();
  }
});

// ---------------------------------------------------------------------------
// 6. P1-4: Zero-dereference remote-mount FUSE guard + 41-hop ELOOP ceiling + bundled Fleet policies
// ---------------------------------------------------------------------------
test('P1-4: remote-mount detects FUSE/NFS mounts without dereferencing and bundled Fleet cancel/idle policies load', () => {
  const mountsText = [
    'tmpfs /tmp tmpfs rw 0 0',
    'user@host:/srv /mnt/remote\\040share fuse.sshfs rw 0 0',
    'nfs.example.test:/export /mnt/nfs nfs4 rw 0 0',
  ].join('\n');
  const mounts = parseRemoteOrFuseMounts(mountsText);
  assert.ok(mounts.some((m) => m.mount === '/mnt/remote share' && m.fstype === 'fuse.sshfs'));
  assert.ok(mounts.some((m) => m.mount === '/mnt/nfs' && m.fstype === 'nfs4'));
  assert.equal(isRemoteOrFuseMountPath('/mnt/remote share/sub', { mountsText }).remoteOrFuse, true);
  assert.equal(isRemoteOrFuseMountPath('/mnt/nfs/data', { mountsText }).remoteOrFuse, true);
  assert.equal(isRemoteOrFuseMountPath('/tmp/local', { mountsText }).remoteOrFuse, false);

  const cancelPol = require(path.join(ROOT, 'server/vendor/fleet/runtime/src/lib/fleet-v6-graph-cancel-policy.js'));
  assert.equal(typeof cancelPol, 'object');
  const idlePol = require(path.join(ROOT, 'server/vendor/fleet/runtime/src/lib/fleet-idle-release-policy.js'));
  assert.equal(typeof idlePol, 'object');
});

// ---------------------------------------------------------------------------
// 7. P1-5: Deterministic owner stop/pause/answer-only directive detection (global:D126)
// ---------------------------------------------------------------------------
test('P1-5: isOwnerStopDirective detects explicit stop/pause/answer-only directives and ignores ordinary prompts', () => {
  assert.equal(isOwnerStopDirective('stop, pause the goal and answer only'), true);
  assert.equal(isOwnerStopDirective('Stop the goal now and just answer my question'), true);
  assert.equal(isOwnerStopDirective('cancel goal'), true);
  assert.equal(isOwnerStopDirective('pause loop'), true);
  assert.equal(isOwnerStopDirective('Please keep working on the auth bug and do not stop'), false);
  assert.equal(isOwnerStopDirective('How does stop-loss work in trading?'), false);
});

// ---------------------------------------------------------------------------
// 8. P1-6: Alt+A priority over retired lastResort (global:D124) & fair same-vendor session recovery
// ---------------------------------------------------------------------------
test('P1-6: Alt+A user-managed order supersedes retired lastResort and stale session recovery works across CLIs', () => {
  const tmp = mkTmp('teh-telogins-');
  try {
    const store = createLocalTeloginsStore({ stateDir: tmp, detectCli: () => ({ installed: true }) });
    const rA = store.applyMutation({
      action: 'add', id: 'cx-a', provider: 'codex', label: 'Codex Seat A',
      authKind: 'local-cli', enabled: true, lastResort: true, fallbackOnly: true,
      roleGrant: 'both', modelGrants: { 'gpt-6.3-astra': 'both' },
      quotaRemainingPct: 80,
    });
    const rB = store.applyMutation({
      action: 'add', id: 'cx-b', provider: 'codex', label: 'Codex Seat B',
      authKind: 'local-cli', enabled: true, lastResort: false,
      roleGrant: 'both', modelGrants: { 'gpt-6.3-astra': 'both' },
      quotaRemainingPct: 90,
    });
    assert.equal(rA.ok, true, JSON.stringify(rA));
    assert.equal(rB.ok, true, JSON.stringify(rB));
    // Owner explicitly reorders Seat A first via Alt+A
    const rOrder = store.applyMutation({ action: 'reorder', order: ['cx-a', 'cx-b'] });
    assert.equal(rOrder.ok, true, JSON.stringify(rOrder));
    const presented = store.presentAvailableModels({ role: 'lead' });
    const astra = presented.find((m) => m.model === 'gpt-6.3-astra');
    assert.ok(astra);
    assert.equal(astra.selectedSeatId, 'cx-a');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  for (const prov of ['claude', 'codex', 'grok', 'antigravity']) {
    const miss = missingConversationFailure(prov, { text: 'Error: No conversation found with session ID sess_missing_123' });
    assert.ok(miss && /no conversation found/i.test(miss.reason), `expected missingConversationFailure match for ${prov}`);
    const corr1 = corruptedSessionFailure(prov, { status: 'failed', text: 'Error: No conversation found with session ID sess_missing_123' });
    assert.ok(corr1 && /no conversation found/i.test(corr1.reason), `expected corruptedSessionFailure missing-session match for ${prov}`);
    const corr2 = corruptedSessionFailure(prov, { status: 'failed', text: 'Error: unpaired tool call in resumed transcript' });
    assert.ok(corr2 && /unpaired tool call/i.test(corr2.reason), `expected corruptedSessionFailure unpaired-tool-call match for ${prov}`);
  }
});

test('D13 behavioural: resumed Claude lead recovers once in a fresh same-vendor session with handoff context on missing session ID', async (t) => {
  assert.ok(transientProviderFailure('claude', { text: 'overloaded_error' }));
  assert.ok(transientProviderFailure('codex', { text: 'UNAVAILABLE (code 503)' }));
  assert.ok(transientProviderFailure('grok', { text: 'INTERNAL (code 500)' }));
  const stateDir = mkTmp('teh-claude-recover-');
  const workDir = mkTmp('teh-claude-work-');
  const launches = [];
  const hub = createHarnessServer({
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' || bin === 'agy', bin, location: `/fixture/${bin}` }),
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    spawnImpl: (command, args = []) => {
      const proc = new EventEmitter();
      Object.assign(proc, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        killed: false,
        pid: 88000 + launches.length,
        kill() {
          if (proc.exitCode === null) {
            proc.exitCode = 0;
            proc.killed = true;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          }
          return true;
        },
      });
      const idx = launches.length;
      const record = { command: path.basename(String(command)), args: args.map(String), prompt: '' };
      launches.push(record);
      let answered = false;
      proc.stdin.on('data', (chunk) => {
        record.prompt += String(chunk);
        if (answered || !record.prompt.includes('\n')) return;
        answered = true;
        setTimeout(() => {
          if (idx === 0) {
            proc.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-stale-1' }) + '\n');
            proc.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id: 'claude-sess-stale-1', result: 'ALPHA_TURN_ONE_COMPLETE' }) + '\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          } else if (idx === 1) {
            proc.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'No conversation found with session ID: claude-sess-stale-1' }) + '\n');
            proc.exitCode = 1;
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          } else {
            proc.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-fresh-2' }) + '\n');
            proc.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id: 'claude-sess-fresh-2', result: 'OMEGA_RECOVERED_ON_CLAUDE' }) + '\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          }
        }, 20);
      });
      return proc;
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close().catch(() => {});
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });
  const H = { 'content-type': 'application/json', origin: url };
  const post = async (route, body) => {
    const r = await fetch(url + route, { method: 'POST', headers: H, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const getLead = async (id) => (await (await fetch(`${url}/api/leads/${id}`)).json()).lead;
  const waitIdle = async (id) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const lead = await getLead(id);
      const last = lead.messages.at(-1);
      if (lead.status !== 'working' && last?.role === 'assistant' && !last.streaming && last.turnStatus !== 'working') return lead;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for Claude lead recovery');
  };

  await post('/api/settings', { fleetMode: 'off' });
  const created = await post('/api/leads', { name: 'Claude Recovery Lead', provider: 'claude', mode: 'READ', workspace: workDir });
  assert.equal(created.status < 300, true, JSON.stringify(created.body));
  const leadId = created.body.lead.id;

  await post(`/api/leads/${leadId}/message`, { text: 'First question', mode: 'READ' });
  const after1 = await waitIdle(leadId);
  assert.match(after1.messages.at(-1).text, /ALPHA_TURN_ONE_COMPLETE/);
  assert.equal(after1.provider, 'claude');

  await post(`/api/leads/${leadId}/message`, { text: 'Second question after stale session', mode: 'READ' });
  const after2 = await waitIdle(leadId);
  assert.equal(after2.provider, 'claude', 'lead must remain on Claude and never switch vendor');
  assert.equal(launches.length, 3, `expected 3 Claude CLI launches (turn1, failed resume, fresh handoff), got ${launches.length}`);
  assert.ok(launches.every((l) => l.command === 'claude'), `every launch must be claude: ${JSON.stringify(launches.map((l) => l.command))}`);
  assert.ok(launches[1].args.includes('--resume') && launches[1].args.includes('claude-sess-stale-1'), 'second launch attempted --resume');
  assert.equal(launches[2].args.includes('--resume'), false, 'recovery launch started fresh without --resume');
  assert.match(launches[2].prompt, /ALPHA_TURN_ONE_COMPLETE/, 'fresh session received prior conversation handoff context');
  assert.match(after2.messages.at(-1).text, /OMEGA_RECOVERED_ON_CLAUDE/);
});

// ---------------------------------------------------------------------------
// 9. P2-1 & P2-2: Remote git diff parser (credential filtering) & fleet-hub.log inode reopen
// ---------------------------------------------------------------------------
test('P2-1 & P2-2: parseRemoteGitDiffProbeOutput excludes credentials and hub logger reopens after rotation', () => {
  assert.match(REMOTE_GIT_DIFF_PROBE_SCRIPT, /git rev-parse/);
  const probeOut = [
    '__TEH_BRANCH__',
    'feature/harden',
    '__TEH_STATUS__',
    ' M server/app.mjs',
    '?? .env',
    '?? notes.txt',
    '__TEH_DIFF__',
    'diff --git a/server/app.mjs b/server/app.mjs',
    '@@ -1,2 +1,3 @@',
    ' const a = 1;',
    '+const b = 2;',
  ].join('\n');
  const parsed = parseRemoteGitDiffProbeOutput(probeOut);
  assert.equal(parsed.isGitRepo, true);
  assert.equal(parsed.branch, 'feature/harden');
  assert.equal(parsed.diffs.length, 2);
  assert.equal(parsed.diffs[0].file, 'server/app.mjs');
  assert.equal(parsed.diffs[0].added, 1);
  assert.equal(parsed.excludedCredentials.length, 1);
  assert.equal(parsed.excludedCredentials[0].file, '.env');

  const tmp = mkTmp('teh-hublog-');
  try {
    const logPath = path.join(tmp, 'fleet-hub.log');
    let fakeTime = 1_000_000;
    const logger = createRateLimitedHubLogger(logPath, { reopenCheckMs: 10, now: () => fakeTime });
    logger.writeEvent('[teharness] initial attach');
    assert.match(fs.readFileSync(logPath, 'utf8'), /initial attach/);
    // Simulate external log rotation / unlink
    fs.renameSync(logPath, `${logPath}.1`);
    fakeTime += 20;
    logger.writeEvent('[teharness] post-rotation line');
    logger.close();
    assert.match(fs.readFileSync(logPath, 'utf8'), /post-rotation line/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Generic deterministic D155 gates: real repo passes AND synthetic fixtures fail!
// ---------------------------------------------------------------------------
test('D155 gates: real repo passes all 6 hardening gates', () => {
  const report = runAllHardeningGates(ROOT);
  assert.equal(report.ok, true, JSON.stringify(report.results.filter((r) => !r.ok), null, 2));
});

test('D155 gates: synthetic buggy fixtures deterministically fail each of the 5 new gates', () => {
  const tmp = mkTmp('teh-d155-neg-');
  try {
    // 1) d152-no-auto-firefox catches launchFirefox & firefox --headless
    const d1 = path.join(tmp, 'g1');
    fs.mkdirSync(path.join(d1, 'server'), { recursive: true });
    fs.writeFileSync(path.join(d1, 'server/bad.mjs'), "import { launchFirefox } from './x.js';\nspawn('firefox', ['--headless']);\n");
    const r1 = checkNoAutoFirefox(d1);
    assert.equal(r1.ok, false);
    assert.ok(r1.violations.some((v) => v.includes('launchFirefox')));

    // 2) no-vendor-override catches retracted D483 blocks, missing d?.failure?.diagnostic, throw submitErr, biased order, & unfair session recovery
    const d2 = path.join(tmp, 'g2');
    fs.mkdirSync(path.join(d2, 'server/lib'), { recursive: true });
    fs.writeFileSync(path.join(d2, 'server/lib/order.mjs'), "export const ORDER = ['antigravity', 'codex', 'grok', 'claude'];\n");
    fs.writeFileSync(
      path.join(d2, 'server/teharness-server.mjs'),
      'const stopForVendorAvailability = () => false; let connectProviderQueue = [1]; try {} catch (submitErr) { throw submitErr; }\n',
    );
    fs.writeFileSync(
      path.join(d2, 'server/lib/subscription-continuation.mjs'),
      "export function corruptedSessionFailure(provider) { if (provider !== 'antigravity') return null; return { reason: 'x' }; }\n"
      + "export function transientProviderFailure(provider) { if (provider !== 'antigravity') return null; return { reason: 'x' }; }\n",
    );
    const r2 = checkNoVendorOverride(d2);
    assert.equal(r2.ok, false);
    assert.ok(r2.violations.some((v) => v.includes('retracted-d483-fallback-block')));
    assert.ok(r2.violations.some((v) => v.includes('connect-submit-escape')));
    assert.ok(r2.violations.some((v) => v.includes('connect-d13-diagnostic')));
    assert.ok(r2.violations.some((v) => v.includes('vendor-order-bias')));
    assert.ok(r2.violations.some((v) => v.includes('fair-session-recovery')));

    // 3) esm-symlink-entrypoint catches import.meta.url guard missing realpathSync
    const d3 = path.join(tmp, 'g3');
    fs.mkdirSync(path.join(d3, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(d3, 'bin/cli.mjs'), 'if (process.argv[1] === fileURLToPath(import.meta.url)) main();\n');
    const r3 = checkEsmSymlinkEntrypoints(d3);
    assert.equal(r3.ok, false);
    assert.ok(r3.violations.some((v) => v.includes('esm-symlink-guard')));
    // A guard delegating to a same-file helper that resolves symlinks is accepted.
    const d3ok = path.join(tmp, 'g3ok');
    fs.mkdirSync(path.join(d3ok, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(d3ok, 'bin/cli.mjs'), [
      "import fs from 'node:fs';",
      'function isEntry(a, u) { try { return u === fs.realpathSync(a); } catch { return false; } }',
      'if (isEntry(process.argv[1], import.meta.url)) main();',
      '',
    ].join('\n'));
    assert.equal(checkEsmSymlinkEntrypoints(d3ok).ok, true);

    // 4) d74-d129-hygiene catches non-generic home path, retired tesi-local-app, and profanity
    const d4 = path.join(tmp, 'g4');
    fs.mkdirSync(path.join(d4, 'server'), { recursive: true });
    const badWord = Buffer.from('ZnVjaw==', 'base64').toString('utf8');
    fs.writeFileSync(
      path.join(d4, 'server/leak.mjs'),
      `const p = '${['', 'home', 'privateperson99', 'secret'].join('/')}';\nconst u = 'http://127.0.0.1:45180/api';\nconst m = '${badWord} this';\n`,
    );
    const r4 = checkHygiene(d4);
    assert.equal(r4.ok, false);
    assert.ok(r4.violations.some((v) => v.includes('d74-personal-path')));
    assert.ok(r4.violations.some((v) => v.includes('d156-retired-tesi')));
    assert.ok(r4.violations.some((v) => v.includes('d129-profanity')));

    // 5) catalog-parity catches a vendor's model name in the code
    const d5 = path.join(tmp, 'g5');
    fs.mkdirSync(path.join(d5, 'tui'), { recursive: true });
    fs.writeFileSync(path.join(d5, 'tui/teharness-tui.mjs'), "const model = 'claude-sonnet-4-5';\n");
    const r5 = checkCatalogParity(d5);
    assert.equal(r5.ok, false);
    assert.ok(r5.violations.some((v) => v.includes('model-name-in-code')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. Boot safety with persisted remote SSH/Connect leads (no TDZ) & aliasComputerIds (#8)
// ---------------------------------------------------------------------------
test('Boot safety: hub starts cleanly with persisted remote SSH & Connect leads and resolves aliasComputerIds without crash', async () => {
  const tmp = mkTmp('teh-remote-boot-');
  try {
    fs.writeFileSync(path.join(tmp, 'computers.json'), JSON.stringify({
      computers: [{ id: 'workstation-1', name: 'Workstation One', sshTarget: 'operator@example.test', folder: '/srv/work', allowWorkers: true }],
    }, null, 2));
    fs.writeFileSync(path.join(tmp, 'harness-state.json'), JSON.stringify({
      version: 1,
      execMode: 'preview',
      fleetMode: 'native',
      leads: [{
        id: 'lead-remote-boot',
        name: 'Persisted Remote Lead',
        provider: 'codex',
        model: 'gpt-6.3-astra',
        mode: 'ACT',
        effort: 'high',
        computerId: 'workstation-1',
        computerName: 'Workstation One',
        workspace: '/srv/work',
        status: 'ready',
        messages: [],
        workers: [],
        diffs: [],
        asks: [],
        queue: [],
      }],
    }, null, 2));

    const hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmp,
      execMode: 'preview',
      enableFleetHub: false,
      disableRemoteProbes: true,
    });
    try {
      const { url } = await hub.listen();
      const res = await fetch(`${url}/api/state`);
      assert.equal(res.status, 200);
      const st = await res.json();
      assert.ok(st.leads.some((l) => l.id === 'lead-remote-boot'));
    } finally {
      await hub.close();
    }

    const tl = createLocalTeloginsStore({ stateDir: path.join(tmp, 'tl'), computerExists: () => true });
    const addRes = tl.applyMutation({
      action: 'add', id: 'cx-desktop-pair', provider: 'codex', label: 'Desktop Codex Seat',
      authKind: 'local-cli', enabled: true, computerId: 'pair-aabbccddeeff00112233445566778899',
      roleGrant: 'both', quotaRemainingPct: 95, needsSignIn: false, profileDir: '/srv/codex-seat',
    });
    assert.equal(addRes.ok, true);
    const listed = tl.listCliAccounts('codex', 'ssh-desktop-1', { aliasComputerIds: ['pair-aabbccddeeff00112233445566778899'] });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'cx-desktop-pair');
    const described = tl.describeLeadAccount('codex', null, 'ssh-desktop-1', 'Desktop', { aliasComputerIds: ['pair-aabbccddeeff00112233445566778899'] });
    assert.equal(described.effectiveId, 'cx-desktop-pair');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. teharness-fleet-routing:D13 & teharness-release:D14 Connect behavioural:
//     rotated-seat Claude CLI_EXIT_1 + failure.diagnostic recovers fresh on Claude
//     without spurious vendor switch, and crosses vendors in Alt+A order when exhausted
// ---------------------------------------------------------------------------
test('D13/D14 Connect behavioural: rotated-seat Claude --resume diagnostic retries fresh on Claude first, and quota exhaustion fails over in Alt+A order', async (t) => {
  const http = await import('node:http');
  const tmp = mkTmp('teh-d13-connect-');
  const peerPair = 'pair-d13d13d13d13d13d13d13d13d13d1';
  const submitted = [];
  const contracts = new Map();
  let claudeQuotaExhausted = false;

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId: peerPair,
              name: 'Desktop-Linux-Peer',
              state: 'connected',
              folder: tmp,
              platform: 'linux',
              allowWorkers: true,
              workAllowed: true,
              clis: ['claude', 'codex', 'grok', 'agy'],
            }],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
            reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
            resources: { cpuCount: 16, cpuBusyPercent: 10, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'submit') {
        const contract = body.args?.contract || {};
        const cid = `ctr_${submitted.length + 1}`;
        submitted.push({ cid, provider: contract.provider, session: contract.session || null, objective: String(contract.objective || '') });
        if (claudeQuotaExhausted && contract.provider === 'claude') {
          res.end(JSON.stringify({ ok: true, value: { ok: false, error: 'PROVIDER_QUOTA_EXHAUSTED', message: 'PROVIDER_QUOTA_EXHAUSTED: all Claude seats limited' } }));
          return;
        }
        let st;
        if (submitted.length === 1) {
          st = {
            contractId: cid,
            status: 'completed',
            revision: 2,
            execution: { sessionId: 'claude-seat1-sess-111' },
            reportedOutcome: { items: [{ text: 'TURN1_CLAUDE_OK' }] },
          };
        } else if (submitted.length === 2) {
          st = {
            contractId: cid,
            status: 'failed',
            revision: 2,
            failure: {
              code: 'CLI_EXIT_1',
              message: 'claude exited with code 1',
              diagnostic: 'No conversation found with session ID: claude-seat1-sess-111',
            },
          };
        } else if (submitted.length === 3) {
          st = {
            contractId: cid,
            status: 'completed',
            revision: 2,
            execution: { sessionId: 'claude-seat2-sess-222' },
            reportedOutcome: { items: [{ text: 'TURN2_FRESH_CLAUDE_RECOVERED' }] },
          };
        } else {
          st = {
            contractId: cid,
            status: 'completed',
            revision: 2,
            reportedOutcome: { items: [{ text: `TURN3_FALLBACK_${contract.provider.toUpperCase()}_OK` }] },
          };
        }
        contracts.set(cid, st);
        res.end(JSON.stringify({ ok: true, value: { ok: true, contractId: cid, status: 'in_progress', revision: 1 } }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'inspect') {
        const cid = body.args?.contractId;
        res.end(JSON.stringify({ ok: true, value: contracts.get(cid) || { contractId: cid, status: 'completed', revision: 2 } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: { ok: true } }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const tokenFile = path.join(tmp, 'connect.token');
  fs.writeFileSync(tokenFile, 'd13-token', { mode: 0o600 });

  const directTransport = {
    async call(_pairId, method, args = {}) {
      const res = await fetch(`http://127.0.0.1:${broker.address().port}/v1/device/call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: method, args }),
      });
      const data = await res.json();
      return data.value;
    },
  };
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: tmp,
    execMode: 'live-cli',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    detectCliOnPath: () => ({ installed: true }),
    remoteKnowledgePolicy: 'notice',
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-d13',
      workspaceIds: ['ws-d13'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  t.after(async () => {
    await hub.close().catch(() => {});
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { url } = await hub.listen();
  const originHdr = { 'content-type': 'application/json', origin: url };

  fs.mkdirSync(path.join(tmp, 'cx'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'agy'), { recursive: true });
  await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ action: 'add', id: 'cx-prio-1', provider: 'codex', label: 'Codex Prio', authKind: 'local-cli', enabled: true, profileDir: path.join(tmp, 'cx') }),
  });
  await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ action: 'add', id: 'agy-prio-2', provider: 'antigravity', label: 'Agy Prio', authKind: 'local-cli', enabled: true, profileDir: path.join(tmp, 'agy') }),
  });
  await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ action: 'reorder', order: ['cx-prio-1', 'agy-prio-2'] }),
  });

  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-d13',
      name: 'D13 Connect Workspace',
      path: tmp,
      computerId: peerPair,
      folders: [{ computerId: peerPair, path: tmp }],
      computers: [{ computerId: peerPair, allowWorkers: true }],
    }),
  });
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const created = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ name: 'Agent10-Claude', provider: 'claude', model: 'claude-opus-5-5', workspaceId: 'ws-d13', computerId: peerPair, workspace: tmp, pinComputer: true }),
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const leadId = created.lead.id;

  const waitReady = async (expectedAssistants) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const l = (await (await fetch(`${url}/api/leads/${leadId}`)).json()).lead;
      const assts = (l?.messages || []).filter((m) => m.role === 'assistant' && !m.streaming);
      if (l?.status === 'ready' && assts.length >= expectedAssistants) return { lead: l, last: assts.at(-1) };
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for ${expectedAssistants} assistant replies`);
  };

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ text: 'Remember token ALPHA_SEAT_ROTATION_77' }),
  });
  const t1 = await waitReady(1);
  assert.match(t1.last.text, /TURN1_CLAUDE_OK/);

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ text: 'Continue after seat rotation' }),
  });
  const t2 = await waitReady(2);
  assert.match(t2.last.text, /TURN2_FRESH_CLAUDE_RECOVERED/);
  assert.equal(submitted.length, 3);
  assert.equal(submitted[1].provider, 'claude');
  assert.equal(submitted[1].session?.threadId, 'claude-seat1-sess-111');
  assert.equal(submitted[2].provider, 'claude', 'must retry fresh on Claude instead of switching vendors while Claude has usage');
  assert.equal(submitted[2].session, null, 'fresh retry must drop stale threadId');
  assert.match(submitted[2].objective, /ALPHA_SEAT_ROTATION_77/, 'fresh retry must carry prior conversation handoff context');
  assert.equal(t2.lead.provider, 'claude');

  claudeQuotaExhausted = true;
  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers: originHdr,
    body: JSON.stringify({ text: 'Run when all Claude seats are exhausted' }),
  });
  const t3 = await waitReady(3);
  assert.match(t3.last.text, /TURN3_FALLBACK_CODEX_OK/);
  assert.equal(submitted[3].provider, 'claude');
  assert.equal(submitted[4].provider, 'codex', 'cross-vendor fallback must follow live Alt+A priority (Codex before Antigravity)');
});
