import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { buildCompactOutput, COMPACT_PART_CHARS } from '../server/lib/fleet-compact-hook.mjs';
import { buildCompactHookEntry } from '../server/lib/fleet-hooks.mjs';
import { provisionAgyHooks } from '../server/lib/operator-mcp.mjs';
import { prepareRuntimeOverlayStatic } from '../server/lib/runtime-overlay.mjs';

test('1. Headless CLI leads strip DISPLAY, WAYLAND_DISPLAY, and GNOME_SETUP_DISPLAY', () => {
  const dirtyEnv = {
    ...process.env,
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    GNOME_SETUP_DISPLAY: ':1024',
  };
  for (const provider of ['antigravity', 'claude', 'codex', 'grok']) {
    const spec = buildDriverLaunchSpec(provider, {
      mode: 'ACT',
      actPermission: 'full',
      env: dirtyEnv,
    });
    assert.equal(spec.env.DISPLAY, undefined, `${provider} must not inherit DISPLAY=:0`);
    assert.equal(spec.env.WAYLAND_DISPLAY, undefined, `${provider} must not inherit WAYLAND_DISPLAY`);
    assert.equal(spec.env.GNOME_SETUP_DISPLAY, undefined, `${provider} must not inherit GNOME_SETUP_DISPLAY`);
  }
  // Explicit delegationEnv DISPLAY (e.g. isolated Computer Card display) is still preserved.
  const explicitSpec = buildDriverLaunchSpec('antigravity', {
    mode: 'ACT',
    actPermission: 'full',
    env: dirtyEnv,
    delegationEnv: { DISPLAY: ':119' },
  });
  assert.equal(explicitSpec.env.DISPLAY, ':119');
});

test('2. provisionAgyHooks refuses to downgrade installed live release hook to a staging Work/teharness-* path', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-pin-guard-'));
  try {
    const cfgDir = path.join(home, '.gemini', 'config');
    const hf = path.join(cfgDir, 'hooks.json');
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const installedHooks = {
      PreToolUse: [{
        matcher: 'call_mcp_tool',
        hooks: [{
          type: 'command',
          command: "'/usr/local/bin/node' '/opt/demo/.local/share/teharness/releases/current/server/vendor/fleet/runtime/tools/contract-preflight.js' --mode hook --provider agy",
          timeout: 15,
        }],
      }],
    };
    fs.writeFileSync(hf, JSON.stringify({ 'teharness-fleet': installedHooks }, null, 2) + '\n', { mode: 0o600 });

    const stagingHooks = {
      PreToolUse: [{
        matcher: 'call_mcp_tool',
        hooks: [{
          type: 'command',
          command: "'/usr/local/bin/node' '/opt/demo/Work/teharness-dev-example/tree/server/vendor/fleet/runtime/tools/contract-preflight.js' --mode hook --provider agy",
          timeout: 15,
        }],
      }],
    };
    provisionAgyHooks(stagingHooks, { HOME: home });
    const after = JSON.parse(fs.readFileSync(hf, 'utf8'));
    assert.deepEqual(after['teharness-fleet'], installedHooks, 'Live installed hook must NOT be downgraded to staging Work/teharness-* path');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('3. fleet-compact-hook multi-part chunking keeps every part <=9000 chars and runtime-overlay deduplicates owner-compact-hook.mjs', () => {
  const entry = buildCompactHookEntry();
  assert.equal(entry.matcher, 'compact');
  assert.equal(entry.hooks.length, 6);
  assert.match(entry.hooks[0].command, /--part 1\/6/);
  assert.match(entry.hooks[5].command, /--part 6\/6/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-compact-parts-'));
  try {
    const big = Array.from({ length: 50 }, (_, i) => `- [rule:R${100 + i} 2026-12-07] ${'y'.repeat(450)}`).join('\n');
    const ovFile = path.join(tmp, 'overlay.txt');
    fs.writeFileSync(ovFile, big, 'utf8');

    const partsOut = [];
    for (let p = 1; p <= 6; p++) {
      const raw = buildCompactOutput({ raw: { source: 'compact' }, overlayContextFile: ovFile, part: p, of: 6 });
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const ctx = parsed.hookSpecificOutput.additionalContext;
      assert.ok(ctx.length <= COMPACT_PART_CHARS, `part ${p} exceeded ${COMPACT_PART_CHARS}: ${ctx.length}`);
      partsOut.push(ctx);
    }
    assert.ok(partsOut.length >= 3);
    const joined = partsOut.join('\n');
    for (let i = 0; i < 50; i++) {
      assert.ok(joined.includes(`rule:R${100 + i}`), `missing rule:R${100 + i}`);
    }

    // Verify runtime-overlay deduplicates when overlay already defines owner-compact-hook.mjs
    const cfgPath = path.join(tmp, 'runtime-overlay.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      version: 1,
      enabled: true,
      reinjectOnCompact: true,
      promptPrefix: 'Operator contract',
      hooks: {
        claude: {
          SessionStart: [{
            matcher: 'compact',
            hooks: [{ type: 'command', command: '/usr/local/bin/node /tmp/owner-compact-hook.mjs --part 1/6', timeout: 10 }],
          }],
        },
      },
    }));
    const prep = prepareRuntimeOverlayStatic({
      stateDir: tmp,
      explicitPath: cfgPath,
      context: { leadId: 'lead-dedup', provider: 'claude', mode: 'ACT', isRemote: false },
    });
    const compactGroups = prep.hooks.SessionStart.filter((g) => g.matcher === 'compact');
    assert.equal(compactGroups.length, 1, 'Should not duplicate compact SessionStart group when owner-compact-hook.mjs is already configured');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
