// Live KVM + Guest-Side LUKS2 MicroVM Runtime Lifecycle Manager.
// Boots isolated QEMU-KVM MicroVMs per workspace, delivers the 32-byte LUKS2 unlock key
// once over a private 0600 virtio-serial UNIX socket, immediately zeroizes the key and unlinks
// the unlock socket, serves serialized JSON-RPC portal operations strictly inside guest /workspace,
// and performs clean sync -> umount -> cryptsetup close -> poweroff on stop/shutdown.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  assertWorkspaceIsolationMode,
  buildMicroVmLaunchPlan,
  createLuks2WorkspaceDisk,
  hasLuks2Header,
  probeMicroVmHost,
  registerEncryptedWorkspace,
  workspaceMicroVmDir,
} from './workspace-microvm.mjs';

const ENVELOPE_ALGO = 'aes-256-gcm';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writePrivateFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, mode); } catch { /* best-effort */ }
  }
}

export function ensureHostWrapKey(stateDir) {
  const base = path.join(path.resolve(stateDir), 'microvms');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const keyFile = path.join(base, '.host-wrap.key');
  if (fs.existsSync(keyFile)) {
    const raw = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
    if (raw.length === 32) return raw;
    throw Object.assign(new Error('Corrupt MicroVM host wrapping key.'), { code: 'HOST_WRAP_KEY_CORRUPT', status: 500 });
  }
  const key = crypto.randomBytes(32);
  try {
    const fd = fs.openSync(keyFile, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, key.toString('hex') + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return key;
  } catch (err) {
    key.fill(0);
    if (err.code === 'EEXIST') {
      const existing = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
      if (existing.length === 32) return existing;
    }
    throw err;
  }
}

function loadOrCreateWorkspaceLuksKey(stateDir, workspaceId, providedKey = null) {
  const vmDir = workspaceMicroVmDir(stateDir, workspaceId);
  fs.mkdirSync(vmDir, { recursive: true, mode: 0o700 });
  const envFile = path.join(vmDir, 'key-envelope.json');
  const aad = Buffer.from(`teharness:microvm-luks-key:v1:${workspaceId}`, 'utf8');

  if (Buffer.isBuffer(providedKey)) {
    if (providedKey.length < 32) {
      throw Object.assign(new Error('Provided LUKS2 key must be at least 32 bytes.'), { code: 'INVALID_KEY_MATERIAL', status: 400 });
    }
    return Buffer.from(providedKey.subarray(0, 32));
  }

  const wrapKey = ensureHostWrapKey(stateDir);
  try {
    if (fs.existsSync(envFile)) {
      const envObj = JSON.parse(fs.readFileSync(envFile, 'utf8'));
      const iv = Buffer.from(envObj.iv, 'base64');
      const tag = Buffer.from(envObj.tag, 'base64');
      const ct = Buffer.from(envObj.ciphertext, 'base64');
      const decipher = crypto.createDecipheriv(ENVELOPE_ALGO, wrapKey, iv, { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      if (plain.length !== 32) {
        plain.fill(0);
        throw Object.assign(new Error('Unwrapped LUKS2 key length mismatch.'), { code: 'KEY_ENVELOPE_CORRUPT', status: 500 });
      }
      return plain;
    }

    const freshKey = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ENVELOPE_ALGO, wrapKey, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(freshKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    const record = {
      version: 1,
      workspaceId,
      algorithm: ENVELOPE_ALGO,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ct.toString('base64'),
      createdAt: new Date().toISOString(),
    };
    writePrivateFile(envFile, JSON.stringify(record, null, 2) + '\n', 0o600);
    return freshKey;
  } finally {
    wrapKey.fill(0);
  }
}

export async function waitForSocketFile(sockPath, timeoutMs = 10000, getLogs = () => '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sockPath)) {
      try { fs.chmodSync(sockPath, 0o600); } catch { /* best-effort */ }
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw Object.assign(
    new Error(`MicroVM socket did not appear within ${timeoutMs}ms: ${sockPath}. ${getLogs()}`),
    { code: 'MICROVM_SOCKET_TIMEOUT', status: 504 }
  );
}

export async function performOneShotGuestUnlock(unlockSocketPath, keyBuf, timeoutMs = 20000, getLogs = () => '') {
  const hexKey = keyBuf.toString('hex');
  try {
    return await new Promise((resolve, reject) => {
      const sock = net.createConnection(unlockSocketPath);
      let buf = '';
      let sent = false;
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => {
        done(Object.assign(
          new Error(`Guest LUKS2 unlock timed out after ${timeoutMs}ms. ${getLogs()}`),
          { code: 'MICROVM_UNLOCK_TIMEOUT', status: 504 }
        ));
      }, timeoutMs);
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line === 'READY_FOR_UNLOCK' && !sent) {
            sent = true;
            sock.write(`UNLOCK ${hexKey}\n`);
          } else if (line === 'UNLOCK_OK') {
            done(null, { ok: true });
            return;
          } else if (line.startsWith('UNLOCK_ERR')) {
            done(Object.assign(
              new Error(`Guest LUKS2 unlock refused (${line}).`),
              { code: 'MICROVM_UNLOCK_REFUSED', status: 403 }
            ));
            return;
          }
        }
      });
      sock.on('error', (err) => done(err));
      sock.on('close', () => {
        if (!settled) {
          done(Object.assign(new Error(`Guest unlock channel closed prematurely. ${getLogs()}`), { code: 'MICROVM_UNLOCK_CLOSED', status: 500 }));
        }
      });
    });
  } finally {
    try { fs.rmSync(unlockSocketPath, { force: true }); } catch {}
  }
}

export function callPortalSocket(portalSocketPath, payload, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!portalSocketPath || !fs.existsSync(portalSocketPath)) {
      return reject(Object.assign(new Error('MicroVM portal socket is not available.'), { code: 'MICROVM_NOT_RUNNING', status: 503 }));
    }
    const sock = net.createConnection(portalSocketPath);
    let buf = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      finish(Object.assign(new Error(`MicroVM portal RPC "${payload?.op || 'unknown'}" timed out after ${timeoutMs}ms.`), { code: 'MICROVM_PORTAL_TIMEOUT', status: 504 }));
    }, timeoutMs);
    sock.on('connect', () => {
      sock.write(JSON.stringify(payload) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(Object.assign(new Error(`Invalid JSON from MicroVM portal: ${err.message}`), { code: 'MICROVM_PORTAL_BAD_JSON', status: 502 }));
        }
      }
    });
    sock.on('error', (err) => finish(Object.assign(new Error(`MicroVM portal socket error: ${err.message}`), { code: 'MICROVM_PORTAL_ERROR', status: 503 })));
    sock.on('close', () => {
      if (!settled) finish(Object.assign(new Error('MicroVM portal closed before replying.'), { code: 'MICROVM_PORTAL_CLOSED', status: 502 }));
    });
  });
}

export function createWorkspaceMicroVmRuntime({ stateDir, env = process.env, onEvent = null } = {}) {
  const vms = new Map(); // workspaceId -> { workspaceId, pid, proc, portalSocketPath, diskPath, startedAt, status, rpcQueue, startPromise }
  let rpcCounter = 0;

  function runtimeFilePath(workspaceId) {
    return path.join(workspaceMicroVmDir(stateDir, workspaceId), 'runtime.json');
  }

  function writeRuntimeMeta(entry) {
    try {
      writePrivateFile(runtimeFilePath(entry.workspaceId), JSON.stringify({
        workspaceId: entry.workspaceId,
        pid: entry.pid,
        diskPath: entry.diskPath,
        portalSocketPath: entry.portalSocketPath,
        kernel: entry.status?.kernel || null,
        mount: entry.status?.mount || '/workspace',
        luksUnlocked: Boolean(entry.status?.luksUnlocked),
        memMiB: entry.memMiB,
        vcpus: entry.vcpus,
        startedAt: entry.startedAt,
      }, null, 2) + '\n', 0o600);
    } catch { /* best-effort */ }
  }

  function clearRuntimeMeta(workspaceId) {
    try { fs.rmSync(runtimeFilePath(workspaceId), { force: true }); } catch {}
  }

  function enqueueRpc(entry, payload, timeoutMs = 30000) {
    const run = async () => callPortalSocket(entry.portalSocketPath, payload, { timeoutMs });
    const next = (entry.rpcQueue || Promise.resolve()).catch(() => {}).then(run);
    entry.rpcQueue = next;
    return next;
  }

  async function probeExistingDiskRuntime(workspaceId) {
    const metaFile = runtimeFilePath(workspaceId);
    if (!fs.existsSync(metaFile)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (isPidAlive(meta.pid) && meta.portalSocketPath && fs.existsSync(meta.portalSocketPath)) {
        const st = await callPortalSocket(meta.portalSocketPath, { id: `probe-${++rpcCounter}`, op: 'status' }, { timeoutMs: 2500 });
        if (st?.ok && st.luksUnlocked) {
          const entry = {
            workspaceId,
            pid: meta.pid,
            proc: null,
            diskPath: meta.diskPath,
            portalSocketPath: meta.portalSocketPath,
            startedAt: meta.startedAt || new Date().toISOString(),
            memMiB: meta.memMiB || 384,
            vcpus: meta.vcpus || 2,
            status: st,
            rpcQueue: Promise.resolve(),
          };
          vms.set(workspaceId, entry);
          return entry;
        }
      }
    } catch { /* stale metadata */ }
    clearRuntimeMeta(workspaceId);
    return null;
  }

  async function startWorkspaceVm(workspaceId, {
    keyMaterial = null,
    diskSizeMiB = null,
    memMiB = 384,
    vcpus = 2,
    label = '',
    pbkdfMemoryKiB = 32768,
    deferRegistry = false,
  } = {}) {
    const existing = vms.get(workspaceId);
    if (existing?.startPromise) return existing.startPromise;
    if (existing && isPidAlive(existing.pid)) {
      try {
        const st = await enqueueRpc(existing, { id: `st-${++rpcCounter}`, op: 'status' }, 3000);
        if (st?.ok && st.luksUnlocked) {
          existing.status = st;
          return formatPublicVmState(existing);
        }
      } catch {
        // Dead or unresponsive — fall through to clean restart
        await stopWorkspaceVm(workspaceId).catch(() => {});
      }
    }

    const adopted = await probeExistingDiskRuntime(workspaceId);
    if (adopted) return formatPublicVmState(adopted);

    const startPromise = (async () => {
      const host = probeMicroVmHost(env, stateDir);
      if (!host.readyForMicroVmLuks2) {
        const missing = !host.kvmAccessible
          ? '/dev/kvm is unavailable'
          : (!host.binaries.qemu ? 'qemu-system-x86_64 not installed' : (!host.binaries.cryptsetup ? 'cryptsetup not installed' : 'MicroVM guest image (vmlinuz + initramfs) not built'));
        throw Object.assign(new Error(`Host is not ready for MicroVM LUKS2: ${missing}.`), { code: 'MICROVM_HOST_NOT_READY', status: 503 });
      }

      // With deferRegistry, the HTTP caller registers only after its
      // committed audit is durable; never write the registry here.
      if (!deferRegistry) registerEncryptedWorkspace(stateDir, workspaceId, { diskSizeMiB, hypervisor: 'qemu-kvm', label });
      const vmDir = workspaceMicroVmDir(stateDir, workspaceId);
      const diskPath = path.join(vmDir, 'overlay.luks.img');

      const keyBuf = loadOrCreateWorkspaceLuksKey(stateDir, workspaceId, keyMaterial);
      let proc = null;
      let unlockSock = null;
      let portalSock = null;
      try {
        if (!hasLuks2Header(diskPath)) {
          createLuks2WorkspaceDisk({
            stateDir,
            workspaceId,
            keyMaterial: keyBuf,
            sizeMiB: Number(diskSizeMiB) || 512,
            pbkdfMemoryKiB,
            deferRegistry,
          });
        }

        const plan = buildMicroVmLaunchPlan({
          stateDir,
          workspaceId,
          memMiB,
          vcpus,
          env,
        });
        unlockSock = plan.unlockSocketPath;
        portalSock = plan.portalSocketPath;
        try { fs.rmSync(unlockSock, { force: true }); } catch {}
        try { fs.rmSync(portalSock, { force: true }); } catch {}

        let consoleTail = '';
        proc = spawn(plan.qemuCommand, plan.qemuArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const appendLog = (chunk) => {
          consoleTail = (consoleTail + chunk.toString('utf8')).slice(-2500);
        };
        proc.stdout?.on('data', appendLog);
        proc.stderr?.on('data', appendLog);

        let exitedEarly = null;
        proc.once('exit', (code, sig) => {
          exitedEarly = { code, sig };
          const cur = vms.get(workspaceId);
          if (cur && cur.proc === proc) {
            vms.delete(workspaceId);
            clearRuntimeMeta(workspaceId);
            try { fs.rmSync(portalSock, { force: true }); } catch {}
            onEvent?.({ type: 'microvm_stopped', workspaceId, pid: proc.pid, code, sig });
          }
        });

        await waitForSocketFile(unlockSock, 25000, () => consoleTail);
        await waitForSocketFile(portalSock, 25000, () => consoleTail);
        if (exitedEarly) {
          throw Object.assign(new Error(`QEMU exited early (${exitedEarly.code}/${exitedEarly.sig}): ${consoleTail}`), { code: 'MICROVM_BOOT_FAILED', status: 500 });
        }

        await performOneShotGuestUnlock(unlockSock, keyBuf, 40000, () => consoleTail);
        const guestStatus = await callPortalSocket(portalSock, { id: `init-${++rpcCounter}`, op: 'status' }, { timeoutMs: 8000 });
        if (!guestStatus?.ok || !guestStatus.luksUnlocked) {
          throw Object.assign(new Error('Guest portal status did not confirm LUKS2 unlock.'), { code: 'MICROVM_VERIFY_FAILED', status: 500 });
        }

        const entry = {
          workspaceId,
          pid: proc.pid,
          proc,
          diskPath: plan.diskPath,
          portalSocketPath: portalSock,
          kernelPath: plan.kernelPath,
          initrdPath: plan.initrdPath,
          startedAt: new Date().toISOString(),
          memMiB,
          vcpus,
          status: guestStatus,
          rpcQueue: Promise.resolve(),
        };
        vms.set(workspaceId, entry);
        writeRuntimeMeta(entry);
        onEvent?.({ type: 'microvm_started', workspaceId, pid: proc.pid, kernel: guestStatus.kernel });
        return formatPublicVmState(entry);
      } catch (err) {
        if (proc && isPidAlive(proc.pid)) {
          try { proc.kill('SIGKILL'); } catch {}
        }
        if (unlockSock) try { fs.rmSync(unlockSock, { force: true }); } catch {}
        if (portalSock) try { fs.rmSync(portalSock, { force: true }); } catch {}
        vms.delete(workspaceId);
        clearRuntimeMeta(workspaceId);
        throw err;
      } finally {
        keyBuf.fill(0);
      }
    })();

    vms.set(workspaceId, { workspaceId, startPromise });
    try {
      return await startPromise;
    } catch (err) {
      if (vms.get(workspaceId)?.startPromise === startPromise) vms.delete(workspaceId);
      throw err;
    }
  }

  async function stopWorkspaceVm(workspaceId, { timeoutMs = 5000 } = {}) {
    let entry = vms.get(workspaceId);
    if (!entry || entry.startPromise) {
      entry = await probeExistingDiskRuntime(workspaceId);
    }
    if (!entry) {
      clearRuntimeMeta(workspaceId);
      return { workspaceId, running: false, stopped: true };
    }
    const { pid, proc, portalSocketPath } = entry;
    try {
      if (portalSocketPath && fs.existsSync(portalSocketPath)) {
        await enqueueRpc(entry, { id: `shut-${++rpcCounter}`, op: 'shutdown' }, Math.min(timeoutMs, 4000));
      }
    } catch { /* fallback to signal */ }

    const deadline = Date.now() + timeoutMs;
    while (isPidAlive(pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 60));
    }
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      const sigDeadline = Date.now() + 1500;
      while (isPidAlive(pid) && Date.now() < sigDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    if (proc && proc.exitCode === null) {
      try { proc.kill('SIGKILL'); } catch {}
    }
    vms.delete(workspaceId);
    clearRuntimeMeta(workspaceId);
    if (portalSocketPath) try { fs.rmSync(portalSocketPath, { force: true }); } catch {}
    try { fs.rmSync(path.join(workspaceMicroVmDir(stateDir, workspaceId), 'unlock.sock'), { force: true }); } catch {}
    onEvent?.({ type: 'microvm_stopped', workspaceId, pid, clean: true });
    return { workspaceId, running: false, stopped: true, previousPid: pid };
  }

  async function stopAllWorkspaceVms() {
    const ids = new Set([...vms.keys()]);
    const microvmBase = path.join(path.resolve(stateDir), 'microvms');
    try {
      for (const ent of fs.readdirSync(microvmBase, { withFileTypes: true })) {
        if (ent.isDirectory() && fs.existsSync(path.join(microvmBase, ent.name, 'runtime.json'))) {
          ids.add(ent.name);
        }
      }
    } catch { /* directory may not exist */ }
    await Promise.allSettled([...ids].map((id) => stopWorkspaceVm(id)));
  }

  async function callWorkspaceVmPortal(workspaceId, op, params = {}, { timeoutMs = 30000 } = {}) {
    let entry = vms.get(workspaceId);
    if (!entry || entry.startPromise || !isPidAlive(entry.pid)) {
      entry = await probeExistingDiskRuntime(workspaceId);
    }
    if (!entry) {
      throw Object.assign(new Error(`MicroVM for workspace "${workspaceId}" is not running.`), { code: 'MICROVM_NOT_RUNNING', status: 503 });
    }
    const id = `rpc-${++rpcCounter}`;
    const payload = { id, op };
    if (op === 'list' || op === 'read' || op === 'delete') {
      payload.path_b64 = Buffer.from(String(params.path ?? '.'), 'utf8').toString('base64');
    } else if (op === 'write') {
      payload.path_b64 = Buffer.from(String(params.path || ''), 'utf8').toString('base64');
      const raw = Buffer.isBuffer(params.data) ? params.data : Buffer.from(String(params.data ?? ''), 'utf8');
      payload.data_b64 = raw.toString('base64');
    } else if (op === 'exec') {
      payload.cmd_b64 = Buffer.from(String(params.command || ''), 'utf8').toString('base64');
      if (params.cwd) payload.cwd_b64 = Buffer.from(String(params.cwd), 'utf8').toString('base64');
      payload.timeout_ms = Math.max(500, Math.min(300000, Number(params.timeoutMs) || timeoutMs));
    }
    const rawResp = await enqueueRpc(entry, payload, timeoutMs + 5000);
    if (!rawResp?.ok) {
      throw Object.assign(new Error(rawResp?.error || `MicroVM portal ${op} failed`), { code: rawResp?.code || 'MICROVM_PORTAL_FAILED', status: 400 });
    }
    if (op === 'status') {
      entry.status = rawResp;
      return rawResp;
    }
    if (op === 'list') {
      return {
        ok: true,
        entries: (rawResp.entries || []).map((e) => ({
          name: Buffer.from(e.name_b64 || '', 'base64').toString('utf8'),
          type: e.type,
          size: e.size,
        })),
      };
    }
    if (op === 'read') {
      const buf = Buffer.from(rawResp.data_b64 || '', 'base64');
      return { ok: true, size: rawResp.size, data: buf.toString('utf8'), bytesBase64: rawResp.data_b64 };
    }
    if (op === 'exec') {
      return {
        ok: true,
        exitCode: rawResp.exitCode,
        timedOut: Boolean(rawResp.timedOut),
        stdout: Buffer.from(rawResp.stdout_b64 || '', 'base64').toString('utf8'),
        stderr: Buffer.from(rawResp.stderr_b64 || '', 'base64').toString('utf8'),
      };
    }
    return rawResp;
  }

  function formatPublicVmState(entry) {
    const alive = Boolean(entry && !entry.startPromise && isPidAlive(entry.pid));
    return {
      workspaceId: entry.workspaceId,
      running: alive,
      pid: alive ? entry.pid : null,
      diskPath: entry.diskPath || null,
      portalSocketPath: alive ? entry.portalSocketPath : null,
      startedAt: entry.startedAt || null,
      memMiB: entry.memMiB || 384,
      vcpus: entry.vcpus || 2,
      luksUnlocked: alive && Boolean(entry.status?.luksUnlocked),
      kernel: entry.status?.kernel || null,
      mount: entry.status?.mount || '/workspace',
      fsTotalBytes: entry.status?.fsTotalBytes ?? null,
      fsFreeBytes: entry.status?.fsFreeBytes ?? null,
      uptimeSec: entry.status?.uptimeSec ?? null,
      plaintextVmMemDisabled: true,
      eastWestNetworkBlocked: true,
    };
  }

  function getWorkspaceVmStatus(workspaceId) {
    const entry = vms.get(workspaceId);
    if (entry && !entry.startPromise && isPidAlive(entry.pid)) {
      return formatPublicVmState(entry);
    }
    let binding = null;
    try { binding = assertWorkspaceIsolationMode(stateDir, workspaceId); } catch {}
    return {
      workspaceId,
      running: false,
      pid: null,
      diskPath: binding?.diskPath || null,
      diskIsLuks2: Boolean(binding?.diskIsLuks2),
      portalSocketPath: null,
      startedAt: null,
      luksUnlocked: false,
      kernel: null,
      mount: '/workspace',
      plaintextVmMemDisabled: binding?.mode === 'microvm-luks2',
      eastWestNetworkBlocked: binding?.mode === 'microvm-luks2',
    };
  }

  function listRunningWorkspaceVms() {
    const out = [];
    for (const entry of vms.values()) {
      if (!entry.startPromise && isPidAlive(entry.pid)) {
        out.push(formatPublicVmState(entry));
      }
    }
    return out;
  }

  return {
    startWorkspaceVm,
    stopWorkspaceVm,
    stopAllWorkspaceVms,
    callWorkspaceVmPortal,
    getWorkspaceVmStatus,
    listRunningWorkspaceVms,
    probeExistingDiskRuntime,
  };
}
