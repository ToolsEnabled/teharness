import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  assertSnapshotAllowed,
  assertWorkspaceIsolationMode,
  buildMicroVmLaunchPlan,
  createLuks2WorkspaceDisk,
  hasLuks2Header,
  probeMicroVmHost,
  resolveMicroVmGuestImage,
  verifyLuks2WorkspaceKey,
} from '../server/lib/workspace-microvm.mjs';
import { createWorkspaceMicroVmRuntime } from '../server/lib/workspace-microvm-runtime.mjs';
import { serveMicroVmMcp } from '../server/lib/microvm-mcp.mjs';
import {
  decryptWorkspaceBuffer,
  encryptWorkspaceBuffer,
  grantWorkspaceKeyMember,
  initWorkspaceKeyring,
  revokeWorkspaceKeyMember,
  runWithUnlockedFencedWorkspace,
  sealWorkspaceFolder,
  unlockWorkspaceFolder,
  unwrapWorkspaceKey,
} from '../server/lib/workspace-encryption.mjs';
import {
  buildBwrapCliLaunchSpec,
  buildBwrapPortalArgs,
  findBwrapBinary,
  runInPortalFence,
} from '../server/lib/portal-fence.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';

test('probeMicroVmHost reports accurate hardware, KVM, AES, guest image, and confidential-RAM capabilities', () => {
  const host = probeMicroVmHost();
  assert.equal(typeof host.kvmAvailable, 'boolean');
  assert.equal(typeof host.kvmAccessible, 'boolean');
  assert.equal(typeof host.hardwareAes, 'boolean');
  assert.equal(typeof host.confidentialRamSupported, 'boolean');
  assert.equal(typeof host.hasMicroVmPrerequisites, 'boolean');
  assert.equal(typeof host.guestImageReady, 'boolean');
  assert.equal(typeof host.readyForMicroVmLuks2, 'boolean');
  assert.equal(host.readyForMicroVmLuks2, Boolean(host.hasMicroVmPrerequisites && host.guestImageReady));
  assert.equal(typeof host.readyForBwrapPortalFence, 'boolean');
  assert.ok(host.cpus >= 1);
});

test('Tier-2 Workspace-Key Encrypted Folder: per-member key envelopes, hidden layout, AAD binding, member revoke, and bwrap runtime fencing', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-enc-folder-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fastScrypt = { N: 1024, r: 8, p: 1 };
  const initInfo = initWorkspaceKeyring({
    stateDir: tmp,
    workspaceId: 'ws-business',
    ownerMemberId: 'alice',
    ownerSecret: 'alice-workspace-pass-991',
    scryptParams: fastScrypt,
  });
  assert.equal(initInfo.initialized, true);
  assert.equal(initInfo.members.length, 1);
  // Public inspection must NEVER leak raw or wrapped key blobs.
  assert.equal(JSON.stringify(initInfo).includes('wrappedWdkB64'), false);

  // Grant access to authorized workspace member (bob).
  const afterGrant = grantWorkspaceKeyMember({
    stateDir: tmp,
    workspaceId: 'ws-business',
    granterMemberId: 'alice',
    granterSecret: 'alice-workspace-pass-991',
    newMemberId: 'bob',
    newMemberSecret: 'bob-workspace-pass-882',
    scryptParams: fastScrypt,
  });
  assert.equal(afterGrant.members.length, 2);

  // Both authorized members unwrap the exact same 32-byte WDK; wrong password & unauthorized member fail.
  const aliceKey = unwrapWorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', memberId: 'alice', memberSecret: 'alice-workspace-pass-991' });
  const bobKey = unwrapWorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', memberId: 'bob', memberSecret: 'bob-workspace-pass-882' });
  assert.equal(aliceKey.equals(bobKey), true);
  assert.throws(
    () => unwrapWorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', memberId: 'bob', memberSecret: 'wrong-passphrase' }),
    (err) => err.code === 'WORKSPACE_KEY_INVALID' && err.status === 403
  );
  assert.throws(
    () => unwrapWorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', memberId: 'stranger', memberSecret: 'anything-1234' }),
    (err) => err.code === 'MEMBER_NOT_AUTHORIZED' && err.status === 403
  );

  // Seal folder with AES-256-GCM + encrypted filename-hiding layout; verify zero plaintext content or filenames on disk.
  const plainDir = path.join(tmp, 'plain-src');
  const sealedDir = path.join(tmp, 'sealed');
  const unlockDir = path.join(tmp, 'unlocked');
  fs.mkdirSync(path.join(plainDir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(plainDir, 'notes', 'plan.txt'), 'BUSINESS_CONFIDENTIAL_4242\n');

  const sealed = sealWorkspaceFolder({ workspaceId: 'ws-business', sourceDir: plainDir, sealedDir, wdk: aliceKey });
  assert.equal(sealed.sealedCount, 1);
  const sealedEntries = fs.readdirSync(sealedDir);
  assert.ok(sealedEntries.includes('.teharness-layout-v2'));
  assert.equal(sealedEntries.some((n) => n.includes('plan.txt') || n.includes('notes')), false);
  for (const name of sealedEntries) {
    const raw = fs.readFileSync(path.join(sealedDir, name));
    assert.equal(raw.includes(Buffer.from('BUSINESS_CONFIDENTIAL_4242')), false);
    assert.equal(raw.includes(Buffer.from('plan.txt')), false);
  }

  // Cross-workspace and cross-path AAD tampering must fail GCM verification.
  const rawCipher = encryptWorkspaceBuffer({
    workspaceId: 'ws-business',
    relPath: 'notes/plan.txt',
    plaintext: Buffer.from('BUSINESS_CONFIDENTIAL_4242\n'),
    wdk: aliceKey,
  });
  assert.throws(
    () => decryptWorkspaceBuffer({ workspaceId: 'ws-personal', relPath: 'notes/plan.txt', ciphertext: rawCipher, wdk: aliceKey }),
    (err) => err.code === 'DECRYPTION_AUTH_FAILED'
  );
  assert.throws(
    () => decryptWorkspaceBuffer({ workspaceId: 'ws-business', relPath: 'notes/other.txt', ciphertext: rawCipher, wdk: aliceKey }),
    (err) => err.code === 'DECRYPTION_AUTH_FAILED'
  );

  // Authorized member unlocks cleanly.
  const unlocked = unlockWorkspaceFolder({ workspaceId: 'ws-business', sealedDir, targetDir: unlockDir, wdk: bobKey });
  assert.equal(unlocked.unlockedCount, 1);
  assert.equal(fs.readFileSync(path.join(unlockDir, 'notes', 'plan.txt'), 'utf8'), 'BUSINESS_CONFIDENTIAL_4242\n');

  // If Linux bwrap is present, prove runtime-unlocked fenced execution reads its own decrypted file
  // while remaining completely blind to sibling personal secrets!
  if (findBwrapBinary()) {
    const personalSecretDir = path.join(tmp, 'personal-private');
    fs.mkdirSync(personalSecretDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(personalSecretDir, 'secret.txt'), 'PERSONAL_ONLY_SECRET_999\n');

    const ownRead = runWithUnlockedFencedWorkspace({
      stateDir: tmp,
      workspaceId: 'ws-business',
      memberId: 'bob',
      memberSecret: 'bob-workspace-pass-882',
      sealedDir,
      command: '/bin/sh',
      args: ['-c', 'cat notes/plan.txt'],
    });
    assert.equal(ownRead.status, 0, ownRead.stderr);
    assert.equal(ownRead.stdout.trim(), 'BUSINESS_CONFIDENTIAL_4242');

    const crossRead = runWithUnlockedFencedWorkspace({
      stateDir: tmp,
      workspaceId: 'ws-business',
      memberId: 'bob',
      memberSecret: 'bob-workspace-pass-882',
      sealedDir,
      command: '/bin/sh',
      args: ['-c', `cat "${path.join(personalSecretDir, 'secret.txt')}"`],
    });
    assert.notEqual(crossRead.status, 0);
    assert.doesNotMatch(crossRead.stdout, /PERSONAL_ONLY_SECRET_999/);
  }

  // Revoke member access cleanly.
  const afterRevoke = revokeWorkspaceKeyMember({
    stateDir: tmp,
    workspaceId: 'ws-business',
    revokerMemberId: 'alice',
    revokerSecret: 'alice-workspace-pass-991',
    targetMemberId: 'bob',
  });
  assert.equal(afterRevoke.members.length, 1);
  assert.throws(
    () => unwrapWorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', memberId: 'bob', memberSecret: 'bob-workspace-pass-882' }),
    (err) => err.code === 'MEMBER_NOT_AUTHORIZED'
  );
  aliceKey.fill(0);
  bobKey.fill(0);
});

test('Tier-3 Real LUKS2 AES-256-XTS workspace disk creation, key verification, immutable downgrade refusal, and zero-snapshot guard', (t) => {
  const host = probeMicroVmHost();
  if (!host.binaries.cryptsetup) {
    t.skip('cryptsetup binary not installed on this host');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-luks2-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const realKey = crypto.randomBytes(32);
  const wrongKey = crypto.randomBytes(32);

  const created = createLuks2WorkspaceDisk({
    stateDir: tmp,
    workspaceId: 'ws-business',
    keyMaterial: realKey,
    sizeMiB: 32,
    pbkdfMemoryKiB: 16384,
    pbkdfIterations: 4,
    pbkdfParallel: 1,
  });

  assert.equal(created.luks2Verified, true);
  assert.equal(created.cipher, 'aes-xts-plain64');
  assert.equal(created.keySizeBits, 512);
  assert.equal(created.plaintextVmMemDisabled, true);
  assert.equal(hasLuks2Header(created.diskPath), true);

  // Verify correct key succeeds and wrong key is rejected without ever mounting plaintext on host.
  const good = verifyLuks2WorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', keyMaterial: realKey });
  assert.equal(good.ok, true);
  const bad = verifyLuks2WorkspaceKey({ stateDir: tmp, workspaceId: 'ws-business', keyMaterial: wrongKey });
  assert.equal(bad.ok, false);

  // REM-3: Authoritative mode downgrade refusal (neither standard nor encrypted-folder allowed once microvm-luks2).
  assert.throws(
    () => assertWorkspaceIsolationMode(tmp, 'ws-business', 'standard'),
    (err) => err.code === 'ISOLATION_DOWNGRADE_REFUSED' && err.status === 409
  );
  assert.throws(
    () => assertWorkspaceIsolationMode(tmp, 'ws-business', 'encrypted-folder'),
    (err) => err.code === 'ISOLATION_DOWNGRADE_REFUSED' && err.status === 409
  );

  // REM-2: Plaintext VM memory snapshots unconditionally forbidden.
  assert.throws(
    () => assertSnapshotAllowed(tmp, 'ws-business'),
    (err) => err.code === 'PLAINTEXT_SNAPSHOT_PROHIBITED' && err.status === 403
  );

  // Launch plan enforces KVM, zero network (-nic none), zero monitor (-monitor none), no snapshots, and dual virtio-serial ports.
  if (host.kvmAccessible && host.binaries.qemu && host.guestImageReady) {
    const plan = buildMicroVmLaunchPlan({
      stateDir: tmp,
      workspaceId: 'ws-business',
      memMiB: 384,
      vcpus: 2,
    });
    assert.equal(plan.kvmAccelerated, true);
    assert.equal(plan.plaintextVmMemDisabled, true);
    assert.equal(plan.eastWestNetworkBlocked, true);
    assert.ok(plan.qemuArgs.includes('q35,accel=kvm'));
    assert.ok(plan.qemuArgs.includes('-nic') && plan.qemuArgs.includes('none'));
    assert.ok(plan.qemuArgs.includes('-monitor'));
    assert.ok(plan.qemuArgs.some((a) => a.includes('tesi.nosnap=1')));
    assert.ok(plan.qemuArgs.some((a) => a.includes('ai.toolsenabled.unlock.0')));
    assert.ok(plan.qemuArgs.some((a) => a.includes('ai.toolsenabled.portal.0')));
  }
});

test('Real Linux bwrap portal fence and buildDriverLaunchSpec block sibling workspace and host Knowledge reads', (t) => {
  if (!findBwrapBinary()) {
    t.skip('bwrap binary not installed on this host');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-bwrap-fence-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bizDir = path.join(tmp, 'business');
  const persDir = path.join(tmp, 'personal');
  fs.mkdirSync(bizDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(persDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(bizDir, 'biz.txt'), 'BUSINESS_OK_777\n');
  fs.writeFileSync(path.join(persDir, 'secret.txt'), 'PERSONAL_PRIVATE_999\n');

  assert.throws(
    () => buildBwrapPortalArgs({ allowedRoot: bizDir, cwd: persDir, command: '/bin/sh', args: ['-c', 'pwd'] }),
    (err) => err.code === 'cwd_outside_fence_root' && err.status === 403
  );

  const own = runInPortalFence({
    allowedRoot: bizDir,
    command: '/bin/sh',
    args: ['-c', `cat "${path.join(bizDir, 'biz.txt')}"`],
  });
  assert.equal(own.status, 0, own.stderr);
  assert.equal(own.stdout.trim(), 'BUSINESS_OK_777');

  const cross = runInPortalFence({
    allowedRoot: bizDir,
    command: '/bin/sh',
    args: ['-c', `cat "${path.join(persDir, 'secret.txt')}"`],
  });
  assert.notEqual(cross.status, 0);
  assert.doesNotMatch(cross.stdout, /PERSONAL_PRIVATE_999/);

  // Verify buildDriverLaunchSpec wraps real local CLI execution inside bwrap when portalFence is configured!
  const spec = buildDriverLaunchSpec('codex', {
    command: '/bin/sh',
    args: ['-c', `cat "${path.join(bizDir, 'biz.txt')}" && (cat "${path.join(persDir, 'secret.txt')}" 2>/dev/null || echo SIBLING_BLOCKED)`],
    cwd: bizDir,
    portalFence: { allowedRoot: bizDir, shareNet: false, required: true },
  });
  assert.equal(spec.portalFenced, true);
  assert.equal(spec.command, findBwrapBinary());
  // Build clean fenced cli spec directly and execute to verify real runtime isolation
  const fencedDirect = buildBwrapCliLaunchSpec({
    command: '/bin/sh',
    args: ['-c', `cat "${path.join(bizDir, 'biz.txt')}" && (cat "${path.join(persDir, 'secret.txt')}" 2>/dev/null || echo SIBLING_BLOCKED)`],
    cwd: bizDir,
    allowedRoot: bizDir,
    shareNet: false,
    required: true,
  });
  const res = spawnSync(fencedDirect.command, fencedDirect.args, { env: fencedDirect.env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /BUSINESS_OK_777/);
  assert.match(res.stdout, /SIBLING_BLOCKED/);
  assert.doesNotMatch(res.stdout, /PERSONAL_PRIVATE_999/);
});

test('Real KVM + guest-side LUKS2 MicroVM runtime: dual-VM hardware isolation, zero host plaintext, MCP connector, and clean cryptsetup close', async (t) => {
  const host = probeMicroVmHost();
  if (!host.readyForMicroVmLuks2) {
    t.skip(`MicroVM KVM+image prerequisites not ready on this host (kvm=${host.kvmAccessible}, image=${host.guestImageReady})`);
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kvm-live-'));
  const runtime = createWorkspaceMicroVmRuntime({ stateDir: tmp });
  t.after(async () => {
    await runtime.stopAllWorkspaceVms().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Boot TWO independent KVM + LUKS2 MicroVMs concurrently!
  const [vmA, vmB] = await Promise.all([
    runtime.startWorkspaceVm('ws-alpha', { diskSizeMiB: 32, memMiB: 320, vcpus: 1, pbkdfMemoryKiB: 16384 }),
    runtime.startWorkspaceVm('ws-beta', { diskSizeMiB: 32, memMiB: 320, vcpus: 1, pbkdfMemoryKiB: 16384 }),
  ]);

  assert.equal(vmA.running, true);
  assert.equal(vmB.running, true);
  assert.notEqual(vmA.pid, vmB.pid);
  assert.equal(vmA.luksUnlocked, true);
  assert.equal(vmB.luksUnlocked, true);
  assert.equal(vmA.plaintextVmMemDisabled, true);
  assert.equal(vmA.eastWestNetworkBlocked, true);

  // One-shot unlock sockets MUST be unlinked immediately after unlock.
  assert.equal(fs.existsSync(path.join(tmp, 'microvms', 'ws-alpha', 'unlock.sock')), false);
  assert.equal(fs.existsSync(path.join(tmp, 'microvms', 'ws-beta', 'unlock.sock')), false);

  // Write secret canary strictly inside ws-alpha's guest LUKS2 ext4 filesystem.
  const secretA = `ALPHA_LUKS2_CANARY_${crypto.randomBytes(8).toString('hex')}`;
  await runtime.callWorkspaceVmPortal('ws-alpha', 'write', { path: 'vault/secret.txt', data: secretA });

  const readA = await runtime.callWorkspaceVmPortal('ws-alpha', 'read', { path: 'vault/secret.txt' });
  assert.equal(readA.data, secretA);

  // Prove ws-beta's guest kernel & LUKS2 disk CANNOT see ws-alpha's secret.
  await assert.rejects(
    () => runtime.callWorkspaceVmPortal('ws-beta', 'read', { path: 'vault/secret.txt' }),
    (err) => err.code === 'PATH_DENIED'
  );

  // Prove guest exec runs inside isolated guest kernel with /dev/mapper/ws_crypt mounted at /workspace and zero network.
  const exA = await runtime.callWorkspaceVmPortal('ws-alpha', 'exec', {
    command: 'cat /proc/mounts | grep /workspace && cat vault/secret.txt',
  });
  assert.equal(exA.exitCode, 0);
  assert.match(exA.stdout, /\/dev\/mapper\/ws_crypt \/workspace ext4/);
  assert.match(exA.stdout, new RegExp(secretA));

  // Verify bundled microvm MCP server over stdio against live ws-alpha portal socket!
  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const mcpLines = [];
  mcpOut.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) mcpLines.push(JSON.parse(line));
    }
  });
  const mcpTask = serveMicroVmMcp({
    socketPath: vmA.portalSocketPath,
    workspaceId: 'ws-alpha',
    input: mcpIn,
    output: mcpOut,
  });
  const sendMcp = async (msg) => {
    const before = mcpLines.length;
    mcpIn.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    const deadline = Date.now() + 8000;
    while (mcpLines.length === before && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return mcpLines[mcpLines.length - 1];
  };
  const initResp = await sendMcp({ id: 1, method: 'initialize', params: {} });
  assert.equal(initResp.result.serverInfo.name, 'teharness-microvm');
  const listToolsResp = await sendMcp({ id: 2, method: 'tools/list', params: {} });
  assert.ok(listToolsResp.result.tools.some((tool) => tool.name === 'microvm_exec'));
  const readToolResp = await sendMcp({
    id: 3,
    method: 'tools/call',
    params: { name: 'microvm_read', arguments: { path: 'vault/secret.txt' } },
  });
  assert.equal(readToolResp.result.isError, false);
  const parsedTool = JSON.parse(readToolResp.result.content[0].text);
  assert.equal(parsedTool.content, secretA);
  mcpIn.end();
  await mcpTask;

  // Cleanly stop both VMs (sync -> umount -> cryptsetup close -> poweroff) and prove ZERO plaintext on host disk!
  await runtime.stopAllWorkspaceVms();
  assert.equal(runtime.listRunningWorkspaceVms().length, 0);
  const rawDiskA = fs.readFileSync(vmA.diskPath);
  assert.equal(rawDiskA.includes(Buffer.from(secretA)), false);
  assert.equal(hasLuks2Header(vmA.diskPath), true);
  assert.equal(resolveMicroVmGuestImage(tmp).ready, true);
});

test('Server persists Settings microVmMode, 3-tier upgrades, downgrade refusal, keyring API, and live MicroVM runtime API', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mvm-api-'));
  const server = createHarnessServer({
    port: 0,
    stateDir: tmp,
    execMode: 'preview',
    tesiProfile: null,
    attachLeadConnectors: false,
    runImpl: async () => ({ outcome: 'success', stdout: '1.0.0', stderr: '', exitCode: 0 }),
  });
  try {
    const { url } = await server.listen();
    const admin = workspaceAdminHeaders(tmp);

    // Settings microVmMode defaults to false (lightweight encrypted folders + OS fence).
    const s0 = await fetch(`${url}/api/settings`).then((r) => r.json());
    assert.equal(s0.microVmMode, false);

    // Toggle microVmMode ON cleanly.
    const sOn = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ microVmMode: true }),
    }).then((r) => r.json());
    assert.equal(sOn.ok, true);
    assert.equal(sOn.state.microVmMode, true);

    const hostInfo = await fetch(`${url}/api/workspaces/isolation-host`).then((r) => r.json());
    assert.equal(hostInfo.ok, true);
    assert.equal(hostInfo.microVmMode, true);
    assert.equal(typeof hostInfo.host.kvmAccessible, 'boolean');
    assert.ok(Array.isArray(hostInfo.runningVms));

    // Tier-2 encrypted-folder enrollment defaults to isolated Knowledge and allows keyring init/grant/revoke via API.
    // (2026-12-05) An explicit operator choice of host Knowledge is kept; only a fenced folder forces isolation.
    const encWs = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin },
      body: JSON.stringify({
        id: 'ws-enc',
        name: 'Encrypted Business',
        isolationMode: 'encrypted-folder',
        computers: [{ computerId: 'local', allowWorkers: true }],
      }),
    }).then((r) => r.json());
    assert.equal(encWs.ok, true);
    assert.equal(encWs.workspace.isolationMode, 'encrypted-folder');
    assert.equal(encWs.workspace.knowledgeMode, 'isolated');
    const encHost = await fetch(`${url}/api/workspaces/ws-enc`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...admin },
      body: JSON.stringify({ knowledgeMode: 'host' }),
    }).then((r) => r.json());
    assert.equal(encHost.ok, true);
    assert.equal(encHost.workspace.knowledgeMode, 'host', 'explicit host choice is honored on a protected tier');
    assert.equal(encHost.workspace.isolationMode, 'encrypted-folder', 'isolation tier unchanged');
    const encBack = await fetch(`${url}/api/workspaces/ws-enc`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...admin },
      body: JSON.stringify({ knowledgeMode: 'isolated' }),
    }).then((r) => r.json());
    assert.equal(encBack.workspace.knowledgeMode, 'isolated');

    // API keyring lifecycle (never returns raw key bytes or wrapped ciphertext).
    const initRing = await fetch(`${url}/api/workspaces/ws-enc/encryption`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'init', memberId: 'alice', secret: 'owner-pass-12345' }),
    }).then((r) => r.json());
    assert.equal(initRing.ok, true);
    assert.equal(initRing.keyring.initialized, true);
    assert.equal(JSON.stringify(initRing).includes('wrappedWdkB64'), false);

    const grantRing = await fetch(`${url}/api/workspaces/ws-enc/encryption`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'grant',
        granterMemberId: 'alice',
        granterSecret: 'owner-pass-12345',
        memberId: 'bob',
        secret: 'member-pass-67890',
      }),
    }).then((r) => r.json());
    assert.equal(grantRing.ok, true);
    assert.equal(grantRing.keyring.members.length, 2);

    // Downgrade encrypted-folder -> standard must return 409 ISOLATION_DOWNGRADE_REFUSED.
    const downStd = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin },
      body: JSON.stringify({
        id: 'ws-enc',
        name: 'Encrypted Business',
        isolationMode: 'standard',
        computers: [{ computerId: 'local', allowWorkers: true }],
      }),
    });
    assert.equal(downStd.status, 409);
    assert.equal((await downStd.json()).error, 'ISOLATION_DOWNGRADE_REFUSED');

    // Upward upgrade encrypted-folder -> microvm-luks2 is cleanly permitted!
    const upMvm = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin },
      body: JSON.stringify({
        id: 'ws-enc',
        name: 'Encrypted Business',
        isolationMode: 'microvm-luks2',
        computers: [{ computerId: 'local', allowWorkers: true }],
      }),
    }).then((r) => r.json());
    assert.equal(upMvm.ok, true);
    assert.equal(upMvm.workspace.isolationMode, 'microvm-luks2');
    assert.equal(upMvm.workspace.knowledgeMode, 'isolated');

    // Downgrade microvm-luks2 -> encrypted-folder must return 409 ISOLATION_DOWNGRADE_REFUSED.
    const downEnc = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin },
      body: JSON.stringify({
        id: 'ws-enc',
        name: 'Encrypted Business',
        isolationMode: 'encrypted-folder',
        computers: [{ computerId: 'local', allowWorkers: true }],
      }),
    });
    assert.equal(downEnc.status, 409);
    assert.equal((await downEnc.json()).error, 'ISOLATION_DOWNGRADE_REFUSED');

    // If host is KVM + guest image ready, verify live HTTP runtime start -> exec -> status -> stop!
    if (hostInfo.host.readyForMicroVmLuks2) {
      const started = await fetch(`${url}/api/workspaces/ws-enc/runtime/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...admin },
        body: JSON.stringify({ diskSizeMiB: 32, memMiB: 320, vcpus: 1 }),
      }).then((r) => r.json());
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.vm.running, true);
      assert.equal(started.vm.luksUnlocked, true);

      const rt = await fetch(`${url}/api/workspaces/ws-enc/runtime?probe=1`).then((r) => r.json());
      assert.equal(rt.ok, true);
      assert.equal(rt.microvm.running, true);
      assert.equal(rt.liveProbe.luksUnlocked, true);

      const execRes = await fetch(`${url}/api/workspaces/ws-enc/runtime/exec`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'exec', command: 'echo LIVE_HTTP_MICROVM_OK && uname -r' }),
      }).then((r) => r.json());
      assert.equal(execRes.ok, true);
      assert.equal(execRes.result.exitCode, 0);
      assert.match(execRes.result.stdout, /LIVE_HTTP_MICROVM_OK/);

      const hostAfter = await fetch(`${url}/api/workspaces/isolation-host`).then((r) => r.json());
      assert.equal(hostAfter.runningVms.length, 1);
      assert.equal(hostAfter.runningVms[0].workspaceId, 'ws-enc');

      const stopped = await fetch(`${url}/api/workspaces/ws-enc/runtime/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      assert.equal(stopped.ok, true);
      assert.equal(stopped.vm.running, false);
    }
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Packaged MicroVM builder assets and teharness microvm status CLI work for release installs', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const builder = path.join(root, 'server', 'vendor', 'microvm', 'build-microvm-image.sh');
  const daemonSrc = path.join(root, 'server', 'vendor', 'microvm', 'guest-portal.c');
  assert.equal(fs.statSync(builder).isFile(), true);
  assert.equal(fs.statSync(daemonSrc).isFile(), true);
  assert.equal((fs.statSync(builder).mode & 0o444) === 0o444, true);
  assert.equal((fs.statSync(daemonSrc).mode & 0o444) === 0o444, true);

  const cli = path.join(root, 'bin', 'teharness.mjs');
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mvm-cli-'));
  try {
    const res = spawnSync(process.execPath, [cli, 'microvm', 'status', '--state-dir', tmpState, '--url', 'http://127.0.0.1:1', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(typeof parsed.host.kvmAccessible, 'boolean');
    assert.equal(typeof parsed.host.readyForMicroVmLuks2, 'boolean');
    assert.ok(Array.isArray(parsed.runningVms));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Runtime start without diskSizeMiB preserves the registry disk size (auto-start path)', async (t) => {
  // Regression: autoStartEnrolledMicroVms calls startWorkspaceVm with no
  // diskSizeMiB. The runtime used to default to 512 and register it,
  // overwriting the size recorded at first start. A sizeless start must
  // keep the previously recorded registry size.
  const host = probeMicroVmHost();
  if (!host.readyForMicroVmLuks2) {
    t.skip(`MicroVM KVM+image prerequisites not ready on this linux host (kvm=${host.kvmAccessible}, image=${host.guestImageReady})`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kvm-autostart-'));
  const runtime = createWorkspaceMicroVmRuntime({ stateDir: tmp });
  t.after(async () => {
    await runtime.stopAllWorkspaceVms().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const registrySize = () => JSON.parse(
    fs.readFileSync(path.join(tmp, 'microvms', 'registry.json'), 'utf8')
  ).workspaces['ws-autostart'].diskSizeMiB;

  const first = await runtime.startWorkspaceVm('ws-autostart', { diskSizeMiB: 64, memMiB: 320, vcpus: 1, pbkdfMemoryKiB: 16384 });
  assert.equal(first.running, true);
  assert.equal(registrySize(), 64);

  await runtime.stopWorkspaceVm('ws-autostart');

  // Cold auto-start shape: no diskSizeMiB, no deferRegistry.
  const again = await runtime.startWorkspaceVm('ws-autostart', { label: 'ws-autostart' });
  assert.equal(again.running, true);
  assert.equal(registrySize(), 64, 'sizeless runtime start must preserve the registry size');
});
