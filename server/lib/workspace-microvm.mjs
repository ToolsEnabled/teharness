// Business-grade Workspace MicroVM + LUKS2 Runtime-Encrypted Disk Isolation Engine.
// Enforces the security invariants audited in LUKS2-REMEDIATION-PLAN.md:
//   1. Authoritative per-workspace encryption/isolation registry with immutable downgrade refusal.
//   2. LUKS2 AES-256-XTS (512-bit key, Argon2id) per-workspace encrypted overlay disk + magic header probe.
//   3. Verified guest kernel + minimal dm-crypt initramfs discovery with SHA-256 manifest validation.
//   4. Strict prohibition on plaintext VM memory snapshots (plaintextVmMemDisabled = true, zero vm.mem/vm.snap).
//   5. Clean stop + key zeroization on sleep/close, zero east-west VM network (-nic none), honest crypto telemetry.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { effectiveUserHomeDir, nonSeatXdgDir } from './state-migration.mjs';

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;
export const LUKS_MAGIC = Buffer.from([0x4c, 0x55, 0x4b, 0x53, 0xba, 0xbe]); // "LUKS\xba\xbe"
export const REGISTRY_VERSION = 1;
export const ISOLATION_MODES = Object.freeze(['standard', 'encrypted-folder', 'microvm-luks2']);
const ISOLATION_RANK = Object.freeze({ standard: 0, 'encrypted-folder': 1, 'microvm-luks2': 2 });

export const MICROVM_CONTAINMENT_ERROR = 'microvm_containment_required';
export const MICROVM_REMOTE_SPAWN_BLOCKED_ERROR = 'microvm_remote_spawn_blocked';
export const MICROVM_MODE_OFF_ERROR = 'microvm_mode_off';
export const MICROVM_NOT_RUNNING_ERROR = 'microvm_not_running';
export const MICROVM_FENCE_REQUIRED_ERROR = 'microvm_fence_required';

export function isMicroVmWorkspace(wsObj) {
  return Boolean(wsObj && typeof wsObj === 'object' && wsObj.isolationMode === 'microvm-luks2');
}

const IMAGE_VERIFY_CACHE = new Map();

function findBin(candidates) {
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch { /* absent */ }
  }
  return null;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function resolveMicroVmGuestImage(stateDir = null, env = process.env) {
  const candidates = [];
  if (env?.TEHARNESS_MICROVM_IMAGE_DIR) candidates.push(path.resolve(env.TEHARNESS_MICROVM_IMAGE_DIR));
  if (stateDir) candidates.push(path.join(path.resolve(stateDir), 'microvm-images'));
  const cleanXdgState = nonSeatXdgDir(env?.XDG_STATE_HOME);
  if (cleanXdgState) {
    candidates.push(path.join(cleanXdgState, 'teharness', 'microvm-images'));
  }
  const homeDir = effectiveUserHomeDir(env);
  if (homeDir) {
    candidates.push(path.join(homeDir, '.local', 'state', 'teharness', 'microvm-images'));
  }

  const seen = new Set();
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const kernelPath = path.join(dir, 'vmlinuz');
    const initrdPath = path.join(dir, 'initramfs-microvm.cpio.gz');
    const manifestPath = path.join(dir, 'manifest.json');
    try {
      const kStat = fs.statSync(kernelPath);
      const iStat = fs.statSync(initrdPath);
      if (!kStat.isFile() || !iStat.isFile() || kStat.size < 1024 * 1024 || iStat.size < 1024 * 1024) continue;
      let manifest = null;
      let mStat = null;
      try {
        mStat = fs.statSync(manifestPath);
        if (mStat.isFile()) manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch { /* optional manifest */ }

      const cacheKey = `${dir}:${kStat.size}:${kStat.mtimeMs}:${iStat.size}:${iStat.mtimeMs}:${mStat?.mtimeMs || 0}`;
      const cached = IMAGE_VERIFY_CACHE.get(cacheKey);
      if (cached) return cached;

      let manifestShaVerified = false;
      if (manifest?.vmlinuz?.sha256 && manifest?.initramfs?.sha256) {
        const kSha = sha256File(kernelPath);
        const iSha = sha256File(initrdPath);
        if (kSha !== manifest.vmlinuz.sha256 || iSha !== manifest.initramfs.sha256) {
          continue; // Integrity mismatch — skip corrupt/tampered image directory
        }
        manifestShaVerified = true;
      }

      const result = {
        ready: true,
        dir,
        kernelPath,
        initrdPath,
        manifestPath: manifest ? manifestPath : null,
        kernelVersion: manifest?.kernelVersion || null,
        builtAt: manifest?.builtAt || null,
        kernelBytes: kStat.size,
        initrdBytes: iStat.size,
        manifestShaVerified,
      };
      if (IMAGE_VERIFY_CACHE.size > 16) IMAGE_VERIFY_CACHE.clear();
      IMAGE_VERIFY_CACHE.set(cacheKey, result);
      return result;
    } catch { /* try next candidate */ }
  }

  return {
    ready: false,
    dir: candidates[0] || null,
    kernelPath: null,
    initrdPath: null,
    manifestPath: null,
    kernelVersion: null,
    builtAt: null,
    kernelBytes: 0,
    initrdBytes: 0,
    manifestShaVerified: false,
  };
}

export function probeMicroVmHost(env = process.env, stateDir = null) {
  let cpuFlags = new Set();
  let cpuModel = '';
  try {
    const info = fs.readFileSync('/proc/cpuinfo', 'utf8');
    const m = info.match(/^model name\s*:\s*(.+)$/m);
    if (m) cpuModel = m[1].trim();
    const f = info.match(/^flags\s*:\s*(.+)$/m);
    if (f) cpuFlags = new Set(f[1].trim().split(/\s+/));
  } catch { /* non-Linux or unreadable */ }

  let kvmAvailable = false;
  let kvmAccessible = false;
  try {
    fs.statSync('/dev/kvm');
    kvmAvailable = true;
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    kvmAccessible = true;
  } catch { /* absent or no permission */ }

  const firecracker = findBin([env.TEHARNESS_FIRECRACKER_BIN, '/usr/local/bin/firecracker', '/usr/bin/firecracker']);
  const qemu = findBin([env.TEHARNESS_QEMU_BIN, '/usr/bin/qemu-system-x86_64', '/usr/local/bin/qemu-system-x86_64']);
  const cryptsetup = findBin([env.TEHARNESS_CRYPTSETUP_BIN, '/sbin/cryptsetup', '/usr/sbin/cryptsetup', '/usr/bin/cryptsetup']);
  const explicitBwrap = typeof env?.TEHARNESS_BWRAP_BIN === 'string' && env.TEHARNESS_BWRAP_BIN.trim()
    ? env.TEHARNESS_BWRAP_BIN.trim()
    : '';
  const bwrap = explicitBwrap
    ? (['none', 'off', 'false', '0'].includes(explicitBwrap.toLowerCase()) ? null : findBin([explicitBwrap]))
    : findBin(['/usr/bin/bwrap', '/bin/bwrap']);
  const mksquashfs = findBin(['/usr/bin/mksquashfs', '/sbin/mksquashfs']);

  const hardwareAes = cpuFlags.has('aes') || cpuFlags.has('vaes');
  const confidentialRam = {
    amdSevSnp: cpuFlags.has('sev_snp') || fs.existsSync('/dev/sev-guest'),
    intelTdx: cpuFlags.has('tdx_guest') || fs.existsSync('/dev/tdx_guest'),
    intelTme: cpuFlags.has('tme') || cpuFlags.has('mktme'),
  };

  const guestImage = resolveMicroVmGuestImage(stateDir, env);
  const hasMicroVmPrerequisites = Boolean(kvmAccessible && (firecracker || qemu) && cryptsetup);

  return {
    platform: process.platform,
    arch: process.arch,
    cpuModel,
    cpus: os.cpus().length,
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    kvmAvailable,
    kvmAccessible,
    hardwareAes,
    confidentialRam,
    confidentialRamSupported: confidentialRam.amdSevSnp || confidentialRam.intelTdx,
    binaries: { firecracker, qemu, cryptsetup, bwrap, mksquashfs },
    hypervisor: qemu ? 'qemu-kvm' : (firecracker ? 'firecracker' : null),
    hasMicroVmPrerequisites,
    guestImage,
    guestImageReady: Boolean(guestImage.ready),
    readyForMicroVmLuks2: Boolean(hasMicroVmPrerequisites && guestImage.ready),
    readyForBwrapPortalFence: Boolean(bwrap),
  };
}

export function hasLuks2Header(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(8);
      const n = fs.readSync(fd, buf, 0, 8, 0);
      if (n < 8) return false;
      const version = buf.readUInt16BE(6);
      return buf.subarray(0, 6).equals(LUKS_MAGIC) && version === 2;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function registryPath(stateDir) {
  return path.join(path.resolve(stateDir), 'microvms', 'registry.json');
}

function writePrivateAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
  }
}

export function readIsolationRegistry(stateDir) {
  const file = registryPath(stateDir);
  if (!fs.existsSync(file)) return { version: REGISTRY_VERSION, workspaces: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.workspaces !== 'object') {
    throw Object.assign(new Error('isolation_registry_corrupt'), { code: 'isolation_registry_corrupt', status: 500 });
  }
  return parsed;
}

/** Deep-copy the isolation registry so a failed workspace transaction can restore it exactly. */
export function snapshotIsolationRegistry(stateDir) {
  try { return JSON.parse(JSON.stringify(readIsolationRegistry(stateDir))); } catch { return null; }
}

export function restoreIsolationRegistry(stateDir, snapshot) {
  if (snapshot && typeof snapshot === 'object') writePrivateAtomic(registryPath(stateDir), snapshot);
}

export function workspaceMicroVmDir(stateDir, workspaceId) {
  if (!SAFE_ID.test(String(workspaceId || ''))) {
    throw Object.assign(new Error('invalid_workspace_id'), { code: 'invalid_workspace_id', status: 400 });
  }
  const base = path.join(path.resolve(stateDir), 'microvms');
  const dir = path.join(base, workspaceId);
  const rel = path.relative(base, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('microvm_path_escape'), { code: 'microvm_path_escape', status: 400 });
  }
  return dir;
}

// Empty host stub directory (<stateDir>/microvms/<wsId>/agent-sandbox, mode 0700) used as the
// sole bwrap allowedRoot and cwd for local agent processes in a microvm-luks2 workspace.
// Strictly an empty sandbox directory — never the host workspace path.
export function workspaceMicroVmAgentSandboxDir(stateDir, workspaceId, { ensure = true } = {}) {
  const vmDir = workspaceMicroVmDir(stateDir, workspaceId);
  const sandboxDir = path.join(vmDir, 'agent-sandbox');
  if (ensure) {
    fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(sandboxDir, 0o700); } catch { /* best-effort */ }
    }
  }
  return sandboxDir;
}

export function assertMicroVmExecutionTarget({
  wsObj,
  computerId = 'local',
  isRemote = false,
  microVmMode = false,
  vmStatus = null,
  requireRunningVm = false,
  requireLinuxBwrap = false,
  bwrapAvailable = true,
} = {}) {
  if (!isMicroVmWorkspace(wsObj)) {
    return { ok: true, microVmContained: false };
  }
  const normComputerId = typeof computerId === 'string' ? computerId.trim() : '';
  if (isRemote || (normComputerId && normComputerId !== 'local')) {
    throw Object.assign(
      new Error('Workspace is in MicroVM (LUKS2) mode; agents cannot spawn on remote or paired computers outside the workspace MicroVM.'),
      { code: MICROVM_REMOTE_SPAWN_BLOCKED_ERROR, error: MICROVM_REMOTE_SPAWN_BLOCKED_ERROR, status: 409 }
    );
  }
  if (!microVmMode) {
    throw Object.assign(
      new Error('Workspace is in MicroVM (LUKS2) mode, but MicroVM Mode is off in Settings; refusing to spawn agent outside the MicroVM.'),
      { code: MICROVM_MODE_OFF_ERROR, error: MICROVM_MODE_OFF_ERROR, status: 409 }
    );
  }
  if (requireRunningVm) {
    const portalReady = Boolean(
      vmStatus
      && vmStatus.running
      && vmStatus.luksUnlocked
      && typeof vmStatus.portalSocketPath === 'string'
      && vmStatus.portalSocketPath
      && fs.existsSync(vmStatus.portalSocketPath)
    );
    if (!portalReady) {
      throw Object.assign(
        new Error('Workspace MicroVM (LUKS2) is not running and unlocked; refusing to spawn agent outside the MicroVM.'),
        { code: MICROVM_NOT_RUNNING_ERROR, error: MICROVM_NOT_RUNNING_ERROR, status: 503 }
      );
    }
  }
  if (requireLinuxBwrap && (process.platform !== 'linux' || !bwrapAvailable)) {
    throw Object.assign(
      new Error('Linux bubblewrap (bwrap) containment is required to run agents strictly inside a MicroVM (LUKS2) workspace; refusing unfenced host spawn.'),
      { code: MICROVM_FENCE_REQUIRED_ERROR, error: MICROVM_FENCE_REQUIRED_ERROR, status: 503 }
    );
  }
  return { ok: true, microVmContained: true };
}

// Authoritative REM-3 mode binding: 3-tier hierarchy (standard < encrypted-folder < microvm-luks2).
// Once a workspace is enrolled in encrypted-folder or microvm-luks2 (or its disk carries a LUKS2
// magic header), it can upgrade upward cleanly, but can NEVER silently downgrade to a weaker tier
// or allow plaintext vm.mem/vm.snap snapshots.
export function assertWorkspaceIsolationMode(stateDir, workspaceId, requestedMode = null) {
  if (requestedMode !== null && requestedMode !== undefined && !ISOLATION_MODES.includes(requestedMode)) {
    throw Object.assign(
      new Error(`Invalid isolationMode "${requestedMode}". Must be one of: ${ISOLATION_MODES.join(', ')}.`),
      { code: 'invalid_isolation_mode', status: 400 }
    );
  }
  const reg = readIsolationRegistry(stateDir);
  const existing = reg.workspaces[workspaceId] || null;
  const dir = workspaceMicroVmDir(stateDir, workspaceId);
  const diskPath = path.join(dir, 'overlay.luks.img');
  const diskIsLuks2 = hasLuks2Header(diskPath);

  const boundMode = diskIsLuks2
    ? 'microvm-luks2'
    : (ISOLATION_MODES.includes(existing?.mode) ? existing.mode : 'standard');

  if (requestedMode && ISOLATION_RANK[requestedMode] < ISOLATION_RANK[boundMode]) {
    throw Object.assign(
      new Error(`Workspace "${workspaceId}" is authoritatively bound to ${boundMode}; downgrade to "${requestedMode}" is refused.`),
      { code: 'ISOLATION_DOWNGRADE_REFUSED', status: 409 }
    );
  }
  const effectiveMode = requestedMode || boundMode;

  return {
    workspaceId,
    mode: effectiveMode,
    diskPath,
    diskIsLuks2,
    plaintextVmMemDisabled: effectiveMode === 'microvm-luks2',
    eastWestNetworkBlocked: effectiveMode === 'microvm-luks2',
    folderEncryptionRequired: effectiveMode === 'encrypted-folder' || effectiveMode === 'microvm-luks2',
    record: existing,
  };
}

export function registerProtectedWorkspace(stateDir, workspaceId, { mode = 'encrypted-folder', diskSizeMiB = null, hypervisor = 'auto', label = '' } = {}) {
  const binding = assertWorkspaceIsolationMode(stateDir, workspaceId, mode);
  if (binding.mode === 'standard') return null;
  const dir = workspaceMicroVmDir(stateDir, workspaceId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const reg = readIsolationRegistry(stateDir);
  const now = new Date().toISOString();
  const prev = reg.workspaces[workspaceId] || {};
  const isMicroVm = binding.mode === 'microvm-luks2';
  const record = {
    ...prev,
    workspaceId,
    label: label || prev.label || workspaceId,
    mode: binding.mode,
    cipher: isMicroVm ? 'aes-xts-plain64' : 'aes-256-gcm',
    keySizeBits: isMicroVm ? 512 : 256,
    kdf: isMicroVm ? 'argon2id' : 'scrypt',
    ...(isMicroVm ? {
      diskPath: binding.diskPath,
      diskSizeMiB: Number(diskSizeMiB) || prev.diskSizeMiB || 512,
      hypervisor: hypervisor || prev.hypervisor || 'auto',
      plaintextVmMemDisabled: true,
      eastWestNetworkBlocked: true,
      cleanStopRequired: true,
    } : {
      portalFenceRequired: true,
    }),
    createdAt: prev.createdAt || now,
    updatedAt: now,
  };
  reg.workspaces[workspaceId] = record;
  writePrivateAtomic(registryPath(stateDir), reg);
  return record;
}

export function assertSnapshotAllowed(stateDir, workspaceId) {
  const binding = assertWorkspaceIsolationMode(stateDir, workspaceId);
  if (binding.plaintextVmMemDisabled) {
    throw Object.assign(
      new Error(`Plaintext VM memory snapshots (vm.mem/vm.snap) are unconditionally prohibited for encrypted workspace "${workspaceId}". Use clean stop + cryptsetup close.`),
      { code: 'PLAINTEXT_SNAPSHOT_PROHIBITED', status: 403 }
    );
  }
  return true;
}

export function registerEncryptedWorkspace(stateDir, workspaceId, { diskSizeMiB = null, hypervisor = 'auto', label = '' } = {}) {
  return registerProtectedWorkspace(stateDir, workspaceId, {
    mode: 'microvm-luks2',
    diskSizeMiB,
    hypervisor,
    label,
  });
}

// Create a genuine LUKS2 AES-256-XTS (512-bit key) encrypted workspace disk image.
// Key material is piped strictly via stdin (never argv, env, or temp files) and zeroed after format.
// Uses exclusive fs.linkSync so concurrent callers cannot overwrite an existing encrypted disk.
export function createLuks2WorkspaceDisk({
  stateDir,
  workspaceId,
  keyMaterial,
  sizeMiB = 512,
  pbkdfMemoryKiB = 65536,
  pbkdfIterations = 4,
  pbkdfParallel = 1,
  deferRegistry = false,
} = {}) {
  if (!Buffer.isBuffer(keyMaterial) || keyMaterial.length < 32) {
    throw Object.assign(new Error('LUKS2 workspace key must be a Buffer of at least 32 random bytes.'), { code: 'INVALID_KEY_MATERIAL', status: 400 });
  }
  const host = probeMicroVmHost(process.env, stateDir);
  if (!host.binaries.cryptsetup) {
    throw Object.assign(new Error('cryptsetup binary not found on this host.'), { code: 'CRYPTSETUP_UNAVAILABLE', status: 503 });
  }
  // When deferRegistry is set, the caller owns the registry write and must
  // make it only after its committed audit is durable; do not register here.
  const diskPath = deferRegistry
    ? path.join(workspaceMicroVmDir(stateDir, workspaceId), 'overlay.luks.img')
    : registerEncryptedWorkspace(stateDir, workspaceId, { diskSizeMiB: sizeMiB }).diskPath;
  if (deferRegistry) fs.mkdirSync(path.dirname(diskPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(diskPath)) {
    throw Object.assign(new Error(`Workspace disk already exists: ${diskPath}`), { code: 'WORKSPACE_DISK_EXISTS', status: 409 });
  }

  const tmpDisk = `${diskPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const keyCopy = Buffer.from(keyMaterial);
  try {
    const fd = fs.openSync(tmpDisk, 'wx', 0o600);
    try {
      fs.ftruncateSync(fd, Math.max(32, Number(sizeMiB)) * 1024 * 1024);
    } finally {
      fs.closeSync(fd);
    }
    const res = spawnSync(host.binaries.cryptsetup, [
      'luksFormat',
      '--batch-mode',
      '--type', 'luks2',
      '--cipher', 'aes-xts-plain64',
      '--key-size', '512',
      '--hash', 'sha256',
      '--pbkdf', 'argon2id',
      '--pbkdf-memory', String(Math.max(32, Number(pbkdfMemoryKiB) || 65536)),
      '--pbkdf-force-iterations', String(Math.max(4, Number(pbkdfIterations) || 4)),
      '--pbkdf-parallel', String(Math.max(1, Number(pbkdfParallel) || 1)),
      '--key-file', '-',
      tmpDisk,
    ], {
      input: keyCopy,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      throw Object.assign(
        new Error(`cryptsetup luksFormat failed (${res.status}): ${(res.stderr || res.error?.message || '').trim()}`),
        { code: 'LUKS2_FORMAT_FAILED', status: 500 }
      );
    }
    try {
      fs.linkSync(tmpDisk, diskPath);
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw Object.assign(new Error(`Workspace disk already exists: ${diskPath}`), { code: 'WORKSPACE_DISK_EXISTS', status: 409 });
      }
      throw err;
    }
    fs.rmSync(tmpDisk, { force: true });
    if (process.platform !== 'win32') fs.chmodSync(diskPath, 0o600);
  } catch (err) {
    try { fs.rmSync(tmpDisk, { force: true }); } catch { /* ignore */ }
    throw err;
  } finally {
    keyCopy.fill(0);
  }

  if (!hasLuks2Header(diskPath)) {
    throw Object.assign(new Error('Formatted workspace disk failed LUKS2 header verification.'), { code: 'LUKS2_VERIFY_FAILED', status: 500 });
  }
  return {
    workspaceId,
    diskPath,
    sizeMiB: Math.max(32, Number(sizeMiB)),
    luks2Verified: true,
    cipher: 'aes-xts-plain64',
    keySizeBits: 512,
    plaintextVmMemDisabled: true,
  };
}

// Verify a candidate key against a LUKS2 disk without mounting or exposing plaintext on the host!
// Uses `cryptsetup open --test-passphrase` with key strictly via stdin, zeroizing buffer immediately.
export function verifyLuks2WorkspaceKey({ stateDir, workspaceId, keyMaterial } = {}) {
  const binding = assertWorkspaceIsolationMode(stateDir, workspaceId);
  if (!binding.diskIsLuks2) {
    throw Object.assign(new Error('Workspace disk is not a LUKS2 volume.'), { code: 'NOT_LUKS2_VOLUME', status: 400 });
  }
  const host = probeMicroVmHost(process.env, stateDir);
  if (!host.binaries.cryptsetup) {
    throw Object.assign(new Error('cryptsetup binary not found on this host.'), { code: 'CRYPTSETUP_UNAVAILABLE', status: 503 });
  }
  const keyCopy = Buffer.isBuffer(keyMaterial) ? Buffer.from(keyMaterial) : Buffer.from(String(keyMaterial || ''), 'utf8');
  try {
    const res = spawnSync(host.binaries.cryptsetup, [
      'open', '--test-passphrase', '--type', 'luks2', '--key-file', '-', binding.diskPath,
    ], {
      input: keyCopy,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
    });
    return { ok: !res.error && res.status === 0, exitCode: res.status };
  } finally {
    keyCopy.fill(0);
  }
}

export function buildMicroVmLaunchPlan({
  stateDir,
  workspaceId,
  kernelPath = null,
  initrdPath = null,
  rootfsPath = null,
  memMiB = 384,
  vcpus = 2,
  unlockSocketPath = null,
  portalSocketPath = null,
  env = process.env,
} = {}) {
  const binding = assertWorkspaceIsolationMode(stateDir, workspaceId, 'microvm-luks2');
  const host = probeMicroVmHost(env, stateDir);
  if (!host.kvmAccessible) {
    throw Object.assign(new Error('/dev/kvm is not accessible on this host.'), { code: 'KVM_UNAVAILABLE', status: 503 });
  }
  if (!binding.diskIsLuks2) {
    throw Object.assign(new Error('Encrypted workspace requires an initialized LUKS2 overlay disk before VM boot.'), { code: 'LUKS2_DISK_REQUIRED', status: 409 });
  }

  const effectiveKernel = kernelPath || host.guestImage?.kernelPath;
  const effectiveInitrd = initrdPath || host.guestImage?.initrdPath;
  if (!effectiveKernel || !fs.existsSync(effectiveKernel)) {
    throw Object.assign(
      new Error('Verified MicroVM guest kernel (vmlinuz) not found. Run "teharness microvm build-image" first.'),
      { code: 'MICROVM_IMAGE_MISSING', status: 503 }
    );
  }
  if (effectiveInitrd && !fs.existsSync(effectiveInitrd)) {
    throw Object.assign(
      new Error(`MicroVM guest initramfs not found: ${effectiveInitrd}`),
      { code: 'MICROVM_IMAGE_MISSING', status: 503 }
    );
  }

  const vmDir = workspaceMicroVmDir(stateDir, workspaceId);
  const unlockSock = unlockSocketPath || path.join(vmDir, 'unlock.sock');
  const portalSock = portalSocketPath || path.join(vmDir, 'portal.sock');

  // Strict zero-network (-nic none) + zero-snapshot (-monitor none -no-reboot) QEMU-KVM launch plan.
  // Channel 0 (unlock.sock) is one-shot LUKS2 unlock and immediately unlinked after UNLOCK_OK.
  // Channel 1 (portal.sock) is the strictly scoped /workspace JSON-RPC portal.
  const qemuArgs = host.binaries.qemu ? [
    '-machine', 'q35,accel=kvm',
    '-cpu', 'host',
    '-smp', String(Math.max(1, Number(vcpus) || 2)),
    '-m', `${Math.max(256, Number(memMiB) || 384)}M`,
    '-nodefaults',
    '-nographic',
    '-no-reboot',
    '-monitor', 'none',
    '-nic', 'none',
    '-serial', 'stdio',
    '-kernel', path.resolve(effectiveKernel),
    ...(effectiveInitrd ? ['-initrd', path.resolve(effectiveInitrd)] : []),
    '-append', 'console=ttyS0 panic=1 quiet tesi.mode=microvm-luks2 tesi.nosnap=1',
    ...(rootfsPath ? ['-drive', `file=${path.resolve(rootfsPath)},format=raw,readonly=on,if=virtio`] : []),
    '-drive', `file=${binding.diskPath},format=raw,if=virtio,cache=none`,
    '-device', 'virtio-rng-pci',
    '-device', 'virtio-serial-pci',
    '-chardev', `socket,id=unlock0,path=${unlockSock},server=on,wait=off`,
    '-device', 'virtserialport,chardev=unlock0,name=ai.toolsenabled.unlock.0',
    '-chardev', `socket,id=portal0,path=${portalSock},server=on,wait=off`,
    '-device', 'virtserialport,chardev=portal0,name=ai.toolsenabled.portal.0',
  ] : null;

  return {
    workspaceId,
    hypervisor: host.hypervisor,
    kvmAccelerated: true,
    diskPath: binding.diskPath,
    diskIsLuks2: true,
    kernelPath: path.resolve(effectiveKernel),
    initrdPath: effectiveInitrd ? path.resolve(effectiveInitrd) : null,
    unlockSocketPath: unlockSock,
    portalSocketPath: portalSock,
    plaintextVmMemDisabled: true,
    eastWestNetworkBlocked: true,
    confidentialRamSupported: host.confidentialRamSupported,
    qemuCommand: host.binaries.qemu,
    qemuArgs,
  };
}
