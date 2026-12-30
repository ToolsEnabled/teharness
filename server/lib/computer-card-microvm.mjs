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
//
// Reliability & fast-startup optimizations:
//   - Verified image digest stat-cache avoids re-reading 370+ MB SquashFS on every card launch
//     (<1 ms stat check; full SHA-256 verified on build/first boot and whenever inode/size/mtime changes).
//   - Direct-kernel KVM fast-boot flags (virtio-net romfile="" skips iPXE option ROM delay,
//     virtio-rng-pci prevents guest entropy stalls, -no-hpet, -boot strict=on).
//   - User systemd unit cgroup isolation (`teharness-computer-<session>`) so live MicroVM cards
//     and warm standby VMs survive hub hot-swaps and worker cgroup exits without disconnecting.
//   - Active PID + RFB Unix socket liveness probing with transparent stale-socket self-healing.
//   - Pre-warmed 1-VM standby pool (`<base>/.warm-pool/`) for sub-200 ms instant card startup,
//     with automatic background replenishment and bounded idle TTL.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { effectiveUserHomeDir, nonSeatXdgDir } from './state-migration.mjs';
import { ensureHostWrapKey, performOneShotGuestUnlock, waitForSocketFile } from './workspace-microvm-runtime.mjs';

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
const SIGN_IN_CARD_SCRIPT = path.join(ROOT_DIR, 'tui', 'computer', 'sign-in-card.mjs');
const SHA256_RE = /^[a-f0-9]{64}$/;
const SESSION_RE = /^[a-f0-9]{32}$/;
const WARM_ID_RE = /^[a-f0-9]{16,32}$/;
const DIGEST_CACHE_FILE = '.computer-digest-cache.json';
const DEFAULT_WARM_IDLE_TTL_MS = 20 * 60_000;
const VERIFIED_DIGEST_MEM = new Map();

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

function statStamp(st) {
  return `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}`;
}

function readDiskDigestCache(imageDir) {
  const cachePath = path.join(imageDir, DIGEST_CACHE_FILE);
  try {
    const st = fs.lstatSync(cachePath);
    if (!st.isFile() || st.isSymbolicLink()) return {};
    if (process.platform !== 'win32') {
      const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (myUid !== null && st.uid !== myUid) return {};
      if ((st.mode & 0o077) !== 0) return {};
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object'
      ? parsed.entries
      : {};
  } catch {
    return {};
  }
}

function writeDiskDigestCache(imageDir, entries) {
  const cachePath = path.join(imageDir, DIGEST_CACHE_FILE);
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, entries }, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmpPath, 0o600); } catch {}
    }
    fs.renameSync(tmpPath, cachePath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

function verifyFileShaCached(filePath, wantSha, imageDir, diskEntries, dirtyFlag) {
  let realFp = filePath;
  try { realFp = fs.realpathSync(filePath); } catch {}
  const st = fs.statSync(realFp);
  if (process.platform !== 'win32') {
    const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (myUid !== null && st.uid !== myUid && st.uid !== 0) {
      return sha256File(realFp) === wantSha;
    }
  }
  const stamp = statStamp(st);
  const memHit = VERIFIED_DIGEST_MEM.get(realFp);
  if (memHit && memHit.stamp === stamp && memHit.sha256 === wantSha) {
    return true;
  }
  const baseKey = path.basename(filePath);
  const diskHit = diskEntries[baseKey];
  if (diskHit && diskHit.stamp === stamp && diskHit.sha256 === wantSha) {
    VERIFIED_DIGEST_MEM.set(realFp, { stamp, sha256: wantSha });
    return true;
  }
  const actual = sha256File(realFp);
  if (actual !== wantSha) return false;
  VERIFIED_DIGEST_MEM.set(realFp, { stamp, sha256: actual });
  diskEntries[baseKey] = { stamp, sha256: actual };
  dirtyFlag.changed = true;
  return true;
}

function defaultImageDirs(stateDir = null, env = process.env) {
  if (typeof env?.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR === 'string' && env.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR.trim()) {
    return [path.resolve(env.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR.trim())];
  }
  const dirs = [];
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
  const realHome = effectiveUserHomeDir(env);
  const fallbackDirs = process.platform === 'win32'
    ? []
    : [path.join(realHome, '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin'];
  const dirs = [...new Set([...pathVal.split(path.delimiter).filter(Boolean), ...fallbackDirs])];
  for (const name of names) {
    if (!name) continue;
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
        const diskEntries = readDiskDigestCache(dir);
        const dirtyFlag = { changed: false };
        let bad = null;
        for (const [label, fp, wantSha, wantBytes] of checks) {
          if (!SHA256_RE.test(String(wantSha || ''))) { bad = `Missing sha256 for ${label}`; break; }
          const st = fs.statSync(fp);
          if (Number.isFinite(wantBytes) && st.size !== wantBytes) {
            bad = `Size mismatch for ${label} (${st.size} != ${wantBytes})`;
            break;
          }
          if (!verifyFileShaCached(fp, wantSha, dir, diskEntries, dirtyFlag)) {
            bad = `SHA-256 mismatch for ${label}`;
            break;
          }
        }
        if (bad) { lastError = bad; continue; }
        if (dirtyFlag.changed) {
          writeDiskDigestCache(dir, diskEntries);
        }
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

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readPidFile(filePath) {
  try {
    const n = Number(fs.readFileSync(filePath, 'utf8').trim());
    return Number.isInteger(n) && n > 1 ? n : 0;
  } catch {
    return 0;
  }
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

function probeRfbBanner(connectTarget, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const sock = typeof connectTarget === 'number'
      ? net.createConnection({ host: '127.0.0.1', port: connectTarget })
      : net.createConnection(connectTarget);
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

async function probeCdpReady(cdpPort, timeoutMs = 1000) {
  if (!cdpPort || cdpPort <= 0) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && typeof data.webSocketDebuggerUrl === 'string');
  } catch {
    return false;
  }
}

async function navigateWarmChromeBrowser(cdpPort, targetUrl, timeoutMs = 3000) {
  if (!cdpPort || !targetUrl || targetUrl === 'about:blank') return false;
  try {
    const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!listRes.ok) return false;
    const targets = await listRes.json();
    const page = Array.isArray(targets)
      ? (targets.find((t) => t?.type === 'page' && t.url === 'about:blank') || targets.find((t) => t?.type === 'page'))
      : null;
    const wsUrl = String(page?.webSocketDebuggerUrl || '');
    if (!wsUrl.startsWith('ws://')) return false;
    const parsedWs = new URL(wsUrl);
    parsedWs.hostname = '127.0.0.1';
    parsedWs.port = String(cdpPort);
    const ws = new WebSocket(parsedWs.href);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('cdp_ws_timeout')); }, timeoutMs);
      timer.unref?.();
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
          id: 1,
          method: 'Page.navigate',
          params: { url: targetUrl },
        }));
      }, { once: true });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ''));
          if (msg?.id === 1) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve();
          }
        } catch {}
      });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('cdp_ws_error')); }, { once: true });
    });
    return true;
  } catch {
    return false;
  }
}

export function buildComputerMicroVmQemuArgs({
  image,
  configDisk,
  rfbPort,
  cdpPort = 0,
  serialLogPath,
  memMb = 1536,
  cpus = 2,
} = {}) {
  const hostFwds = [`hostfwd=tcp:127.0.0.1:${rfbPort}-:5900`];
  if (cdpPort > 0) hostFwds.push(`hostfwd=tcp:127.0.0.1:${cdpPort}-:9222`);
  return [
    '-machine', 'q35,accel=kvm,hpet=off',
    '-cpu', 'host',
    '-m', String(memMb),
    '-smp', String(cpus),
    '-boot', 'strict=on',
    '-nographic',
    '-nodefaults',
    '-display', 'none',
    '-no-reboot',
    '-kernel', image.vmlinuz,
    '-initrd', image.initramfs,
    '-append', 'console=ttyS0 quiet panic=1 no_timer_check noreplace-smp',
    '-serial', `file:${serialLogPath}`,
    '-drive', `file=${image.rootfs},format=raw,if=virtio,readonly=on,cache=unsafe,aio=threads`,
    '-drive', `file=${configDisk},format=raw,if=virtio,readonly=on,cache=unsafe,aio=threads`,
    '-device', 'virtio-rng-pci',
    '-netdev', `user,id=net0,${hostFwds.join(',')}`,
    '-device', 'virtio-net-pci,netdev=net0,romfile=',
  ];
}

async function createRfbUnixProxy(rfbSocketPath, rfbPort) {
  try { fs.unlinkSync(rfbSocketPath); } catch {}
  const rfbProxy = net.createServer((client) => {
    client.setNoDelay?.(true);
    const upstream = net.createConnection({ host: '127.0.0.1', port: rfbPort });
    upstream.setNoDelay(true);
    upstream.setKeepAlive(true, 15_000);
    client.pipe(upstream);
    upstream.pipe(client);
    const destroyBoth = () => {
      try { client.destroy(); } catch {}
      try { upstream.destroy(); } catch {}
    };
    client.on('error', destroyBoth);
    upstream.on('error', destroyBoth);
    client.on('close', () => { try { upstream.destroy(); } catch {} });
    upstream.on('close', () => { try { client.destroy(); } catch {} });
  });
  await new Promise((resolve, reject) => {
    rfbProxy.once('error', reject);
    rfbProxy.listen(rfbSocketPath, () => {
      try { fs.chmodSync(rfbSocketPath, 0o600); } catch {}
      resolve();
    });
  });
  return rfbProxy;
}

export async function isMicroVmCardAlive(runtimeDir, { probeSocket = true, timeoutMs = 700 } = {}) {
  try {
    if (!runtimeDir || !fs.existsSync(runtimeDir)) return false;
    if (fs.existsSync(path.join(runtimeDir, 'closed'))) return false;
    if (!fs.existsSync(path.join(runtimeDir, 'ready'))) return false;
    const rfbPath = path.join(runtimeDir, 'rfb');
    let st;
    try { st = fs.lstatSync(rfbPath); } catch { return false; }
    if (!st.isSocket()) return false;

    const runnerPid = readPidFile(path.join(runtimeDir, 'pid'));
    let qemuPid = 0;
    try {
      const req = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'request.json'), 'utf8'));
      qemuPid = Number(req?.microvm?.qemuPid) || 0;
    } catch {}

    if (runnerPid > 1 && qemuPid > 1 && isPidAlive(runnerPid) && isPidAlive(qemuPid)) {
      return true;
    }
    if (!probeSocket) {
      return runnerPid > 1 && isPidAlive(runnerPid);
    }
    return await probeRfbBanner(rfbPath, timeoutMs);
  } catch {
    return false;
  }
}

function scrubStaleMicroVmRuntime(runtimeDir) {
  for (const name of ['ready', 'rfb', 'pid', 'form.pid', 'form.sock', 'browser-exited', 'card-config.bin']) {
    try { fs.unlinkSync(path.join(runtimeDir, name)); } catch {}
  }
}

function canUseUserSystemd(baseRuntimeDir, env = process.env) {
  if (process.platform !== 'linux') return false;
  if (env?.TEHARNESS_COMPUTER_NO_SYSTEMD === '1') return false;
  if (env?.NODE_TEST_CONTEXT && env?.TEHARNESS_COMPUTER_FORCE_SYSTEMD !== '1') return false;
  const runtimeParent = path.dirname(path.resolve(baseRuntimeDir));
  const busPath = path.join(runtimeParent, 'bus');
  try {
    if (!fs.statSync(busPath).isSocket()) return false;
  } catch {
    return false;
  }
  return Boolean(findExecutableOnPath(['systemd-run'], env));
}

export function stableMicroVmScriptPath(rawPath = fileURLToPath(import.meta.url)) {
  try {
    const resolved = fs.realpathSync(rawPath);
    const parts = resolved.split(path.sep);
    const relIdx = parts.lastIndexOf('releases');
    if (relIdx >= 0 && relIdx + 2 < parts.length) {
      const prefix = parts.slice(0, relIdx).join(path.sep) || path.sep;
      const suffix = parts.slice(relIdx + 2).join(path.sep);
      const currentCand = path.join(prefix, 'current', suffix);
      if (fs.existsSync(currentCand) && fs.realpathSync(currentCand) === resolved) {
        return currentCand;
      }
    }
    return resolved;
  } catch {
    return rawPath;
  }
}

function spawnDetachedMicroVmRunner({ unitName, args, baseRuntimeDir, stateDir = null, env = process.env }) {
  const scriptPath = stableMicroVmScriptPath();
  const childEnv = {
    ...env,
    ...(stateDir ? { TEHARNESS_STATE_DIR: stateDir } : {}),
  };
  if (canUseUserSystemd(baseRuntimeDir, env)) {
    const systemdRun = findExecutableOnPath(['systemd-run'], env) || 'systemd-run';
    const runtimeParent = path.dirname(path.resolve(baseRuntimeDir));
    const busEnv = {
      ...childEnv,
      XDG_RUNTIME_DIR: runtimeParent,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtimeParent, 'bus')}`,
    };
    const setEnvs = [`--setenv=XDG_RUNTIME_DIR=${runtimeParent}`];
    if (stateDir) setEnvs.push(`--setenv=TEHARNESS_STATE_DIR=${stateDir}`);
    if (env?.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR) {
      setEnvs.push(`--setenv=TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR=${env.TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR}`);
    }
    if (env?.TEHARNESS_MICROVM_IMAGE_DIR) {
      setEnvs.push(`--setenv=TEHARNESS_MICROVM_IMAGE_DIR=${env.TEHARNESS_MICROVM_IMAGE_DIR}`);
    }
    spawnSync('systemctl', ['--user', 'reset-failed', unitName], { env: busEnv, stdio: 'ignore' });
    const res = spawnSync(
      systemdRun,
      ['--user', '--quiet', '--collect', '--service-type=exec', `--unit=${unitName}`, ...setEnvs, '--', process.execPath, scriptPath, ...args],
      { env: busEnv, stdio: 'ignore' }
    );
    if (res.status === 0) {
      return { viaSystemd: true, unitName, pid: 0 };
    }
  }
  const child = spawn(process.execPath, [scriptPath, ...args], {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });
  child.unref();
  return { viaSystemd: false, unitName: null, pid: child.pid || 0 };
}

async function attachFormDriverIfNeeded({ isForm, runtime, cdpPort, env }) {
  if (!isForm || !fs.existsSync(FORM_CARD_SCRIPT) || !cdpPort) return null;
  const profileStub = path.join(runtime, 'microvm-form-stub');
  fs.mkdirSync(profileStub, { recursive: true, mode: 0o700 });
  const formDriver = spawn(process.execPath, [FORM_CARD_SCRIPT, runtime, profileStub, '--cdp-url', `http://127.0.0.1:${cdpPort}`], {
    stdio: 'ignore',
    env,
  });
  const formDeadline = Date.now() + 15_000;
  const formSock = path.join(runtime, 'form.sock');
  while (Date.now() < formDeadline) {
    if (fs.existsSync(formSock)) break;
    if (formDriver.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 35));
  }
  return formDriver;
}

function writeReadyMicroVmMetadata({ runtime, reqPath, request, qemuPid, rfbPort, cdpPort, isForm, image, warmClaimed = false }) {
  fs.writeFileSync(path.join(runtime, 'pid'), String(process.pid), { mode: 0o600 });
  try {
    const updated = {
      ...request,
      backend: 'microvm',
      microvm: {
        qemuPid,
        rfbPort,
        cdpPort: isForm ? cdpPort : null,
        warmClaimed,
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

  fs.writeFileSync(path.join(runtime, 'pid'), String(process.pid), { mode: 0o600 });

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
    url: isForm ? 'about:blank' : String(request.url || 'about:blank'),
    mode: request.form ? 'form' : (request.assisted ? 'assisted' : 'browser'),
    geometry: '1440x900',
  });

  const rfbSocketPath = path.join(runtime, 'rfb');
  const rfbProxy = await createRfbUnixProxy(rfbSocketPath, rfbPort);

  const memMb = Math.max(768, Math.min(4096, Number(env.TEHARNESS_COMPUTER_MICROVM_MEM_MB) || 1536));
  const cpus = Math.max(1, Math.min(4, Number(env.TEHARNESS_COMPUTER_MICROVM_CPUS) || 2));
  const serialLogPath = path.join(runtime, 'microvm-serial.log');
  const serialFd = fs.openSync(serialLogPath, 'w', 0o600);

  const qemuArgs = buildComputerMicroVmQemuArgs({
    image,
    configDisk,
    rfbPort,
    cdpPort: isForm ? cdpPort : 0,
    serialLogPath,
    memMb,
    cpus,
  });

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
    for (const f of [rfbSocketPath, configDisk, path.join(runtime, 'ready'), path.join(runtime, 'pid'), path.join(runtime, 'form.sock'), path.join(runtime, 'form.pid')]) {
      try { fs.unlinkSync(f); } catch {}
    }
  };

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => { cleanup(); process.exit(0); });
  }
  qemu.once('exit', () => { cleanup(); process.exit(0); });

  const deadline = Date.now() + readyTimeoutMs;
  let rfbOk = false;
  let cdpOk = !isForm;
  while (Date.now() < deadline) {
    if (qemu.exitCode !== null) {
      cleanup();
      throw new Error('Computer Card MicroVM exited before VNC became ready.');
    }
    if (!rfbOk) rfbOk = await probeRfbBanner(rfbSocketPath, 800);
    if (rfbOk && !cdpOk) cdpOk = await probeCdpReady(cdpPort, 800);
    if (rfbOk && cdpOk) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!rfbOk || !cdpOk) {
    cleanup();
    throw new Error(`Computer Card MicroVM timed out waiting for ${!rfbOk ? 'RFB/VNC' : 'CDP form bridge'}.`);
  }

  formDriver = await attachFormDriverIfNeeded({ isForm: Boolean(request.form), runtime, cdpPort, env });
  writeReadyMicroVmMetadata({
    runtime,
    reqPath,
    request,
    qemuPid: qemu.pid,
    rfbPort,
    cdpPort,
    isForm: Boolean(request.form),
    image,
    warmClaimed: false,
  });

  await new Promise((resolve) => qemu.once('exit', resolve));
}

function warmPoolDir(baseRuntimeDir) {
  return path.join(path.resolve(baseRuntimeDir), '.warm-pool');
}

function isWarmPoolEnabled(runtimeRoot = null, env = process.env) {
  if (env?.TEHARNESS_COMPUTER_MICROVM_WARM_POOL === '0') return false;
  if (env?.TEHARNESS_COMPUTER_MICROVM_WARM_POOL === '1') return true;
  if (env?.NODE_TEST_CONTEXT) return false;
  if (runtimeRoot && path.resolve(runtimeRoot) !== path.resolve(computerRuntimeDir(env))) return false;
  return true;
}

export async function runWarmComputerCardMicroVm({
  warmId,
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
  readyTimeoutMs = 45_000,
  idleTtlMs = Number(env?.TEHARNESS_COMPUTER_MICROVM_WARM_TTL_MS) || DEFAULT_WARM_IDLE_TTL_MS,
} = {}) {
  if (!WARM_ID_RE.test(String(warmId || ''))) throw new Error('Invalid warm MicroVM ID');
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const poolRoot = warmPoolDir(base);
  const warmDir = path.join(poolRoot, `warm-${warmId}`);
  fs.mkdirSync(warmDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(warmDir, 'warm.pid'), String(process.pid), { mode: 0o600 });

  const image = resolveComputerMicroVmImage(stateDir || null, env, { verifyDigests: true });
  if (!image.ready) throw new Error(image.error || 'MicroVM image not ready');
  const hostProbe = probeComputerMicroVmHost(env, image.dir, { verifyDigests: false });
  if (!hostProbe.kvmAvailable || !hostProbe.qemuBin) throw new Error('KVM/QEMU unavailable');

  const rfbPort = await allocateLoopbackPort();
  const cdpPort = await allocateLoopbackPort();
  const configDisk = path.join(warmDir, 'card-config.bin');
  writeConfigDisk(configDisk, { url: 'about:blank', mode: 'form', geometry: '1440x900' });

  const memMb = Math.max(768, Math.min(4096, Number(env.TEHARNESS_COMPUTER_MICROVM_MEM_MB) || 1536));
  const cpus = Math.max(1, Math.min(4, Number(env.TEHARNESS_COMPUTER_MICROVM_CPUS) || 2));
  const serialLogPath = path.join(warmDir, 'microvm-serial.log');
  const serialFd = fs.openSync(serialLogPath, 'w', 0o600);

  const qemuArgs = buildComputerMicroVmQemuArgs({
    image, configDisk, rfbPort, cdpPort, serialLogPath, memMb, cpus,
  });

  const qemu = spawn(hostProbe.qemuBin, qemuArgs, { stdio: ['ignore', 'ignore', serialFd], detached: false });
  try { fs.closeSync(serialFd); } catch {}

  let claimServer = null;
  let rfbProxy = null;
  let formDriver = null;
  let claimedRuntime = null;
  let activeWarmDir = warmDir;
  let cleaned = false;
  let idleTimer = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    try { claimServer?.close(); } catch {}
    if (claimedRuntime) {
      try { fs.writeFileSync(path.join(claimedRuntime, 'browser-exited'), '', { mode: 0o600 }); } catch {}
      for (const f of ['rfb', 'ready', 'pid', 'form.sock', 'form.pid']) {
        try { fs.unlinkSync(path.join(claimedRuntime, f)); } catch {}
      }
    }
    try { formDriver?.kill('SIGTERM'); } catch {}
    try { rfbProxy?.close(); } catch {}
    try { qemu.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { if (qemu.exitCode === null) qemu.kill('SIGKILL'); } catch {} }, 2000).unref?.();
    try { fs.rmSync(activeWarmDir, { recursive: true, force: true }); } catch {}
  };

  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { cleanup(); process.exit(0); });
  qemu.once('exit', () => { cleanup(); process.exit(0); });

  const deadline = Date.now() + readyTimeoutMs;
  let rfbOk = false;
  let cdpOk = false;
  while (Date.now() < deadline) {
    if (qemu.exitCode !== null) { cleanup(); throw new Error('Warm standby MicroVM exited before ready.'); }
    if (!rfbOk) rfbOk = await probeRfbBanner(rfbPort, 800);
    if (rfbOk && !cdpOk) cdpOk = await probeCdpReady(cdpPort, 800);
    if (rfbOk && cdpOk) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!rfbOk || !cdpOk) { cleanup(); throw new Error('Warm standby MicroVM timed out waiting for VNC/CDP.'); }

  let claimed = false;
  const claimSockPath = path.join(warmDir, 'claim.sock');
  claimServer = net.createServer((conn) => {
    let line = '';
    conn.setEncoding('utf8');
    conn.setTimeout(5000, () => conn.destroy());
    conn.on('error', () => {});
    conn.on('data', (chunk) => {
      line += chunk;
      if (line.length > 16_384) { conn.destroy(); return; }
      if (!line.includes('\n')) return;
      conn.pause();
      if (claimed) { conn.end(JSON.stringify({ ok: false, error: 'already_claimed' }) + '\n'); return; }
      let msg;
      try { msg = JSON.parse(line.trim()); } catch { conn.end(JSON.stringify({ ok: false, error: 'bad_json' }) + '\n'); return; }
      if (msg?.action !== 'claim' || !SESSION_RE.test(String(msg.sessionId || '')) || typeof msg.runtimeDir !== 'string') {
        conn.end(JSON.stringify({ ok: false, error: 'invalid_claim' }) + '\n');
        return;
      }
      claimed = true;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      try { fs.unlinkSync(claimSockPath); } catch {}
      try { claimServer.close(); } catch {}

      (async () => {
        const targetRuntime = path.resolve(msg.runtimeDir);
        const reqPath = path.join(targetRuntime, 'request.json');
        const request = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
        claimedRuntime = targetRuntime;

        const claimedPoolDir = path.join(poolRoot, `claimed-${msg.sessionId}`);
        try {
          fs.unlinkSync(path.join(warmDir, 'warm.pid'));
        } catch {}
        try {
          fs.renameSync(warmDir, claimedPoolDir);
          activeWarmDir = claimedPoolDir;
          fs.writeFileSync(path.join(activeWarmDir, 'claimed.pid'), String(process.pid), { mode: 0o600 });
        } catch {}

        const liveSerialPath = path.join(activeWarmDir, 'microvm-serial.log');
        const targetSerialPath = path.join(targetRuntime, 'microvm-serial.log');
        try {
          fs.unlinkSync(targetSerialPath);
        } catch {}
        try {
          fs.symlinkSync(liveSerialPath, targetSerialPath);
        } catch {
          try {
            fs.copyFileSync(liveSerialPath, targetSerialPath);
            fs.chmodSync(targetSerialPath, 0o600);
          } catch {}
        }

        rfbProxy = await createRfbUnixProxy(path.join(targetRuntime, 'rfb'), rfbPort);
        const isForm = Boolean(request.form);
        if (isForm) {
          formDriver = await attachFormDriverIfNeeded({ isForm: true, runtime: targetRuntime, cdpPort, env });
        } else if (request.url && request.url !== 'about:blank') {
          await navigateWarmChromeBrowser(cdpPort, String(request.url), 3000);
        }

        writeReadyMicroVmMetadata({
          runtime: targetRuntime, reqPath, request, qemuPid: qemu.pid, rfbPort, cdpPort, isForm, image, warmClaimed: true,
        });
        conn.end(JSON.stringify({ ok: true, pid: process.pid, qemuPid: qemu.pid, warmClaimed: true }) + '\n');
      })().catch((err) => {
        conn.end(JSON.stringify({ ok: false, error: err?.message || 'claim_failed' }) + '\n');
        cleanup();
        process.exit(1);
      });
    });
  });

  await new Promise((resolve, reject) => {
    claimServer.once('error', reject);
    claimServer.listen(claimSockPath, () => {
      try { fs.chmodSync(claimSockPath, 0o600); } catch {}
      resolve();
    });
  });

  idleTimer = setTimeout(() => { if (!claimed) { cleanup(); process.exit(0); } }, Math.max(5_000, idleTtlMs));
  idleTimer.unref?.();

  await new Promise((resolve) => qemu.once('exit', resolve));
}

export async function claimWarmMicroVmCard({
  sessionId,
  runtimeRoot = null,
  env = process.env,
  timeoutMs = 6000,
} = {}) {
  if (!SESSION_RE.test(String(sessionId || ''))) return null;
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const poolRoot = warmPoolDir(base);
  if (!fs.existsSync(poolRoot)) return null;

  let entries = [];
  try { entries = fs.readdirSync(poolRoot).filter((d) => d.startsWith('warm-')).sort(); }
  catch { return null; }

  const runtime = path.join(base, sessionId);
  for (const dirName of entries) {
    const warmDir = path.join(poolRoot, dirName);
    const pid = readPidFile(path.join(warmDir, 'warm.pid'));
    if (pid > 1 && !isPidAlive(pid)) {
      try { fs.rmSync(warmDir, { recursive: true, force: true }); } catch {}
      continue;
    }
    const claimSock = path.join(warmDir, 'claim.sock');
    try { if (!fs.lstatSync(claimSock).isSocket()) continue; } catch { continue; }

    const reply = await new Promise((resolve) => {
      let buf = '';
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { conn.destroy(); } catch {}
        resolve(val);
      };
      const conn = net.createConnection(claimSock);
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      conn.setEncoding('utf8');
      conn.once('connect', () => {
        conn.write(JSON.stringify({ action: 'claim', sessionId, runtimeDir: runtime }) + '\n');
      });
      conn.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\n')) {
          try { finish(JSON.parse(buf.trim())); } catch { finish(null); }
        }
      });
      conn.once('error', () => finish(null));
      conn.once('close', () => finish(null));
    });

    if (reply?.ok && fs.existsSync(path.join(runtime, 'ready')) && fs.existsSync(path.join(runtime, 'rfb'))) {
      return { ok: true, pid: reply.pid, qemuPid: reply.qemuPid, backend: 'microvm', warmClaimed: true };
    }
  }
  return null;
}

export function ensureWarmComputerMicroVmPool({
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
} = {}) {
  try {
    if (!isWarmPoolEnabled(runtimeRoot, env)) return { ok: false, skipped: 'disabled' };
    const probe = probeComputerMicroVmHost(env, stateDir, { verifyDigests: false });
    if (!probe.ready) return { ok: false, skipped: 'host_not_ready' };
    // Cards use the workspace's saved browser VM instead of blank standby VMs.
    if (env?.TEHARNESS_COMPUTER_PERSISTENT_PROFILE !== '0'
        && persistentProfileSupported(resolveComputerMicroVmImage(stateDir, env, { verifyDigests: false }))) {
      return { ok: false, skipped: 'saved_profile_vm' };
    }

    const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
    const poolRoot = warmPoolDir(base);
    fs.mkdirSync(poolRoot, { recursive: true, mode: 0o700 });

    let activeCount = 0;
    for (const name of fs.readdirSync(poolRoot)) {
      if (name.startsWith('claimed-')) {
        const cDir = path.join(poolRoot, name);
        const cPid = readPidFile(path.join(cDir, 'claimed.pid'));
        if (cPid > 1 && !isPidAlive(cPid)) {
          try { fs.rmSync(cDir, { recursive: true, force: true }); } catch {}
        }
        continue;
      }
      if (!name.startsWith('warm-')) continue;
      const wDir = path.join(poolRoot, name);
      const pid = readPidFile(path.join(wDir, 'warm.pid'));
      if (pid > 1 && isPidAlive(pid)) { activeCount += 1; continue; }
      try {
        const st = fs.statSync(wDir);
        if (Date.now() - st.mtimeMs < 15_000) { activeCount += 1; continue; }
      } catch {}
      try { fs.rmSync(wDir, { recursive: true, force: true }); } catch {}
    }

    if (activeCount >= 1) return { ok: true, alreadyWarm: true, activeCount };

    const lockFile = path.join(poolRoot, 'spawn.lock');
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs < 12_000) return { ok: true, spawning: true };
      fs.unlinkSync(lockFile);
    } catch {}
    try {
      const lockFd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeSync(lockFd, String(process.pid));
      fs.closeSync(lockFd);
    } catch {
      return { ok: true, spawning: true };
    }

    try {
      const warmId = crypto.randomBytes(12).toString('hex');
      const warmDir = path.join(poolRoot, `warm-${warmId}`);
      fs.mkdirSync(warmDir, { recursive: true, mode: 0o700 });
      const launched = spawnDetachedMicroVmRunner({
        unitName: `teharness-computer-warm-${warmId}`,
        args: ['warm-run', warmId, base, stateDir || ''],
        baseRuntimeDir: base,
        stateDir,
        env,
      });
      return { ok: true, spawned: true, warmId, ...launched };
    } finally {
      try { fs.unlinkSync(lockFile); } catch {}
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function stopWarmComputerMicroVmPool({ runtimeRoot = null, env = process.env } = {}) {
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const poolRoot = warmPoolDir(base);
  if (!fs.existsSync(poolRoot)) return 0;
  let stopped = 0;
  for (const name of fs.readdirSync(poolRoot)) {
    if (!name.startsWith('warm-')) continue;
    const wDir = path.join(poolRoot, name);
    const pid = readPidFile(path.join(wDir, 'warm.pid'));
    if (pid > 1) {
      try { process.kill(pid, 'SIGTERM'); stopped += 1; } catch {}
    }
    if (canUseUserSystemd(base, env)) {
      const warmId = name.slice('warm-'.length);
      const runtimeParent = path.dirname(base);
      const busEnv = {
        ...env,
        XDG_RUNTIME_DIR: runtimeParent,
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtimeParent, 'bus')}`,
      };
      try { spawnSync('systemctl', ['--user', 'stop', `teharness-computer-warm-${warmId}`], { env: busEnv, stdio: 'ignore' }); } catch {}
    }
    try { fs.rmSync(wDir, { recursive: true, force: true }); } catch {}
  }
  return stopped;
}

export async function ensureOpenMicroVmCard({
  sessionId,
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
  timeoutMs = 60_000,
} = {}) {
  if (!SESSION_RE.test(String(sessionId || ''))) throw new Error('Invalid computer card session ID');
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const runtime = path.join(base, sessionId);
  if (fs.existsSync(path.join(runtime, 'closed'))) {
    throw Object.assign(new Error('This computer has closed'), { code: 'card_closed', status: 410 });
  }
  if (await isMicroVmCardAlive(runtime)) {
    return { ok: true, alreadyOpen: true, pid: readPidFile(path.join(runtime, 'pid')), backend: 'microvm' };
  }
  scrubStaleMicroVmRuntime(runtime);

  let cardRequest = null;
  try { cardRequest = JSON.parse(fs.readFileSync(path.join(runtime, 'request.json'), 'utf8')); } catch {}
  const useProfileVm = persistentProfileEnabled(cardRequest, env)
    && persistentProfileSupported(resolveComputerMicroVmImage(stateDir || cardRequest?.stateDir || null, env, { verifyDigests: false }));
  if (!useProfileVm && isWarmPoolEnabled(runtimeRoot, env)) {
    const claimed = await claimWarmMicroVmCard({ sessionId, runtimeRoot: base, env });
    if (claimed?.ok) {
      ensureWarmComputerMicroVmPool({ runtimeRoot: base, stateDir, env });
      return claimed;
    }
  }

  const unitName = `teharness-computer-${sessionId}`;
  const launched = spawnDetachedMicroVmRunner({
    unitName,
    args: [useProfileVm ? 'attach' : 'run', sessionId, base, stateDir || ''],
    baseRuntimeDir: base,
    stateDir,
    env,
  });
  if (launched.pid > 1) {
    try { fs.writeFileSync(path.join(runtime, 'pid'), String(launched.pid), { mode: 0o600 }); } catch {}
  }

  const deadline = Date.now() + timeoutMs;
  const startAt = Date.now();
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(runtime, 'ready')) && fs.existsSync(path.join(runtime, 'rfb'))) {
      const runnerPid = readPidFile(path.join(runtime, 'pid')) || launched.pid;
      if (!useProfileVm && isWarmPoolEnabled(runtimeRoot, env)) {
        ensureWarmComputerMicroVmPool({ runtimeRoot: base, stateDir, env });
      }
      return { ok: true, pid: runnerPid, backend: 'microvm', warmClaimed: false };
    }
    const curPid = readPidFile(path.join(runtime, 'pid')) || launched.pid;
    const graceElapsed = Date.now() - startAt > 1500;
    if (curPid > 1 && !isPidAlive(curPid)) {
      const logTail = (() => {
        try { return fs.readFileSync(path.join(runtime, 'microvm-serial.log'), 'utf8').slice(-400); } catch { return ''; }
      })();
      throw Object.assign(new Error(`Computer Card MicroVM exited before ready.${logTail ? ' ' + logTail.trim() : ''}`), {
        code: 'computer_microvm_boot_failed',
        status: 500,
      });
    }
    if (launched.viaSystemd && graceElapsed && curPid === 0) {
      const runtimeParent = path.dirname(base);
      const busEnv = {
        ...env,
        XDG_RUNTIME_DIR: runtimeParent,
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtimeParent, 'bus')}`,
      };
      const st = spawnSync('systemctl', ['--user', 'is-active', unitName], { env: busEnv, encoding: 'utf8' });
      const active = String(st.stdout || '').trim();
      if (active && !['active', 'activating'].includes(active)) {
        throw Object.assign(new Error(`Computer Card MicroVM unit exited (${active}) before ready.`), {
          code: 'computer_microvm_boot_failed',
          status: 500,
        });
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const killPid = readPidFile(path.join(runtime, 'pid')) || launched.pid;
  if (killPid > 1) {
    try { process.kill(killPid, 'SIGTERM'); } catch {}
  }
  throw Object.assign(new Error('Computer Card MicroVM timed out waiting to start.'), {
    code: 'computer_microvm_timeout',
    status: 504,
  });
}

// ---------------------------------------------------------------------------------------------
// Saved browser VM (owner, 2026-12-16): one MicroVM per workspace whose browser profile, signed-in
// sessions, cookies and caches live on an encrypted LUKS2 disk kept on the host. The disk survives card
// close, VM restart and host reboot. The guest unlocks it with a key it receives once over a private
// virtio-serial socket (the same envelope and one-shot unlock as Tier-3 workspace VMs). Only one VM uses
// a profile at a time; every card of the workspace opens a tab in that VM's browser.
// ---------------------------------------------------------------------------------------------
const PROFILE_VM_DIR = '.profile-vms';
const PROFILE_DISK_MIB = 8192;
const PROFILE_KEY_AAD = 'teharness:computer-profile-key:v1:';
const DEFAULT_PROFILE_VM_IDLE_MS = 30 * 60_000;
const WORKSPACE_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const KEY_RE = /^[a-f0-9]{24}$/;

export function profileVmKey(workspaceId) {
  return crypto.createHash('sha256').update(String(workspaceId) + '\0computer-profile-vm').digest('hex').slice(0, 24);
}

function computerStateDir(stateDir = null, env = process.env) {
  if (typeof stateDir === 'string' && stateDir.trim()) return path.resolve(stateDir.trim());
  if (typeof env?.TEHARNESS_STATE_DIR === 'string' && env.TEHARNESS_STATE_DIR.trim()) return path.resolve(env.TEHARNESS_STATE_DIR.trim());
  const xdgState = nonSeatXdgDir(env?.XDG_STATE_HOME) || path.join(effectiveUserHomeDir(env), '.local', 'state');
  return path.join(xdgState, 'teharness');
}

export function computerProfileStoreDir(stateDir, workspaceId, env = process.env) {
  return path.join(computerStateDir(stateDir, env), 'computer-profiles', profileVmKey(workspaceId));
}

export function profileVmRuntimeDir(baseRuntimeDir, workspaceId) {
  return path.join(path.resolve(baseRuntimeDir), PROFILE_VM_DIR, profileVmKey(workspaceId));
}

export function persistentProfileSupported(image) {
  return Boolean(image?.ready && image.manifest?.features?.persistentProfile === true);
}

export function persistentProfileEnabled(request, env = process.env) {
  return env?.TEHARNESS_COMPUTER_PERSISTENT_PROFILE !== '0' && request?.persistentProfile !== false
    && WORKSPACE_ID_RE.test(String(request?.workspace || ''));
}

// True when this host can run cards in the saved browser VM (used to pick the backend for sign-in cards).
export function persistentMicroVmReady(env = process.env, stateDir = null) {
  if (env?.TEHARNESS_COMPUTER_PERSISTENT_PROFILE === '0') return false;
  const probe = probeComputerMicroVmHost(env, stateDir, { verifyDigests: false });
  if (!probe.ready) return false;
  return persistentProfileSupported(resolveComputerMicroVmImage(stateDir, env, { verifyDigests: false }));
}

function writePrivateJson(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function loadOrCreateProfileKey(stateDir, workspaceId, storeDir, env = process.env) {
  const envFile = path.join(storeDir, 'key-envelope.json');
  const aad = Buffer.from(PROFILE_KEY_AAD + workspaceId, 'utf8');
  const wrapKey = ensureHostWrapKey(computerStateDir(stateDir, env));
  try {
    if (fs.existsSync(envFile)) {
      const record = JSON.parse(fs.readFileSync(envFile, 'utf8'));
      const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(record.iv, 'base64'), { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]);
      if (plain.length !== 32) {
        plain.fill(0);
        throw Object.assign(new Error('Saved browser profile key envelope is corrupt.'), { code: 'profile_key_corrupt', status: 500 });
      }
      return plain;
    }
    const fresh = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(fresh), cipher.final()]);
    writePrivateJson(envFile, {
      version: 1, workspaceId, algorithm: 'aes-256-gcm', iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'), createdAt: new Date().toISOString(),
    });
    return fresh;
  } finally {
    wrapKey.fill(0);
  }
}

export function hasLuks2DiskHeader(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, 8, 0);
      return head.subarray(0, 6).equals(Buffer.from([0x4c, 0x55, 0x4b, 0x53, 0xba, 0xbe])) && head.readUInt16BE(6) === 2;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// Create the workspace's encrypted profile disk on first use. The disk is never replaced once it exists.
// Returns { storeDir, diskPath, fresh, key } where key is the 32-byte unlock key (the caller zeroes it).
export function ensureComputerProfileDisk({ stateDir = null, workspaceId, env = process.env, sizeMiB = PROFILE_DISK_MIB } = {}) {
  if (!WORKSPACE_ID_RE.test(String(workspaceId || ''))) throw new Error('Invalid workspace for the saved browser profile');
  const storeDir = computerProfileStoreDir(stateDir, workspaceId, env);
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const diskPath = path.join(storeDir, 'profile.luks2');
  const key = loadOrCreateProfileKey(stateDir, workspaceId, storeDir, env);
  try {
    if (!fs.existsSync(diskPath)) {
      const cryptsetup = findExecutableOnPath(['cryptsetup'], { ...env, PATH: `${env?.PATH || ''}:/usr/sbin:/sbin` });
      if (!cryptsetup) {
        throw Object.assign(new Error('cryptsetup is required for the encrypted saved browser profile.'), { code: 'cryptsetup_unavailable', status: 503 });
      }
      const tmp = `${diskPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const passphrase = Buffer.from(key.toString('hex'), 'ascii');
      try {
        const fd = fs.openSync(tmp, 'wx', 0o600);
        try { fs.ftruncateSync(fd, Math.max(64, Number(sizeMiB) || PROFILE_DISK_MIB) * 1024 * 1024); } finally { fs.closeSync(fd); }
        const res = spawnSync(cryptsetup, [
          'luksFormat', '--batch-mode', '--type', 'luks2', '--cipher', 'aes-xts-plain64', '--key-size', '512',
          '--hash', 'sha256', '--pbkdf', 'argon2id', '--pbkdf-memory', '65536', '--pbkdf-force-iterations', '4',
          '--pbkdf-parallel', '1', '--key-file', '-', tmp,
        ], { input: passphrase, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' });
        if (res.error || res.status !== 0) {
          throw Object.assign(new Error(`cryptsetup luksFormat failed (${res.status}): ${String(res.stderr || res.error?.message || '').trim()}`),
            { code: 'profile_disk_format_failed', status: 500 });
        }
        fs.linkSync(tmp, diskPath);
      } finally {
        passphrase.fill(0);
        try { fs.unlinkSync(tmp); } catch {}
      }
    }
    if (!hasLuks2DiskHeader(diskPath)) {
      throw Object.assign(new Error('The saved browser profile disk is not a LUKS2 volume.'), { code: 'profile_disk_invalid', status: 500 });
    }
    const ino = String(fs.statSync(diskPath).ino);
    let marker = '';
    try { marker = fs.readFileSync(path.join(storeDir, 'initialized'), 'utf8').trim(); } catch {}
    return { storeDir, diskPath, fresh: marker !== ino, key: Buffer.from(key) };
  } finally {
    key.fill(0);
  }
}

export function markComputerProfileInitialized(storeDir, diskPath) {
  writePrivateJson(path.join(storeDir, 'initialized.json'), { at: new Date().toISOString() });
  fs.writeFileSync(path.join(storeDir, 'initialized'), String(fs.statSync(diskPath).ino) + '\n', { mode: 0o600 });
}

function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return ''; }
}

export function readProfileVmLock(storeDir) {
  const lockPath = path.join(storeDir, 'vm.lock');
  let raw = '';
  try { raw = fs.readFileSync(lockPath, 'utf8'); } catch { return { exists: false, alive: false, raw: '' }; }
  let holder = {};
  try { holder = JSON.parse(raw); } catch {}
  const pid = Number(holder.pid) || 0;
  const alive = holder.boot === bootId() && isPidAlive(pid);
  return { exists: true, alive, pid, raw };
}

// One VM per saved profile: a lock file names the runner's pid and boot. A lock left by a runner that is
// gone (or by an earlier boot) is taken over; a live one refuses.
export function acquireProfileVmLock(storeDir) {
  const lockPath = path.join(storeDir, 'vm.lock');
  const mine = JSON.stringify({ pid: process.pid, boot: bootId(), at: new Date().toISOString() });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, mine); } finally { fs.closeSync(fd); }
      return {
        lockPath,
        release() {
          try { if (fs.readFileSync(lockPath, 'utf8') === mine) fs.unlinkSync(lockPath); } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    const holder = readProfileVmLock(storeDir);
    if (holder.alive) {
      throw Object.assign(new Error('This saved browser profile is already open in another VM.'), { code: 'profile_vm_busy', holderPid: holder.pid });
    }
    if (!holder.exists) continue;
    const aside = `${lockPath}.stale-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    try { fs.renameSync(lockPath, aside); } catch { continue; }
    let moved = '';
    try { moved = fs.readFileSync(aside, 'utf8'); } catch {}
    if (moved !== holder.raw) {
      // Another runner replaced the stale lock first: put its lock back and stop.
      try { fs.linkSync(aside, lockPath); } catch {}
      try { fs.unlinkSync(aside); } catch {}
      throw Object.assign(new Error('This saved browser profile is already open in another VM.'), { code: 'profile_vm_busy' });
    }
    try { fs.unlinkSync(aside); } catch {}
  }
  throw Object.assign(new Error('Could not lock the saved browser profile.'), { code: 'profile_vm_lock_failed' });
}

export function profileVmExtraQemuArgs({ diskPath, keySocketPath, controlSocketPath }) {
  return [
    '-drive', `file=${diskPath},format=raw,if=virtio,cache=writeback,aio=threads,discard=unmap`,
    '-device', 'virtio-serial-pci',
    '-chardev', `socket,id=tekey,path=${keySocketPath},server=on,wait=off`,
    '-device', 'virtserialport,chardev=tekey,name=te.profile-key',
    '-chardev', `socket,id=tectl,path=${controlSocketPath},server=on,wait=off`,
    '-device', 'virtserialport,chardev=tectl,name=te.control',
  ];
}

// Cards attached to the profile VM: open cards whose request names it and whose runner is alive.
export function attachedProfileCards(baseRuntimeDir, key) {
  let count = 0;
  let names = [];
  try { names = fs.readdirSync(baseRuntimeDir); } catch { return 0; }
  for (const name of names) {
    if (!SESSION_RE.test(name)) continue;
    const runtime = path.join(baseRuntimeDir, name);
    if (fs.existsSync(path.join(runtime, 'closed'))) continue;
    try {
      const req = JSON.parse(fs.readFileSync(path.join(runtime, 'request.json'), 'utf8'));
      if (req?.microvm?.profileVm !== key) continue;
      const pid = readPidFile(path.join(runtime, 'pid'));
      if (pid > 1 && isPidAlive(pid)) count++;
    } catch {}
  }
  return count;
}

function readProfileVmState(vmDir) {
  try {
    if (!fs.existsSync(path.join(vmDir, 'ready'))) return null;
    const vm = JSON.parse(fs.readFileSync(path.join(vmDir, 'vm.json'), 'utf8'));
    if (isPidAlive(vm.pid) && isPidAlive(vm.qemuPid) && vm.rfbPort > 0 && vm.cdpPort > 0) return vm;
  } catch {}
  return null;
}

async function sendGuestControl(controlSocketPath, line, timeoutMs = 2000) {
  await new Promise((resolve) => {
    const sock = net.createConnection(controlSocketPath);
    const timer = setTimeout(() => { try { sock.destroy(); } catch {} resolve(); }, timeoutMs);
    timer.unref?.();
    sock.once('connect', () => sock.end(line + '\n'));
    sock.once('close', () => { clearTimeout(timer); resolve(); });
    sock.once('error', () => { clearTimeout(timer); resolve(); });
  });
}

// Close the browser the way a person quitting it would (so it writes cookies and caches to the saved disk);
// the guest then unmounts and locks the disk and powers off. The guest control port is the fallback, and
// QEMU is stopped only when the guest does not finish in time.
async function stopProfileVmGracefully(qemu, controlSocketPath, timeoutMs = 20_000, cdpPort = 0) {
  if (qemu.exitCode !== null) return;
  const exited = new Promise((resolve) => qemu.once('exit', resolve));
  let closedByBrowser = false;
  if (cdpPort > 0) {
    try {
      const cdp = await cdpBrowserSession(cdpPort, 3000);
      try { await cdp.call('Browser.close'); closedByBrowser = true; } catch {} finally { cdp.close(); }
    } catch {}
  }
  if (closedByBrowser) {
    const early = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 12_000))]);
    if (early) return;
  }
  await sendGuestControl(controlSocketPath, 'shutdown');
  const timedOut = await Promise.race([exited.then(() => false), new Promise((r) => setTimeout(() => r(true), timeoutMs))]);
  if (!timedOut) return;
  try { qemu.kill('SIGTERM'); } catch {}
  const stillUp = await Promise.race([exited.then(() => false), new Promise((r) => setTimeout(() => r(true), 3000))]);
  if (stillUp) { try { qemu.kill('SIGKILL'); } catch {} }
}

export async function runComputerProfileVm({
  workspaceId,
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
  readyTimeoutMs = 60_000,
} = {}) {
  if (!WORKSPACE_ID_RE.test(String(workspaceId || ''))) throw new Error('Invalid workspace for the saved browser VM');
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const key = profileVmKey(workspaceId);
  const vmDir = profileVmRuntimeDir(base, workspaceId);
  fs.mkdirSync(vmDir, { recursive: true, mode: 0o700 });

  const image = resolveComputerMicroVmImage(stateDir, env, { verifyDigests: true });
  if (!persistentProfileSupported(image)) {
    throw Object.assign(new Error('The Computer Card MicroVM image has no saved-profile support. Run: teharness microvm build-computer-image'),
      { code: 'profile_vm_unsupported', status: 503 });
  }
  const hostProbe = probeComputerMicroVmHost(env, stateDir, { verifyDigests: false });
  if (!hostProbe.kvmAvailable || !hostProbe.qemuBin) {
    throw Object.assign(new Error(hostProbe.reasons.join(' ') || 'KVM/QEMU unavailable for the saved browser VM.'), { code: 'computer_microvm_unavailable', status: 503 });
  }

  const disk = ensureComputerProfileDisk({ stateDir, workspaceId, env, sizeMiB: Number(env.TEHARNESS_COMPUTER_PROFILE_DISK_MIB) || PROFILE_DISK_MIB });
  let lock = null;
  try {
    lock = acquireProfileVmLock(disk.storeDir);
  } catch (err) {
    disk.key.fill(0);
    throw err;
  }
  for (const name of ['vm.json', 'ready', 'rfb', 'key.sock', 'control.sock', 'card-config.bin']) {
    try { fs.unlinkSync(path.join(vmDir, name)); } catch {}
  }
  fs.writeFileSync(path.join(vmDir, 'pid'), String(process.pid), { mode: 0o600 });

  const rfbPort = await allocateLoopbackPort();
  const cdpPort = await allocateLoopbackPort();
  const configDisk = path.join(vmDir, 'card-config.bin');
  writeConfigDisk(configDisk, {
    url: 'about:blank', mode: 'browser', cdp: true, persistentProfile: true, profileFresh: disk.fresh, geometry: '1440x900',
  });
  const keySocketPath = path.join(vmDir, 'key.sock');
  const controlSocketPath = path.join(vmDir, 'control.sock');
  const serialLogPath = path.join(vmDir, 'microvm-serial.log');
  const serialFd = fs.openSync(serialLogPath, 'w', 0o600);
  const memMb = Math.max(1024, Math.min(6144, Number(env.TEHARNESS_COMPUTER_PROFILE_VM_MEM_MB) || 2048));
  const cpus = Math.max(1, Math.min(4, Number(env.TEHARNESS_COMPUTER_MICROVM_CPUS) || 2));
  const qemuArgs = [
    ...buildComputerMicroVmQemuArgs({ image, configDisk, rfbPort, cdpPort, serialLogPath, memMb, cpus }),
    ...profileVmExtraQemuArgs({ diskPath: disk.diskPath, keySocketPath, controlSocketPath }),
  ];
  const qemu = spawn(hostProbe.qemuBin, qemuArgs, { stdio: ['ignore', 'ignore', serialFd], detached: false });
  try { fs.closeSync(serialFd); } catch {}
  const serialTail = () => { try { return fs.readFileSync(serialLogPath, 'utf8').slice(-600).trim(); } catch { return ''; } };

  let rfbProxy = null;
  let stopping = null;
  const finish = () => {
    try { rfbProxy?.close(); } catch {}
    for (const name of ['vm.json', 'ready', 'rfb', 'pid', 'key.sock', 'control.sock', 'card-config.bin']) {
      try { fs.unlinkSync(path.join(vmDir, name)); } catch {}
    }
    lock?.release();
  };
  const stop = () => {
    if (!stopping) stopping = stopProfileVmGracefully(qemu, controlSocketPath, 20_000, cdpPort).finally(finish);
    return stopping;
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => { stop().then(() => process.exit(0)); });
  }
  qemu.once('exit', () => { if (!stopping) { finish(); process.exit(0); } });

  try {
    await waitForSocketFile(keySocketPath, 15_000, serialTail);
    await performOneShotGuestUnlock(keySocketPath, disk.key, 30_000, serialTail);
  } catch (err) {
    disk.key.fill(0);
    await stop();
    throw err;
  }
  disk.key.fill(0);

  rfbProxy = await createRfbUnixProxy(path.join(vmDir, 'rfb'), rfbPort);
  const deadline = Date.now() + readyTimeoutMs;
  let rfbOk = false;
  let cdpOk = false;
  while (Date.now() < deadline && qemu.exitCode === null) {
    if (!rfbOk) rfbOk = await probeRfbBanner(path.join(vmDir, 'rfb'), 800);
    if (rfbOk && !cdpOk) cdpOk = await probeCdpReady(cdpPort, 800);
    if (rfbOk && cdpOk) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (!rfbOk || !cdpOk) {
    await stop();
    throw new Error(`The saved browser VM did not become ready. ${serialTail()}`);
  }
  const serial = serialTail();
  const persistent = /COMPUTER_MICROVM_PROFILE_READY/.test(fs.readFileSync(serialLogPath, 'utf8'));
  if (!persistent) {
    await stop();
    throw Object.assign(new Error(`The saved browser profile could not be opened in the VM. ${serial}`), { code: 'profile_vm_profile_failed', status: 500 });
  }
  if (disk.fresh) markComputerProfileInitialized(disk.storeDir, disk.diskPath);
  writePrivateJson(path.join(vmDir, 'vm.json'), {
    pid: process.pid, qemuPid: qemu.pid, rfbPort, cdpPort, workspaceId, key, persistent: true,
    imageDir: image.dir, startedAt: new Date().toISOString(),
  });
  fs.writeFileSync(path.join(vmDir, 'ready'), '', { mode: 0o600 });

  // Stop after a quiet period with no open card, so an idle VM does not hold memory all day.
  const idleMs = Math.max(60_000, Number(env.TEHARNESS_COMPUTER_PROFILE_VM_IDLE_MS) || DEFAULT_PROFILE_VM_IDLE_MS);
  let idleSince = Date.now();
  const idleTimer = setInterval(() => {
    if (attachedProfileCards(base, key) > 0) idleSince = Date.now();
    else if (Date.now() - idleSince >= idleMs) { clearInterval(idleTimer); stop().then(() => process.exit(0)); }
  }, 15_000);
  idleTimer.unref?.();
  await new Promise((resolve) => qemu.once('exit', resolve));
  if (stopping) await stopping;
}

// Start the workspace's saved browser VM when it is not running and wait until it is ready.
export async function ensureProfileVm({ workspaceId, runtimeRoot = null, stateDir = null, env = process.env, timeoutMs = 75_000 } = {}) {
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const vmDir = profileVmRuntimeDir(base, workspaceId);
  const running = readProfileVmState(vmDir);
  if (running) return running;
  const storeDir = computerProfileStoreDir(stateDir, workspaceId, env);
  let launched = { pid: 0 };
  if (!readProfileVmLock(storeDir).alive) {
    launched = spawnDetachedMicroVmRunner({
      unitName: `teharness-computer-profile-${profileVmKey(workspaceId)}`,
      args: ['profile-run', workspaceId, base, stateDir || ''],
      baseRuntimeDir: base,
      stateDir,
      env,
    });
  }
  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  while (Date.now() < deadline) {
    const vm = readProfileVmState(vmDir);
    if (vm) return vm;
    const holder = readProfileVmLock(storeDir);
    const runner = readPidFile(path.join(vmDir, 'pid')) || launched.pid;
    if (Date.now() - startedAt > 3000 && !holder.alive && !(runner > 1 && isPidAlive(runner))) {
      const tail = (() => { try { return fs.readFileSync(path.join(vmDir, 'microvm-serial.log'), 'utf8').slice(-400).trim(); } catch { return ''; } })();
      throw Object.assign(new Error(`The saved browser VM stopped before it was ready.${tail ? ' ' + tail : ''}`), { code: 'profile_vm_boot_failed', status: 500 });
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw Object.assign(new Error('The saved browser VM did not start in time.'), { code: 'profile_vm_timeout', status: 504 });
}

async function cdpBrowserSession(cdpPort, timeoutMs = 8000) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('Saved browser VM debugger endpoint unavailable');
  const info = await res.json();
  const ws = new URL(String(info?.webSocketDebuggerUrl || ''));
  ws.hostname = '127.0.0.1';
  ws.port = String(cdpPort);
  const sock = new WebSocket(ws.href);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cdp_ws_timeout')), timeoutMs);
    sock.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    sock.addEventListener('error', () => { clearTimeout(timer); reject(new Error('cdp_ws_error')); }, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  sock.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(String(ev.data || ''));
      pending.get(msg.id)?.(msg);
    } catch {}
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('cdp_timeout ' + method)); }, timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) reject(new Error(String(msg.error?.message || 'cdp_error')));
      else resolve(msg.result);
    });
    sock.send(JSON.stringify({ id, method, params }));
  });
  return { call, close: () => { try { sock.close(); } catch {} } };
}

export async function openProfileVmTab(cdpPort, url) {
  const cdp = await cdpBrowserSession(cdpPort);
  try {
    const { targetId } = await cdp.call('Target.createTarget', { url });
    try { await cdp.call('Target.activateTarget', { targetId }); } catch {}
    return targetId;
  } finally {
    cdp.close();
  }
}

// Close a card's tab; the last tab is left open on a blank page so the browser (and its sessions) keeps running.
export async function closeProfileVmTab(cdpPort, targetId) {
  if (!targetId) return;
  const cdp = await cdpBrowserSession(cdpPort, 4000);
  try {
    const { targetInfos } = await cdp.call('Target.getTargets');
    const pages = (targetInfos || []).filter((t) => t.type === 'page');
    if (pages.length > 1) await cdp.call('Target.closeTarget', { targetId });
  } finally {
    cdp.close();
  }
}

async function attachCardDriver({ script, runtime, cdpPort, targetId, socketName, env }) {
  if (!fs.existsSync(script)) return null;
  const stub = path.join(runtime, 'microvm-driver-stub');
  fs.mkdirSync(stub, { recursive: true, mode: 0o700 });
  const driver = spawn(process.execPath, [script, runtime, stub, '--cdp-url', `http://127.0.0.1:${cdpPort}`, '--target-id', targetId], {
    stdio: 'ignore', env,
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(runtime, socketName))) break;
    if (driver.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 35));
  }
  return driver;
}

// The per-card runner for a card shown from the saved browser VM: its own RFB socket onto the VM's screen,
// its own tab, and for sign-in or form cards the same bounded driver sockets as every other card.
export async function runComputerCardProfileSession({
  sessionId,
  runtimeRoot = null,
  stateDir = null,
  env = process.env,
} = {}) {
  if (!SESSION_RE.test(String(sessionId || ''))) throw new Error('Invalid computer card session ID');
  const base = runtimeRoot ? path.resolve(runtimeRoot) : computerRuntimeDir(env);
  const runtime = path.join(base, sessionId);
  const reqPath = path.join(runtime, 'request.json');
  const request = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
  fs.writeFileSync(path.join(runtime, 'pid'), String(process.pid), { mode: 0o600 });
  const workspaceId = String(request.workspace || '');
  const vm = await ensureProfileVm({ workspaceId, runtimeRoot: base, stateDir: stateDir || request.stateDir || null, env });
  const isForm = request.form === true;
  const isAssisted = !isForm && request.assisted === true;
  let pageUrl = 'about:blank';
  if (!isForm && !isAssisted) {
    try {
      const u = new URL(String(request.url || ''));
      if (u.protocol === 'https:' && !u.username && !u.password) pageUrl = u.href;
    } catch {}
  }
  const targetId = await openProfileVmTab(vm.cdpPort, pageUrl);
  const rfbSocketPath = path.join(runtime, 'rfb');
  const rfbProxy = await createRfbUnixProxy(rfbSocketPath, vm.rfbPort);
  let driver = null;
  if (isForm) driver = await attachCardDriver({ script: FORM_CARD_SCRIPT, runtime, cdpPort: vm.cdpPort, targetId, socketName: 'form.sock', env });
  if (isAssisted) driver = await attachCardDriver({ script: SIGN_IN_CARD_SCRIPT, runtime, cdpPort: vm.cdpPort, targetId, socketName: 'sign-in.sock', env });

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try { driver?.kill('SIGTERM'); } catch {}
    try { rfbProxy.close(); } catch {}
    if (isPidAlive(vm.qemuPid)) { try { await closeProfileVmTab(vm.cdpPort, targetId); } catch {} }
    for (const f of ['rfb', 'ready', 'pid', 'form.sock', 'form.pid', 'sign-in.sock', 'sign-in.pid']) {
      try { fs.unlinkSync(path.join(runtime, f)); } catch {}
    }
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => { cleanup().finally(() => process.exit(0)); });
  }

  const updated = {
    ...request,
    backend: 'microvm',
    microvm: {
      qemuPid: vm.qemuPid,
      rfbPort: vm.rfbPort,
      cdpPort: isForm || isAssisted ? vm.cdpPort : null,
      warmClaimed: false,
      profileVm: vm.key,
      persistentProfile: true,
      targetId,
      imageDir: vm.imageDir,
    },
  };
  fs.writeFileSync(reqPath + '.tmp', JSON.stringify(updated), { mode: 0o600 });
  fs.renameSync(reqPath + '.tmp', reqPath);
  fs.writeFileSync(path.join(runtime, 'ready'), '', { mode: 0o600 });

  while (!cleaned) {
    if (fs.existsSync(path.join(runtime, 'closed'))) break;
    if (!isPidAlive(vm.qemuPid) || (driver && driver.exitCode !== null)) {
      try { fs.writeFileSync(path.join(runtime, 'browser-exited'), '', { mode: 0o600 }); } catch {}
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await cleanup();
}

const isDirectMicroVmEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isDirectMicroVmEntry) {
  const [cmd, arg1, runtimeRoot, stateDir] = process.argv.slice(2);
  if (cmd === 'run') {
    runComputerCardMicroVmSession({
      sessionId: arg1,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).catch((err) => {
      process.stderr.write(`computer-card-microvm error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'warm-run') {
    runWarmComputerCardMicroVm({
      warmId: arg1,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).catch((err) => {
      process.stderr.write(`computer-card-microvm warm error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'profile-run') {
    runComputerProfileVm({
      workspaceId: arg1,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).catch((err) => {
      process.stderr.write(`computer-card-microvm saved profile VM error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'attach') {
    runComputerCardProfileSession({
      sessionId: arg1,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).then(() => process.exit(0)).catch((err) => {
      process.stderr.write(`computer-card-microvm attach error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'ensure-open') {
    ensureOpenMicroVmCard({
      sessionId: arg1,
      runtimeRoot: runtimeRoot || null,
      stateDir: stateDir || null,
    }).then(() => process.exit(0)).catch((err) => {
      process.stderr.write(`${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (cmd === 'ensure-warm') {
    console.log(JSON.stringify(ensureWarmComputerMicroVmPool({
      runtimeRoot: arg1 || null,
      stateDir: runtimeRoot || null,
    })));
  } else if (cmd === 'probe') {
    console.log(JSON.stringify(probeComputerMicroVmHost(process.env, arg1 || null, { verifyDigests: true }), null, 2));
  } else {
    process.stderr.write('Usage: computer-card-microvm.mjs <run|warm-run|profile-run|attach|ensure-open|ensure-warm|probe> ...\n');
    process.exit(2);
  }
}
