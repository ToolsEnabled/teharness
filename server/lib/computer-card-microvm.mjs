// Real KVM/QEMU MicroVM backend for TEHarness Computer Cards.
//
// Security & isolation model:
//   - Launches an ephemeral QEMU/KVM Linux MicroVM with a read-only SquashFS browser rootfs
//     (zero host /home, zero host credentials, zero host X11/D-Bus, zero host filesystem mounts).
//   - Card launch config (HTTPS URL, mode, geometry) is delivered via a private 0600 4 KiB
//     read-only virtio-blk image (never exposed in host argv or /proc/cmdline).
//   - Streams VNC/RFB strictly through a private 0600 Unix domain socket (<runtime>/<session>/rfb)
//     so computer-card-viewer.mjs (Web GUI, TUI, and Connect TUI HTTP RFB bridge) works identically
//     whether the card is MicroVM-backed or host-isolated.
//   - When mode="form", forwards guest CDP (9222) on host loopback and runs tui/computer/form-card.mjs
//     against it to expose the same bounded <runtime>/<session>/form.sock (password & submit hard-blocked).
//   - Fail-closed: never silently downgrades when workspace policy requests "microvm".
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { effectiveUserHomeDir, nonSeatXdgDir } from './state-migration.mjs';
function computerRuntimeDir(env = process.env) {
  const strict = env?.TEHARNESS_STRICT_RUNTIME_DIR === '1';
  if (process.platform === 'linux') {
    const xdg = env?.XDG_RUNTIME_DIR;
    if (strict) {
      if (!xdg) throw new Error('XDG_RUNTIME_DIR is required when TEHARNESS_STRICT_RUNTIME_DIR=1');
      return path.join(xdg, 'teharness-computer');
    }
    const base = (xdg && fs.existsSync(path.join(xdg, 'bus'))) ? xdg : `/run/user/${typeof process.getuid === 'function' ? process.getuid() : 0}`;
    return path.join(base, 'teharness-computer');
  }
  const suffix = typeof process.getuid === 'function' ? String(process.getuid()) : String(env?.USERNAME || env?.USER || 'user').replace(/[^A-Za-z0-9._-]/g, '_');
  const base = env?.XDG_RUNTIME_DIR || path.join(os.tmpdir(), `teharness-runtime-${suffix}`);
  return path.join(base, 'teharness-computer');
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '..', '..');
const FORM_CARD_SCRIPT = path.join(ROOT_DIR, 'tui', 'computer', 'form-card.mjs');
const SHA256_RE = /^[a-f0-9]{64}$/;
const SESSION_RE = /^[a-f0-9]{32}$/;

export const COMPUTER_CARD_ISOLATION_MODES = Object.freeze(['auto', 'microvm', 'host-isolated', 'off']);

export function normalizeComputerCardIsolation(value, fallback = 'auto') {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return COMPUTER_CARD_ISOLATION_MODES.includes(v) ? v : fallback;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function defaultImageDirs(stateDir = null, env = process.env) {
  const dirs = [];
  if (typeof env?.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR === 'string' && env.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR.trim()) {
    dirs.push(path.resolve(env.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR.trim()));
  }
  if (typeof env?.TEHARNESS_MICROVM_IMAGE_DIR === 'string' && env.TEHARNESS_MICROVM_IMAGE_DIR.trim()) {
    dirs.push(path.resolve(env.TEHARNESS_MICROVM_IMAGE_DIR.trim()));
  }
  if (typeof stateDir === 'string' && stateDir.trim()) {
    dirs.push(path.join(path.resolve(stateDir.trim()), 'microvm-images'));
  }
  if (typeof env?.TEHARNESS_STATE_DIR === 'string' && env.TEHARNESS_STATE_DIR.trim()) {
    dirs.push(path.join(path.resolve(env.TEHARNESS_STATE_DIR.trim()), 'microvm-images'));
  }
  const xdgState = nonSeatXdgDir(env?.XDG_STATE_HOME) || path.join(effectiveUserHomeDir(env), '.local', 'state');
  dirs.push(path.join(xdgState, 'teharness', 'microvm-images'));
  return [...new Set(dirs)];
}

function findExecutableOnPath(names, env = process.env) {
  const pathVal = String(env?.PATH || '');
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    if (path.isAbsolute(name)) {
      try { fs.accessSync(name, fs.constants.X_OK); return name; } catch {}
      continue;
    }
    for (const dir of dirs) {
      const cand = path.join(dir, name);
      try {
        fs.accessSync(cand, fs.constants.X_OK);
        if (fs.statSync(cand).isFile()) return cand;
      } catch {}
    }
  }
  return null;
}

export function resolveComputerMicroVmImage(stateDir = null, env = process.env, { verifyDigests = true } = {}) {
  const searched = defaultImageDirs(stateDir, env);
  let lastError = 'Computer Card MicroVM guest image has not been built yet.';
  for (const dir of searched) {
    const manifestPath = path.join(dir, 'computer-manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest?.kind !== 'computer-card-microvm') {
        lastError = `Invalid computer-manifest.json kind in ${dir}`;
        continue;
      }
      const vmlinuz = path.join(dir, String(manifest?.vmlinuz?.file || 'computer-vmlinuz'));
      const initramfs = path.join(dir, String(manifest?.initramfs?.file || 'initramfs-computer.cpio.gz'));
      const rootfs = path.join(dir, String(manifest?.rootfs?.file || 'computer-rootfs.sqsh'));
      if (!fs.existsSync(vmlinuz) || !fs.existsSync(initramfs) || !fs.existsSync(rootfs)) {
        lastError = `Incomplete Computer Card MicroVM image files in ${dir}`;
        continue;
      }
      if (verifyDigests) {
        const checks = [
          ['vmlinuz', vmlinuz, manifest?.vmlinuz?.sha256, manifest?.vmlinuz?.bytes],
          ['initramfs', initramfs, manifest?.initramfs?.sha256, manifest?.initramfs?.bytes],
          ['rootfs', rootfs, manifest?.rootfs?.sha256, manifest?.rootfs?.bytes],
        ];
        let bad = null;
        for (const [label, fp, wantSha, wantBytes] of checks) {
          if (!SHA256_RE.test(String(wantSha || ''))) { bad = `Missing sha256 for ${label}`; break; }
          const st = fs.statSync(fp);
          if (Number.isFinite(wantBytes) && st.size !== wantBytes) {
            bad = `Size mismatch for ${label} (${st.size} != ${wantBytes})`;
            break;
          }
          // Verify full hash for kernel & initramfs; verify rootfs hash too unless explicitly skipped
          if (sha256File(fp) !== wantSha) {
            bad = `SHA-256 mismatch for ${label}`;
            break;
          }
        }
        if (bad) { lastError = bad; continue; }
      }
      return {
        ready: true,
        dir,
        manifestPath,
        manifest,
        vmlinuz,
        initramfs,
        rootfs,
        error: null,
        searched,
      };
    } catch (err) {
      lastError = `Could not read ${manifestPath}: ${err?.message || err}`;
    }
  }
  return { ready: false, dir: null, manifestPath: null, manifest: null, vmlinuz: null, initramfs: null, rootfs: null, error: lastError, searched };
}

export function probeComputerMicroVmHost(env = process.env, stateDir = null, { verifyDigests = false } = {}) {
  const platform = process.platform;
  const arch = process.arch;
  const reasons = [];
  if (platform !== 'linux' || arch !== 'x64') {
    reasons.push(`KVM Computer Card MicroVMs require Linux x86_64 (this host is ${platform}/${arch}).`);
  }
  let kvmAvailable = false;
  if (platform === 'linux') {
    try {
      fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
      kvmAvailable = true;
    } catch {
      reasons.push('/dev/kvm is not readable/writable by this user.');
    }
  }
  const qemuBin = platform === 'linux'
    ? findExecutableOnPath([env?.TEHARNESS_QEMU_BIN, 'qemu-system-x86_64'].filter(Boolean), env)
    : null;
  if (platform === 'linux' && !qemuBin) {
    reasons.push('qemu-system-x86_64 is not installed on PATH.');
  }
  const image = platform === 'linux'
    ? resolveComputerMicroVmImage(stateDir, env, { verifyDigests })
    : { ready: false, dir: null, error: 'Non-Linux host' };
  if (platform === 'linux' && !image.ready) {
    reasons.push(image.error || 'Computer Card MicroVM guest image missing. Run: teharness microvm build-computer-image');
  }
  const ready = platform === 'linux' && arch === 'x64' && kvmAvailable && Boolean(qemuBin) && Boolean(image.ready);
  return {
    ready,
    platform,
    arch,
    kvmAvailable,
    qemuBin,
    imageReady: Boolean(image.ready),
    imageDir: image.dir,
    browser: image.manifest?.browser || null,
    vncServer: image.manifest?.vncServer || null,
    guestIsolation: image.manifest?.guestIsolation || null,
    reasons,
    buildHint: 'teharness microvm build-computer-image',
  };
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function writeConfigDisk(filePath, configObj) {
  const raw = Buffer.from(JSON.stringify(configObj) + '\n', 'utf8');
  if (raw.length > 4096) throw new Error('MicroVM computer card config exceeds 4096 bytes');
  const buf = Buffer.alloc(4096, 0);
  raw.copy(buf);
  fs.writeFileSync(filePath, buf, { mode: 0o600 });
}

function probeRfbBanner(socketPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const sock = net.createConnection(socketPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      if (buf.startsWith('RFB ')) finish(true);
      else if (buf.length >= 16) finish(false);
    });
    sock.on('error', () => finish(false));
    sock.on('close', () => finish(false));
  });
}

async function probeCdpReady(cdpPort, timeoutMs = 1200) {
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && typeof data.webSocketDebuggerUrl === 'string');
  } catch {
    return false;
  }
}

export async function runComputerCardMicroVmSession({
  sessionId,
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
  readyTimeoutMs = 45_000,
} = {}) {
  if (!SESSION_RE.test(String(sessionId || ''))) throw new Error('Invalid computer card session ID');
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const runtime = path.join(base, sessionId);
  const reqPath = path.join(runtime, 'request.json');
  const request = JSON.parse(fs.readFileSync(reqPath, 'utf8'));

  const image = resolveComputerMicroVmImage(stateDir || request.stateDir || null, env, { verifyDigests: true });
  if (!image.ready) {
    throw Object.assign(new Error(image.error || 'Computer Card MicroVM image not ready. Run: teharness microvm build-computer-image'), {
      code: 'computer_microvm_unavailable',
      status: 503,
    });
  }
  const hostProbe = probeComputerMicroVmHost(env, image.dir, { verifyDigests: false });
  if (!hostProbe.kvmAvailable || !hostProbe.qemuBin) {
    throw Object.assign(new Error(hostProbe.reasons.join(' ') || 'KVM/QEMU unavailable for Computer Card MicroVM.'), {
      code: 'computer_microvm_unavailable',
      status: 503,
    });
  }

  const rfbPort = await allocateLoopbackPort();
  const isForm = Boolean(request.form || request.assisted);
  const cdpPort = isForm ? await allocateLoopbackPort() : 0;
  const configDisk = path.join(runtime, 'card-config.bin');
  writeConfigDisk(configDisk, {
    url: String(request.url || 'about:blank'),
    mode: request.form ? 'form' : (request.assisted ? 'assisted' : 'browser'),
    geometry: '1440x900',
  });

  const rfbSocketPath = path.join(runtime, 'rfb');
  try { fs.unlinkSync(rfbSocketPath); } catch {}
  const rfbProxy = net.createServer((client) => {
    const upstream = net.createConnection({ host: '127.0.0.1', port: rfbPort });
    client.pipe(upstream);
    upstream.pipe(client);
    const tear = () => {
      try { client.destroy(); } catch {}
      try { upstream.destroy(); } catch {}
    };
    client.on('error', tear);
    upstream.on('error', tear);
    client.on('close', tear);
    upstream.on('close', tear);
  });
  await new Promise((resolve, reject) => {
    rfbProxy.once('error', reject);
    rfbProxy.listen(rfbSocketPath, () => {
      try { fs.chmodSync(rfbSocketPath, 0o600); } catch {}
      resolve();
    });
  });

  const hostFwds = [`hostfwd=tcp:127.0.0.1:${rfbPort}-:5900`];
  if (isForm && cdpPort > 0) hostFwds.push(`hostfwd=tcp:127.0.0.1:${cdpPort}-:9222`);

  const memMb = Math.max(768, Math.min(4096, Number(env.TEHARNESS_COMPUTER_MICROVM_MEM_MB) || 1536));
  const cpus = Math.max(1, Math.min(4, Number(env.TEHARNESS_COMPUTER_MICROVM_CPUS) || 2));
  const serialLogPath = path.join(runtime, 'microvm-serial.log');
  const serialFd = fs.openSync(serialLogPath, 'w', 0o600);

  const qemuArgs = [
    '-machine', 'q35,accel=kvm',
    '-cpu', 'host',
    '-m', String(memMb),
    '-smp', String(cpus),
    '-nographic',
    '-nodefaults',
    '-display', 'none',
    '-no-reboot',
    '-kernel', image.vmlinuz,
    '-initrd', image.initramfs,
    '-append', 'console=ttyS0 quiet panic=1',
    '-serial', `file:${serialLogPath}`,
    '-drive', `file=${image.rootfs},format=raw,if=virtio,readonly=on`,
    '-drive', `file=${configDisk},format=raw,if=virtio,readonly=on`,
    '-netdev', `user,id=net0,${hostFwds.join(',')}`,
    '-device', 'virtio-net-pci,netdev=net0',
  ];

  const qemu = spawn(hostProbe.qemuBin, qemuArgs, {
    stdio: ['ignore', 'ignore', serialFd],
    detached: false,
  });
  try { fs.closeSync(serialFd); } catch {}

  let formDriver = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.writeFileSync(path.join(runtime, 'browser-exited'), '', { mode: 0o600 }); } catch {}
    try { formDriver?.kill('SIGTERM'); } catch {}
    try { qemu.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { if (qemu.exitCode === null) qemu.kill('SIGKILL'); } catch {}
    }, 2000).unref?.();
    try { rfbProxy.close(); } catch {}
    try { fs.unlinkSync(rfbSocketPath); } catch {}
    try { fs.unlinkSync(configDisk); } catch {}
  };

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => {
      cleanup();
      process.exit(0);
    });
  }

  qemu.once('exit', () => {
    cleanup();
    process.exit(0);
  });

  // Wait for real RFB banner inside the MicroVM (and CDP if form mode)
  const deadline = Date.now() + readyTimeoutMs;
  let rfbOk = false;
  let cdpOk = !isForm;
  while (Date.now() < deadline) {
    if (qemu.exitCode !== null) {
      cleanup();
      throw new Error('Computer Card MicroVM exited before VNC became ready.');
    }
    if (!rfbOk) rfbOk = await probeRfbBanner(rfbSocketPath, 1000);
    if (rfbOk && !cdpOk) cdpOk = await probeCdpReady(cdpPort, 1000);
    if (rfbOk && cdpOk) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!rfbOk || !cdpOk) {
    cleanup();
    throw new Error(`Computer Card MicroVM timed out waiting for ${!rfbOk ? 'RFB/VNC' : 'CDP form bridge'}.`);
  }

  if (isForm && fs.existsSync(FORM_CARD_SCRIPT)) {
    const profileStub = path.join(runtime, 'microvm-form-stub');
    fs.mkdirSync(profileStub, { recursive: true, mode: 0o700 });
    formDriver = spawn(process.execPath, [FORM_CARD_SCRIPT, runtime, profileStub, '--cdp-url', `http://127.0.0.1:${cdpPort}`], {
      stdio: 'ignore',
      env,
    });
    const formDeadline = Date.now() + 15_000;
    const formSock = path.join(runtime, 'form.sock');
    while (Date.now() < formDeadline) {
      if (fs.existsSync(formSock)) break;
      if (formDriver.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // Record truthful MicroVM metadata & mark ready
  try {
    const updated = {
      ...request,
      backend: 'microvm',
      microvm: {
        qemuPid: qemu.pid,
        rfbPort,
        cdpPort: isForm ? cdpPort : null,
        imageDir: image.dir,
        browser: image.manifest?.browser?.binary || 'chrome',
        vncServer: image.manifest?.vncServer || 'xtigervnc',
        guestIsolation: image.manifest?.guestIsolation || { kvm: true, readOnlyRootfs: true },
      },
    };
    const tmp = reqPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(updated), { mode: 0o600 });
    fs.renameSync(tmp, reqPath);
  } catch {}
  fs.writeFileSync(path.join(runtime, 'ready'), '', { mode: 0o600 });

  await new Promise((resolve) => qemu.once('exit', resolve));
}

export async function ensureOpenMicroVmCard({
  sessionId,
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
  timeoutMs = 50_000,
} = {}) {
  if (!SESSION_RE.test(String(sessionId || ''))) throw new Error('Invalid computer card session ID');
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const runtime = path.join(base, sessionId);
  if (fs.existsSync(path.join(runtime, 'ready')) && fs.existsSync(path.join(runtime, 'rfb'))) {
    return { ok: true, alreadyOpen: true, backend: 'microvm' };
  }
  if (fs.existsSync(path.join(runtime, 'closed'))) {
    throw Object.assign(new Error('This computer has closed'), { code: 'card_closed', status: 410 });
  }
  const scriptPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [scriptPath, 'run', sessionId, base, stateDir || ''], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, ...(stateDir ? { TEHARNESS_STATE_DIR: stateDir } : {}) },
  });
  fs.writeFileSync(path.join(runtime, 'pid'), String(child.pid), { mode: 0o600 });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(runtime, 'ready')) && fs.existsSync(path.join(runtime, 'rfb'))) {
      return { ok: true, pid: child.pid, backend: 'microvm' };
    }
    try {
      process.kill(child.pid, 0);
    } catch {
      const logTail = (() => {
        try { return fs.readFileSync(path.join(runtime, 'microvm-serial.log'), 'utf8').slice(-400); } catch { return ''; }
      })();
      throw Object.assign(new Error(`Computer Card MicroVM exited before ready.${logTail ? ' ' + logTail.trim() : ''}`), {
        code: 'computer_microvm_boot_failed',
        status: 500,
      });
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  throw Object.assign(new Error('Computer Card MicroVM timed out waiting to start.'), {
    code: 'computer_microvm_timeout',
    status: 504,
  });
}

// CLI entrypoint when spawned detached by host.py or ensureOpenMicroVmCard
const isDirectMicroVmEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isDirectMicroVmEntry) {
  const [cmd, sessionId, runtimeRoot, stateDir] = process.argv.slice(2);
  if (cmd === 'run') {
    runComputerCardMicroVmSession({
      sessionId,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).catch((err) => {
      process.stderr.write(`computer-card-microvm error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'ensure-open') {
    ensureOpenMicroVmCard({
      sessionId,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).then(() => process.exit(0)).catch((err) => {
      process.stderr.write(`${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'probe') {
    console.log(JSON.stringify(probeComputerMicroVmHost(process.env, sessionId || null, { verifyDigests: true }), null, 2));
  } else {
    process.stderr.write('Usage: computer-card-microvm.mjs <run|ensure-open|probe> ...\n');
    process.exit(2);
  }
}
