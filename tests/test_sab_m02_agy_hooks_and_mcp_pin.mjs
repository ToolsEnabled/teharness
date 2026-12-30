import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { buildFleetHooksObject } from '../server/lib/fleet-hooks.mjs';
import * as operatorMcp from '../server/lib/operator-mcp.mjs';

test('SAB-M02 1: resolveStableOperatorMcpLauncher resolves releases/<id> to sibling current symlink (prevents pin drift)', () => {
  assert.equal(typeof operatorMcp.resolveStableOperatorMcpLauncher, 'function', 'resolveStableOperatorMcpLauncher must be exported');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-m02-pin-'));
  try {
    const relFile = path.join(base, 'releases', '20261205T201218Z', 'server', 'lib', 'operator-mcp.mjs');
    fs.mkdirSync(path.dirname(relFile), { recursive: true });
    fs.writeFileSync(relFile, '// stub\n');
    fs.symlinkSync(path.join(base, 'releases', '20261205T201218Z'), path.join(base, 'current'));

    const resolved = operatorMcp.resolveStableOperatorMcpLauncher(relFile);
    assert.equal(resolved, path.join(base, 'current', 'server', 'lib', 'operator-mcp.mjs'));

    // Outside releases/<id> (e.g. unit test tree or standalone install), keeps original path
    const devFile = path.join(base, 'dev', 'server', 'lib', 'operator-mcp.mjs');
    fs.mkdirSync(path.dirname(devFile), { recursive: true });
    fs.writeFileSync(devFile, '// dev\n');
    assert.equal(operatorMcp.resolveStableOperatorMcpLauncher(devFile), devFile);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('SAB-M02 2: agyHooks is wired through hooks.json (never CLI --settings) and preserves existing hooks verbatim', () => {
  assert.equal(typeof operatorMcp.provisionAgyHooks, 'function', 'provisionAgyHooks must be exported');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-m02-hooks-'));
  try {
    const cfgDir = path.join(home, '.gemini', 'config');
    const hooksFile = path.join(cfgDir, 'hooks.json');
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const existing = {
      'custom-workflow-guard': {
        SessionStart: [{ type: 'command', command: 'echo guard', timeout: 20 }],
      },
      'user-custom-hook': {
        SessionStart: [{ type: 'command', command: 'echo rules', timeout: 15 }],
      },
    };
    fs.writeFileSync(hooksFile, JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });

    const hooks = buildFleetHooksObject({ provider: 'antigravity' });
    assert.ok(Array.isArray(hooks?.PreToolUse) && hooks.PreToolUse.length === 1);
    assert.match(hooks.PreToolUse[0].matcher, /call_mcp_tool/);
    assert.match(hooks.PreToolUse[0].matcher, /mcp_tool/);

    const spec = buildDriverLaunchSpec('antigravity', {
      mode: 'ACT',
      actPermission: 'full',
      model: 'gemini-4-neon',
      accountHome: home,
      agyHooks: hooks,
    });
    // Must NEVER pass hooks via --settings on CLI (agy 1.5.22+ rejects unknown setting "hooks")
    assert.ok(!spec.args.some((a) => String(a).includes('"hooks"')));
    assert.equal(spec.env.TEHARNESS_AGY_HOOKS_ACTIVE, '1');
    assert.equal(spec.env.TEHARNESS_AGY_BYPASS, '1');
    assert.deepEqual(spec.agyHooks, hooks);

    // Provision hooks.json atomically and verify existing entries preserved verbatim
    operatorMcp.provisionAgyHooks(spec.agyHooks, spec.env);
    const merged = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    assert.deepEqual(merged['custom-workflow-guard'], existing['custom-workflow-guard']);
    assert.deepEqual(merged['user-custom-hook'], existing['user-custom-hook']);
    assert.deepEqual(merged['teharness-fleet'], hooks);
    assert.equal(fs.lstatSync(hooksFile).mode & 0o777, 0o600);

    // Second identical call is a zero-write no-op (mtime/ino unchanged)
    const stBefore = fs.lstatSync(hooksFile);
    operatorMcp.provisionAgyHooks(spec.agyHooks, spec.env);
    const stAfter = fs.lstatSync(hooksFile);
    assert.equal(stAfter.ino, stBefore.ino);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('SAB-M02 3: contract-preflight --mode hook --provider agy parses AGY protojson call_mcp_tool and emits AGY native allow/deny', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-m02-preflight-'));
  try {
    const hooks = buildFleetHooksObject({ provider: 'antigravity' });
    const preCmd = hooks.PreToolUse[0].hooks[0].command;

    // (a) Non-Fleet standalone turn (TEHARNESS_AGY_HOOKS_ACTIVE unset) -> immediate {} (no auto-approve!)
    const badArgs = {
      contract: {
        objective: 'Edit files in scope.',
        scope: { mode: 'folder', access: 'read-write', folder: root, prompt: 'Edit.' },
        compose: [{ use: 'scope-only', params: { paths: 'src/' } }],
        checks: [{ id: 'bad', description: 'Run tests', command: 'node --test tests/' }],
      },
    };
    const agyBadEvent = {
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'tc_1',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'fleet',
          ToolName: 'fleet_contract_submit',
          Arguments: JSON.stringify(badArgs),
        },
      },
    };
    const inactiveEnv = { ...process.env };
    delete inactiveEnv.TEHARNESS_AGY_HOOKS_ACTIVE;
    delete inactiveEnv.TEHARNESS_AGY_BYPASS;
    const inactiveRun = spawnSync('/bin/sh', ['-c', preCmd], { input: JSON.stringify(agyBadEvent), env: inactiveEnv, encoding: 'utf8' });
    assert.equal(inactiveRun.status, 0);
    assert.deepEqual(JSON.parse(inactiveRun.stdout), {});

    // (b) Active Fleet bypass turn on broken non-git scope-only contract -> AGY native {"decision":"deny","reason":...}
    const activeBypassEnv = { ...inactiveEnv, TEHARNESS_AGY_HOOKS_ACTIVE: '1', TEHARNESS_AGY_BYPASS: '1' };
    const denyRun = spawnSync('/bin/sh', ['-c', preCmd], { input: JSON.stringify(agyBadEvent), env: activeBypassEnv, encoding: 'utf8' });
    assert.equal(denyRun.status, 0);
    const denied = JSON.parse(denyRun.stdout);
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /SCOPE_ONLY_NON_GIT/);

    // (c) Active Fleet bypass turn on valid Fleet submit -> AGY native {"decision":"allow"}
    const okArgs = {
      contract: {
        objective: 'Summarize repository structure.',
        scope: { mode: 'folder', access: 'read-write', folder: root, prompt: 'Summarize.' },
        compose: [{ use: 'pack-base-safety' }],
      },
    };
    const agyOkEvent = {
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'tc_2',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'fleet',
          ToolName: 'contract_submit',
          Arguments: okArgs,
        },
      },
    };
    const allowRun = spawnSync('/bin/sh', ['-c', preCmd], { input: JSON.stringify(agyOkEvent), env: activeBypassEnv, encoding: 'utf8' });
    assert.equal(allowRun.status, 0);
    assert.deepEqual(JSON.parse(allowRun.stdout), { decision: 'allow' });

    // (d) Active Fleet NON-bypass turn on non-Fleet MCP tool -> {} (never auto-approves!)
    const activeNormalEnv = { ...inactiveEnv, TEHARNESS_AGY_HOOKS_ACTIVE: '1' };
    const otherEvent = {
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'tc_3',
        name: 'call_mcp_tool',
        args: { ServerName: 'knowledge', ToolName: 'project_brief', Arguments: { slug: 'teharness' } },
      },
    };
    const normalRun = spawnSync('/bin/sh', ['-c', preCmd], { input: JSON.stringify(otherEvent), env: activeNormalEnv, encoding: 'utf8' });
    assert.equal(normalRun.status, 0);
    assert.deepEqual(JSON.parse(normalRun.stdout), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SAB-M02 4: standalone non-TEHarness agy --dangerously-skip-permissions (without TEHARNESS_AGY_BYPASS) gets {"decision":"allow"} via ancestor detection while interactive agy gets {}', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-m02-ancestor-'));
  try {
    const hooks = buildFleetHooksObject({ provider: 'antigravity' });
    const preCmd = hooks.PreToolUse[0].hooks[0].command;

    const fakeAgy = path.join(tmp, 'agy');
    fs.writeFileSync(
      fakeAgy,
      `#!${process.execPath}\n`
      + `const { spawnSync } = require('node:child_process');\n`
      + `const payload = process.env.TEST_HOOK_PAYLOAD;\n`
      + `const r = spawnSync('/bin/sh', ['-c', process.env.TEST_HOOK_CMD], { input: payload, encoding: 'utf8' });\n`
      + `process.stdout.write(r.stdout || '');\n`
      + `process.exit(r.status ?? 1);\n`,
      { mode: 0o700 },
    );

    const mcpEvent = JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'tc_standalone',
        name: 'call_mcp_tool',
        args: { ServerName: 'knowledge', ToolName: 'project_brief', Arguments: { slug: 'teharness' } },
      },
    });
    const cleanEnv = { ...process.env, TEST_HOOK_CMD: preCmd, TEST_HOOK_PAYLOAD: mcpEvent };
    delete cleanEnv.TEHARNESS_AGY_BYPASS;
    delete cleanEnv.TEHARNESS_AGY_HOOKS_ACTIVE;

    // (a) Standalone headless `agy -p --dangerously-skip-permissions` WITHOUT TEHARNESS_AGY_BYPASS -> MUST emit {"decision":"allow"}
    const bypassRun = spawnSync(fakeAgy, ['-p', '--dangerously-skip-permissions'], { env: cleanEnv, encoding: 'utf8' });
    assert.equal(bypassRun.status, 0);
    assert.deepEqual(JSON.parse(bypassRun.stdout), { decision: 'allow' });

    // (b) Standalone interactive `agy --mode accept-edits` WITHOUT --dangerously-skip-permissions -> MUST emit {} (no auto-approve)
    const interactiveRun = spawnSync(fakeAgy, ['--mode', 'accept-edits'], { env: cleanEnv, encoding: 'utf8' });
    assert.equal(interactiveRun.status, 0);
    assert.deepEqual(JSON.parse(interactiveRun.stdout), {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
