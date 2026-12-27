/**
 * self-update.mjs — Secure, install-method-aware self-updater for TEHarness CLI.
 *
 * Supports:
 *   - `teharness --update` / `teharness update`
 *   - `--check` (read-only version & install-method check; writes 0 files)
 *   - `--force` (reinstall even when installed version >= latest)
 *   - `--json` (machine-readable output)
 *
 * Security invariants:
 *   - Production download origin is strictly pinned to `https://toolsenabled.ai`.
 *   - `TEHARNESS_UPDATE_BASE_URL` / injected `baseUrl` allows ONLY exact `https://toolsenabled.ai`
 *     or loopback (`127.0.0.1`, `localhost`, `[::1]`) for offline tests; rejects userinfo,
 *     queries, fragments, untrusted hosts, and non-loopback HTTP.
 *   - All HTTP fetches use `redirect: 'error'`, bounded timeouts, and bounded response sizes.
 *   - Version strings must match strict numeric semver (`^\d+\.\d+\.\d+$`).
 *   - Standalone updates verify SHA-256 against `SHA256SUMS.txt` before executing or moving files.
 *   - All subprocess invocations use argv arrays with `shell: false`; temp dirs are cleaned in `finally`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { effectiveUserHomeDir } from './state-migration.mjs';

export const DEFAULT_UPDATE_ORIGIN = 'https://toolsenabled.ai';
export const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const MAX_METADATA_BYTES = 128 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const DEFAULT_METADATA_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const VALID_INSTALL_KINDS = new Set(['git-checkout', 'homebrew', 'npm', 'standalone', 'unknown']);

/** Parse strict numeric semver ("1.2.3" -> [1, 2, 3]), or null if invalid. */
export function parseStrictSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = STRICT_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare two strict semver strings: returns -1, 0, or 1. */
export function compareSemver(a, b) {
  const pa = parseStrictSemver(a);
  const pb = parseStrictSemver(b);
  if (!pa) throw new Error(`Invalid semver version: ${String(a)}`);
  if (!pb) throw new Error(`Invalid semver version: ${String(b)}`);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Validate and normalize the update base URL.
 * Allows strictly `https://toolsenabled.ai` (no userinfo/port/query) or loopback URLs for tests.
 */
export function resolveSafeUpdateBaseUrl(rawUrl) {
  const text = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!text) return DEFAULT_UPDATE_ORIGIN;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw Object.assign(new Error(`Refusing invalid update URL: ${text}`), { code: 'untrusted_update_origin' });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('Refusing update URL with embedded credentials.'), { code: 'untrusted_update_origin' });
  }
  if (parsed.search || parsed.hash) {
    throw Object.assign(new Error('Refusing update URL with query string or fragment.'), { code: 'untrusted_update_origin' });
  }
  const host = parsed.hostname.toLowerCase();
  const isProdOrigin = parsed.protocol === 'https:' && host === 'toolsenabled.ai' && !parsed.port;
  const isLoopback = (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1');
  if (!isProdOrigin && !isLoopback) {
    throw Object.assign(
      new Error(`Refusing untrusted update origin "${parsed.origin}": only ${DEFAULT_UPDATE_ORIGIN} (HTTPS) or loopback test servers are allowed.`),
      { code: 'untrusted_update_origin' },
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath && !/^\/[A-Za-z0-9/_.-]*$/.test(cleanPath)) {
    throw Object.assign(new Error(`Refusing update URL with unsafe path "${cleanPath}".`), { code: 'untrusted_update_origin' });
  }
  return `${parsed.origin}${cleanPath}`;
}

/** Parse a SHA256SUMS.txt file into a Map<basename, lowercaseSha256Hex>. */
export function parseSha256Sums(text) {
  const map = new Map();
  if (typeof text !== 'string') return map;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)$/.exec(line);
    if (!match) continue;
    const hex = match[1].toLowerCase();
    const filename = match[2];
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) continue;
    if (!map.has(filename)) map.set(filename, hex);
  }
  return map;
}

/** Verify a Buffer's SHA-256 digest against an expected 64-char hex string using timingSafeEqual. */
export function verifySha256Hex(buffer, expectedHex) {
  const expected = typeof expectedHex === 'string' ? expectedHex.trim().toLowerCase() : '';
  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  if (!SHA256_HEX_RE.test(expected)) {
    return { ok: false, actual, expected };
  }
  const ok = crypto.timingSafeEqual(Buffer.from(actual, 'ascii'), Buffer.from(expected, 'ascii'));
  return { ok, actual, expected };
}

/** Map Node platform/arch (plus optional Rosetta detection) to TEHarness standalone target name. */
export function platformArchiveTarget({ platform = process.platform, arch = process.arch, isRosetta = false } = {}) {
  if (platform === 'darwin') {
    if (arch === 'arm64' || (arch === 'x64' && isRosetta)) return 'macos-arm64';
    if (arch === 'x64') return 'macos-x64';
    return null;
  }
  if (platform === 'linux') {
    return arch === 'x64' ? 'linux-x64' : null;
  }
  if (platform === 'win32') {
    return arch === 'x64' ? 'windows-x64' : null;
  }
  return null;
}

function detectRosettaSync(platform, arch, execImpl) {
  if (platform !== 'darwin' || arch !== 'x64') return false;
  try {
    const res = execImpl('sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8', shell: false, timeout: 2000 });
    return res?.status === 0 && String(res.stdout || '').trim() === '1';
  } catch {
    return false;
  }
}

function normalizePosixPath(p, platform) {
  const replaced = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? replaced.toLowerCase() : replaced;
}

function isPathInside(childPath, parentPath, platform) {
  const child = normalizePosixPath(childPath, platform);
  const parent = normalizePosixPath(parentPath, platform);
  if (!child || !parent) return false;
  return child === parent || child.startsWith(`${parent}/`);
}

function npmInstallCommand(platform, version) {
  const args = ['install', '-g', `@toolsenabled/teharness@${version}`];
  return platform === 'win32'
    ? ['cmd.exe', '/d', '/s', '/c', 'npm.cmd', ...args]
    : ['npm', ...args];
}

function safeRealpath(targetPath, fsImpl) {
  try {
    return fsImpl.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Detect how TEHarness was installed (`git-checkout`, `homebrew`, `standalone`, `npm`, or `unknown`).
 * Order is intentional: Homebrew installs the standalone layout inside Cellar/libexec, so Homebrew
 * must be checked before standalone.
 */
export function detectInstallKind({
  packageRoot,
  env = process.env,
  fsImpl = fs,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const realRoot = safeRealpath(packageRoot || process.cwd(), fsImpl);
  const normRoot = normalizePosixPath(realRoot, platform);
  const explicitKind = typeof env?.TEHARNESS_INSTALL_KIND === 'string'
    ? env.TEHARNESS_INSTALL_KIND.trim().toLowerCase()
    : '';

  const buildHomebrew = () => ({
    kind: 'homebrew',
    packageRoot: realRoot,
    command: ['brew', 'upgrade', 'toolsenabled/tap/teharness'],
  });
  const buildNpm = () => ({
    kind: 'npm',
    packageRoot: realRoot,
    command: npmInstallCommand(platform, 'latest'),
  });
  const buildStandalone = (bundleRoot) => {
    const parentOfBundle = path.dirname(bundleRoot);
    let installPrefix;
    if (platform === 'win32') {
      installPrefix = env?.TEHARNESS_PREFIX || bundleRoot;
    } else if (env?.TEHARNESS_PREFIX) {
      installPrefix = env.TEHARNESS_PREFIX;
    } else if (path.basename(bundleRoot) === 'teharness' && path.basename(parentOfBundle) === 'lib') {
      installPrefix = path.dirname(parentOfBundle);
    } else {
      installPrefix = path.join(effectiveUserHomeDir(env), '.local');
    }
    const realExec = execPath ? safeRealpath(execPath, fsImpl) : '';
    const runningFromLockedExe = platform === 'win32' && Boolean(realExec && isPathInside(realExec, bundleRoot, platform));
    return {
      kind: 'standalone',
      packageRoot: realRoot,
      bundleRoot,
      installPrefix,
      runningFromLockedExe,
    };
  };

  if (explicitKind && VALID_INSTALL_KINDS.has(explicitKind)) {
    if (explicitKind === 'git-checkout') return { kind: 'git-checkout', packageRoot: realRoot };
    if (explicitKind === 'homebrew') return buildHomebrew();
    if (explicitKind === 'npm') return buildNpm();
    if (explicitKind === 'standalone') {
      const bundleRoot = path.basename(realRoot) === 'app' ? path.dirname(realRoot) : realRoot;
      return buildStandalone(bundleRoot);
    }
    return { kind: 'unknown', packageRoot: realRoot };
  }

  // 1. Dev git checkout: never clobber a local clone.
  if (fsImpl.existsSync(path.join(realRoot, '.git'))) {
    return { kind: 'git-checkout', packageRoot: realRoot };
  }

  // 2. Homebrew (macOS arm64 / Intel / Linuxbrew / custom HOMEBREW_PREFIX).
  const rawBrewPrefixes = ['/opt/homebrew', '/usr/local/Cellar'];
  if (typeof env?.HOMEBREW_PREFIX === 'string' && env.HOMEBREW_PREFIX.trim()) {
    const customPrefix = env.HOMEBREW_PREFIX.trim();
    const normCustom = normalizePosixPath(customPrefix, platform);
    if (normCustom && normCustom !== '/' && path.isAbsolute(customPrefix)) {
      rawBrewPrefixes.push(customPrefix);
    }
  }
  const brewPrefixes = [];
  for (const prefix of rawBrewPrefixes) {
    brewPrefixes.push(prefix);
    const realPrefix = safeRealpath(prefix, fsImpl);
    if (realPrefix && realPrefix !== prefix) brewPrefixes.push(realPrefix);
  }
  const isLinuxbrew = /(?:^|\/)\.linuxbrew\/Cellar\//.test(normRoot);
  if (isLinuxbrew || brewPrefixes.some((prefix) => isPathInside(realRoot, prefix, platform))) {
    return buildHomebrew();
  }

  // 3. Standalone bundle (`<prefix>/lib/teharness/app` on macOS/Linux, `<prefix>/app` on Windows).
  const bundleRoot = path.basename(realRoot) === 'app' ? path.dirname(realRoot) : realRoot;
  const hasPosixRuntime = fsImpl.existsSync(path.join(bundleRoot, 'runtime', 'bin', 'node'));
  const hasWinRuntime = fsImpl.existsSync(path.join(bundleRoot, 'runtime', 'node.exe'))
    || fsImpl.existsSync(path.join(bundleRoot, 'TEHarness.exe'));
  const hasManifest = fsImpl.existsSync(path.join(bundleRoot, 'release-manifest.json'));
  const hasStandaloneBin = fsImpl.existsSync(path.join(bundleRoot, 'bin', 'teharness'));
  if (hasPosixRuntime || hasWinRuntime || (hasManifest && hasStandaloneBin)) {
    return buildStandalone(bundleRoot);
  }

  // 4. npm global install (`.../node_modules/@toolsenabled/teharness`).
  if (/(?:^|\/)node_modules\/@toolsenabled\/teharness(?:\/|$)/i.test(normRoot)) {
    return buildNpm();
  }

  return { kind: 'unknown', packageRoot: realRoot };
}

async function readBoundedBuffer(res, maxBytes, label) {
  const contentLength = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${label} exceeded maximum allowed size (${maxBytes} bytes).`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`${label} exceeded maximum allowed size (${maxBytes} bytes).`);
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, total);
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error(`${label} exceeded maximum allowed size (${maxBytes} bytes).`);
  }
  return Buffer.from(ab);
}

async function safeFetchBuffer(url, { fetchImpl = fetch, timeoutMs = DEFAULT_METADATA_TIMEOUT_MS, maxBytes = MAX_METADATA_BYTES, accept, label = url } = {}) {
  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'user-agent': 'teharness-self-update',
      ...(accept ? { accept } : {}),
    },
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} fetching ${label}`);
    err.status = res.status;
    throw err;
  }
  const buffer = await readBoundedBuffer(res, maxBytes, label);
  return { status: res.status, buffer };
}

/**
 * Fetch the latest published TEHarness version from `latest.json` (strictly pinned origin),
 * with a same-origin fallback to parsing `VERSION` from `/install.sh` when `latest.json` is 404.
 */
export async function fetchLatestRelease({
  baseUrl,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
} = {}) {
  const safeBase = resolveSafeUpdateBaseUrl(baseUrl);
  const latestUrl = `${safeBase}/download/teharness/latest.json`;
  try {
    const { buffer } = await safeFetchBuffer(latestUrl, {
      fetchImpl,
      timeoutMs,
      maxBytes: MAX_METADATA_BYTES,
      accept: 'application/json',
      label: 'latest.json',
    });
    const parsed = JSON.parse(buffer.toString('utf8'));
    const rawVersion = typeof parsed?.version === 'string'
      ? parsed.version
      : (typeof parsed?.latest === 'string' ? parsed.latest : '');
    if (!parseStrictSemver(rawVersion)) {
      throw new Error(`Invalid version in latest.json: ${JSON.stringify(rawVersion)}`);
    }
    return { version: rawVersion.trim(), source: 'latest.json', url: latestUrl, baseUrl: safeBase };
  } catch (err) {
    if (err?.status !== 404) throw err;
  }

  // Fallback for servers that publish /install.sh before adding /download/teharness/latest.json.
  const installShUrl = `${safeBase}/install.sh`;
  const { buffer } = await safeFetchBuffer(installShUrl, {
    fetchImpl,
    timeoutMs,
    maxBytes: MAX_METADATA_BYTES,
    accept: 'text/plain',
    label: 'install.sh',
  });
  const text = buffer.toString('utf8');
  const match = /^VERSION="\$\{TEHARNESS_VERSION:-([0-9]+\.[0-9]+\.[0-9]+)\}"/m.exec(text);
  if (!match || !parseStrictSemver(match[1])) {
    throw new Error('Could not determine latest TEHarness version from install.sh.');
  }
  return { version: match[1], source: 'install.sh', url: installShUrl, baseUrl: safeBase };
}

function defaultExec(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: false,
    stdio: opts.stdio || 'pipe',
    env: opts.env,
    timeout: opts.timeout,
  });
}

async function downloadFirstAvailable(urls, opts) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await safeFetchBuffer(url, opts);
      return { url, buffer: res.buffer };
    } catch (err) {
      lastErr = err;
      if (err?.status !== 404) throw err;
    }
  }
  throw lastErr || new Error(`Failed to download ${opts.label || 'artifact'}`);
}

async function runVerifiedStandaloneUpdate({
  latestVersion,
  safeBase,
  installInfo,
  env,
  fsImpl,
  platform,
  arch,
  isRosetta,
  fetchImpl,
  execImpl,
  timeoutMs,
  downloadTimeoutMs,
  tmpRoot,
  quiet = false,
}) {
  const versionBase = `${safeBase}/download/teharness/${latestVersion}`;
  const sumsUrl = `${versionBase}/SHA256SUMS.txt`;
  const { buffer: sumsBuf } = await safeFetchBuffer(sumsUrl, {
    fetchImpl,
    timeoutMs,
    maxBytes: MAX_METADATA_BYTES,
    accept: 'text/plain',
    label: 'SHA256SUMS.txt',
  });
  const sums = parseSha256Sums(sumsBuf.toString('utf8'));
  if (sums.size === 0) {
    throw Object.assign(new Error('Refusing update: SHA256SUMS.txt contained no valid SHA-256 entries.'), { code: 'sha256_missing' });
  }

  const tmpDir = fsImpl.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'teharness-update-'));
  if (platform !== 'win32') {
    try { fsImpl.chmodSync(tmpDir, 0o700); } catch {}
  }

  try {
    if (platform === 'win32') {
      const ps1Expected = sums.get('install.ps1');
      if (ps1Expected) {
        const { buffer: ps1Buf } = await downloadFirstAvailable(
          [`${versionBase}/install.ps1`, `${safeBase}/install.ps1`],
          { fetchImpl, timeoutMs, maxBytes: MAX_METADATA_BYTES, label: 'install.ps1' },
        );
        const check = verifySha256Hex(ps1Buf, ps1Expected);
        if (!check.ok) {
          throw Object.assign(
            new Error(`Refusing update: SHA-256 mismatch for install.ps1 (expected ${check.expected}, got ${check.actual}).`),
            { code: 'sha256_mismatch' },
          );
        }
        if (installInfo.runningFromLockedExe) {
          return {
            ok: true,
            action: 'manual-handoff',
            verifiedSha256: check.actual,
            verifiedFile: 'install.ps1',
            command: `powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:TEHARNESS_VERSION='${latestVersion}'; irm ${safeBase}/install.ps1 | iex"`,
            message: `Verified TEHarness v${latestVersion} (install.ps1 SHA-256 OK). Close TEHarness.exe and run the PowerShell command to complete the Windows update.`,
          };
        }
        const tmpPs1 = path.join(tmpDir, 'install.ps1');
        fsImpl.writeFileSync(tmpPs1, ps1Buf);
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1, '-Version', latestVersion, '-Prefix', installInfo.installPrefix];
        const res = execImpl('powershell.exe', args, {
          shell: false,
          stdio: quiet ? 'pipe' : 'inherit',
          env: {
            ...env,
            TEHARNESS_VERSION: latestVersion,
            TEHARNESS_PREFIX: installInfo.installPrefix,
            TEHARNESS_INSTALL_DIR: installInfo.installPrefix,
            TEHARNESS_DOWNLOAD_BASE: versionBase,
          },
        });
        if (res?.error) throw res.error;
        if (res?.status !== 0) {
          throw new Error(`Windows installer exited with code ${res?.status ?? 1}.`);
        }
        return {
          ok: true,
          action: 'updated',
          verifiedSha256: check.actual,
          verifiedFile: 'install.ps1',
          command: ['powershell.exe', ...args],
          message: `Updated TEHarness to v${latestVersion} via verified install.ps1.`,
        };
      }

      const zipName = `TEHarness-${latestVersion}-windows-x64.zip`;
      const zipExpected = sums.get(zipName);
      if (!zipExpected) {
        throw Object.assign(
          new Error(`Refusing update: neither install.ps1 nor ${zipName} was listed in SHA256SUMS.txt.`),
          { code: 'sha256_missing' },
        );
      }
      return {
        ok: true,
        action: 'manual-handoff',
        verifiedSha256: zipExpected,
        verifiedFile: zipName,
        command: `powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:TEHARNESS_VERSION='${latestVersion}'; irm ${safeBase}/install.ps1 | iex"`,
        message: `TEHarness v${latestVersion} is ready (${zipName} listed in SHA256SUMS.txt). Because Windows locks running executables, run the PowerShell command above to finish updating.`,
      };
    }

    // POSIX (macOS / Linux):
    // Mode 1: When SHA256SUMS.txt pins install.sh, verify install.sh SHA-256 strictly before executing bash.
    const shExpected = sums.get('install.sh');
    if (shExpected) {
      const { buffer: shBuf } = await downloadFirstAvailable(
        [`${versionBase}/install.sh`, `${safeBase}/install.sh`],
        { fetchImpl, timeoutMs, maxBytes: MAX_METADATA_BYTES, label: 'install.sh' },
      );
      const check = verifySha256Hex(shBuf, shExpected);
      if (!check.ok) {
        throw Object.assign(
          new Error(`Refusing update: SHA-256 mismatch for install.sh (expected ${check.expected}, got ${check.actual}).`),
          { code: 'sha256_mismatch' },
        );
      }
      const tmpSh = path.join(tmpDir, 'install.sh');
      fsImpl.writeFileSync(tmpSh, shBuf, { mode: 0o700 });
      const args = [tmpSh, '--version', latestVersion, '--prefix', installInfo.installPrefix];
      const res = execImpl('bash', args, {
        shell: false,
        stdio: quiet ? 'pipe' : 'inherit',
        env: {
          ...env,
          TEHARNESS_VERSION: latestVersion,
          TEHARNESS_PREFIX: installInfo.installPrefix,
          TEHARNESS_INSTALL_DIR: installInfo.installPrefix,
          TEHARNESS_DOWNLOAD_BASE: versionBase,
        },
      });
      if (res?.error) throw res.error;
      if (res?.status !== 0) {
        throw new Error(`Standalone installer exited with code ${res?.status ?? 1}.`);
      }
      return {
        ok: true,
        action: 'updated',
        verifiedSha256: check.actual,
        verifiedFile: 'install.sh',
        command: ['bash', ...args],
        message: `Updated TEHarness to v${latestVersion} in ${installInfo.installPrefix}.`,
      };
    }

    // Mode 2: Verify the platform release archive directly against SHA256SUMS.txt and atomically swap it
    // (matches packaging/install.sh without executing any unverified remote script).
    const rosetta = typeof isRosetta === 'boolean' ? isRosetta : detectRosettaSync(platform, arch, execImpl);
    const target = platformArchiveTarget({ platform, arch, isRosetta: rosetta });
    if (!target) {
      throw new Error(`No standalone archive available for ${platform}/${arch}. Try: npm install -g @toolsenabled/teharness@latest`);
    }
    const archiveName = `TEHarness-${latestVersion}-${target}.tar.gz`;
    const stem = `TEHarness-${latestVersion}-${target}`;
    const expectedHex = sums.get(archiveName);
    if (!expectedHex) {
      throw Object.assign(
        new Error(`Refusing update: ${archiveName} is not listed in SHA256SUMS.txt.`),
        { code: 'sha256_missing' },
      );
    }
    const { buffer: archiveBuf } = await safeFetchBuffer(`${versionBase}/${archiveName}`, {
      fetchImpl,
      timeoutMs: downloadTimeoutMs,
      maxBytes: MAX_ARCHIVE_BYTES,
      label: archiveName,
    });
    const check = verifySha256Hex(archiveBuf, expectedHex);
    if (!check.ok) {
      throw Object.assign(
        new Error(`Refusing update: SHA-256 mismatch for ${archiveName} (expected ${check.expected}, got ${check.actual}).`),
        { code: 'sha256_mismatch' },
      );
    }

    const archivePath = path.join(tmpDir, archiveName);
    fsImpl.writeFileSync(archivePath, archiveBuf, { mode: 0o600 });

    const libDir = path.join(installInfo.installPrefix, 'lib');
    const binDir = path.join(installInfo.installPrefix, 'bin');
    fsImpl.mkdirSync(libDir, { recursive: true });
    fsImpl.mkdirSync(binDir, { recursive: true });

    const stageDir = path.join(libDir, `.teharness-stage.${process.pid}.${Date.now()}`);
    const destDir = path.join(libDir, 'teharness');
    const backupDir = path.join(libDir, `.teharness-prev.${process.pid}.${Date.now()}`);
    fsImpl.mkdirSync(stageDir, { recursive: true });

    try {
      const tarRes = execImpl('tar', ['-xzf', archivePath, '-C', stageDir], { shell: false });
      if (tarRes?.error) throw tarRes.error;
      if (tarRes?.status !== 0) {
        throw new Error(`Failed to extract ${archiveName} (tar exited with code ${tarRes?.status ?? 1}).`);
      }
      const extractedRoot = path.join(stageDir, stem);
      let extractedStat = null;
      try { extractedStat = fsImpl.lstatSync(extractedRoot); } catch {}
      if (!extractedStat || !extractedStat.isDirectory() || extractedStat.isSymbolicLink()
        || !fsImpl.existsSync(path.join(extractedRoot, 'bin', 'teharness'))
        || !fsImpl.existsSync(path.join(extractedRoot, 'runtime', 'bin', 'node'))) {
        throw new Error(`Extracted ${archiveName} is missing expected bin/teharness or runtime/bin/node.`);
      }
      const hadExisting = fsImpl.existsSync(destDir);
      if (hadExisting) fsImpl.renameSync(destDir, backupDir);
      try {
        fsImpl.renameSync(extractedRoot, destDir);
      } catch (swapErr) {
        if (hadExisting && fsImpl.existsSync(backupDir) && !fsImpl.existsSync(destDir)) {
          try { fsImpl.renameSync(backupDir, destDir); } catch {}
        }
        throw swapErr;
      }
      if (hadExisting) {
        fsImpl.rmSync(backupDir, { recursive: true, force: true });
      }
      const binLink = path.join(binDir, 'teharness');
      try { fsImpl.unlinkSync(binLink); } catch {}
      fsImpl.symlinkSync(path.join(destDir, 'bin', 'teharness'), binLink);
    } finally {
      fsImpl.rmSync(stageDir, { recursive: true, force: true });
    }

    return {
      ok: true,
      action: 'updated',
      verifiedSha256: check.actual,
      verifiedFile: archiveName,
      target,
      installPrefix: installInfo.installPrefix,
      message: `Updated TEHarness to v${latestVersion} (${target}, verified SHA-256) in ${installInfo.installPrefix}.`,
    };
  } finally {
    fsImpl.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Run the end-to-end TEHarness self-update workflow.
 * All I/O dependencies are injectable for deterministic offline testing.
 */
export async function runSelfUpdate({
  currentVersion,
  packageRoot,
  check = false,
  force = false,
  baseUrl = undefined,
  env = process.env,
  fsImpl = fs,
  platform = process.platform,
  arch = process.arch,
  isRosetta = undefined,
  execPath = process.execPath,
  fetchImpl = fetch,
  execImpl = defaultExec,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  tmpRoot = undefined,
  quiet = false,
} = {}) {
  const installed = typeof currentVersion === 'string' ? currentVersion.trim() : '';
  if (!parseStrictSemver(installed)) {
    throw new Error(`Invalid installed TEHarness version: ${String(currentVersion)}`);
  }

  const installInfo = detectInstallKind({ packageRoot, env, fsImpl, platform, execPath });
  const rawBaseUrl = baseUrl !== undefined ? baseUrl : env?.TEHARNESS_UPDATE_BASE_URL;
  const safeBase = resolveSafeUpdateBaseUrl(rawBaseUrl);

  // Refuse to clobber a local git checkout immediately (even offline) unless --check was requested.
  if (installInfo.kind === 'git-checkout' && !check) {
    return {
      ok: true,
      action: 'git-checkout',
      currentVersion: installed,
      latestVersion: null,
      updateAvailable: false,
      installKind: 'git-checkout',
      message: 'Running from a git checkout — update with git pull.',
    };
  }

  const release = await fetchLatestRelease({ baseUrl: safeBase, fetchImpl, timeoutMs });
  const cmp = compareSemver(installed, release.version);
  const updateAvailable = cmp < 0;

  if (check) {
    return {
      ok: true,
      action: updateAvailable ? 'update-available' : 'up-to-date',
      currentVersion: installed,
      latestVersion: release.version,
      latestSource: release.source,
      updateAvailable,
      installKind: installInfo.kind,
      message: updateAvailable
        ? `Update available: TEHarness v${installed} -> v${release.version} (install method: ${installInfo.kind}). Run \`teharness update\` to install.`
        : `TEHarness v${installed} is already up to date (latest: v${release.version}, install method: ${installInfo.kind}).`,
    };
  }

  if (!updateAvailable && !force) {
    return {
      ok: true,
      action: 'up-to-date',
      currentVersion: installed,
      latestVersion: release.version,
      latestSource: release.source,
      updateAvailable: false,
      installKind: installInfo.kind,
      message: `TEHarness v${installed} is already up to date.`,
    };
  }

  if (installInfo.kind === 'homebrew' || installInfo.kind === 'npm') {
    // The registry's latest tag can lag the validated release feed.
    const [cmd, ...args] = installInfo.kind === 'npm'
      ? npmInstallCommand(platform, release.version)
      : installInfo.command;
    const res = execImpl(cmd, args, { shell: false, stdio: quiet ? 'pipe' : 'inherit', env });
    if (res?.error) throw res.error;
    if (res?.status !== 0) {
      throw new Error(`Update command \`${[cmd, ...args].join(' ')}\` failed with exit code ${res?.status ?? 1}.`);
    }
    return {
      ok: true,
      action: 'updated',
      currentVersion: installed,
      latestVersion: release.version,
      updateAvailable,
      forced: Boolean(force && !updateAvailable),
      installKind: installInfo.kind,
      command: [cmd, ...args],
      message: `Updated TEHarness to v${release.version} via ${installInfo.kind}.`,
    };
  }

  if (installInfo.kind === 'standalone') {
    const res = await runVerifiedStandaloneUpdate({
      latestVersion: release.version,
      safeBase,
      installInfo,
      env,
      fsImpl,
      platform,
      arch,
      isRosetta,
      fetchImpl,
      execImpl,
      timeoutMs,
      downloadTimeoutMs,
      tmpRoot,
      quiet,
    });
    return {
      ...res,
      currentVersion: installed,
      latestVersion: release.version,
      updateAvailable,
      forced: Boolean(force && !updateAvailable),
      installKind: 'standalone',
    };
  }

  return {
    ok: false,
    action: 'unknown-install',
    currentVersion: installed,
    latestVersion: release.version,
    updateAvailable,
    installKind: 'unknown',
    message: `TEHarness v${release.version} is available, but the current install method could not be detected automatically (${installInfo.packageRoot}). Update via:\n  Homebrew:   brew upgrade toolsenabled/tap/teharness\n  npm:        npm install -g @toolsenabled/teharness@latest\n  Standalone: curl -fsSL ${DEFAULT_UPDATE_ORIGIN}/install.sh | sh`,
  };
}

export function formatSelfUpdateOutput(result, { json = false } = {}) {
  if (json) return JSON.stringify(result, null, 2);
  if (result?.action === 'manual-handoff' && result?.command) {
    return `${result.message}\n  ${result.command}`;
  }
  return String(result?.message || '');
}

export const UPDATE_CHECK_CACHE_FILE = 'update-check.json';
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BACKGROUND_CHECK_TIMEOUT_MS = 3500;

function isTruthyEnvFlag(value) {
  return /^(?:1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/**
 * Determine whether automatic background update checks should be skipped.
 * Always respects `TEHARNESS_NO_UPDATE_CHECK=1` and `TEHARNESS_OFFLINE=1`.
 * Skips live external network checks in offline/test/preview modes unless an explicit
 * `TEHARNESS_UPDATE_BASE_URL` test server override is provided.
 */
export function isUpdateCheckDisabled(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  if (isTruthyEnvFlag(env.TEHARNESS_NO_UPDATE_CHECK)) return true;
  if (isTruthyEnvFlag(env.TEHARNESS_OFFLINE)) return true;
  const hasExplicitBase = Boolean(String(env.TEHARNESS_UPDATE_BASE_URL || '').trim());
  if (!hasExplicitBase) {
    if (String(env.NODE_ENV || '').trim().toLowerCase() === 'test') return true;
    if (isTruthyEnvFlag(env.TEHARNESS_TEST)) return true;
    if (String(env.NODE_TEST_CONTEXT || '').trim()) return true;
    if (isTruthyEnvFlag(env.CI)) return true;
    if (String(env.TEHARNESS_EXEC_MODE || '').trim().toLowerCase() === 'preview') return true;
  }
  return false;
}

export function updateCheckCachePath(stateDir) {
  return path.join(stateDir, UPDATE_CHECK_CACHE_FILE);
}

export function formatUpdateBannerNotice(info) {
  const latest = typeof info?.latestVersion === 'string' ? info.latestVersion.trim() : '';
  if (!info?.updateAvailable || !parseStrictSemver(latest)) return null;
  return `Update v${latest} available — run teharness update`;
}

export function readUpdateCheckCache({
  stateDir,
  currentVersion,
  now = Date.now(),
  ttlMs = UPDATE_CHECK_TTL_MS,
  fsImpl = fs,
} = {}) {
  if (!stateDir || typeof stateDir !== 'string') return null;
  try {
    const filePath = updateCheckCachePath(stateDir);
    if (!fsImpl.existsSync(filePath)) return null;
    const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const latestVersion = typeof parsed.latestVersion === 'string' ? parsed.latestVersion.trim() : '';
    const checkedAt = Number(parsed.checkedAt);
    if (!parseStrictSemver(latestVersion) || !Number.isFinite(checkedAt)) return null;
    const age = Number.isFinite(now) ? (now - checkedAt) : Infinity;
    const fresh = age >= 0 && age < ttlMs;
    const installed = typeof currentVersion === 'string' ? currentVersion.trim() : '';
    const updateAvailable = Boolean(parseStrictSemver(installed) && compareSemver(installed, latestVersion) < 0);
    return {
      checkedAt,
      latestVersion,
      currentVersion: installed || null,
      updateAvailable,
      fresh,
      source: 'cache',
      notice: formatUpdateBannerNotice({ updateAvailable, latestVersion }),
    };
  } catch {
    return null;
  }
}

export function writeUpdateCheckCache({
  stateDir,
  latestVersion,
  checkedAt = Date.now(),
  fsImpl = fs,
} = {}) {
  if (!stateDir || typeof stateDir !== 'string') return false;
  const cleanVersion = typeof latestVersion === 'string' ? latestVersion.trim() : '';
  if (!parseStrictSemver(cleanVersion) || !Number.isFinite(checkedAt)) return false;
  try {
    fsImpl.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const filePath = updateCheckCachePath(stateDir);
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify({ checkedAt, latestVersion: cleanVersion }, null, 2) + '\n';
    fsImpl.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fsImpl.renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Non-blocking 24h-cached background update check against `https://toolsenabled.ai/download/teharness/latest.json`.
 * Never throws, never mutates the install, and performs zero network requests when disabled or cache is fresh.
 */
export async function checkForUpdateCached({
  currentVersion,
  stateDir,
  env = process.env,
  baseUrl,
  fetchImpl = fetch,
  fsImpl = fs,
  now = () => Date.now(),
  ttlMs = UPDATE_CHECK_TTL_MS,
  timeoutMs = DEFAULT_BACKGROUND_CHECK_TIMEOUT_MS,
  force = false,
} = {}) {
  const installed = typeof currentVersion === 'string' ? currentVersion.trim() : '';
  if (!parseStrictSemver(installed)) {
    return {
      ok: false,
      skipped: true,
      reason: 'invalid_version',
      currentVersion: installed || null,
      latestVersion: null,
      updateAvailable: false,
      fromCache: false,
      checkedAt: null,
      notice: null,
    };
  }

  if (isUpdateCheckDisabled(env)) {
    return {
      ok: true,
      skipped: true,
      reason: 'disabled',
      currentVersion: installed,
      latestVersion: null,
      updateAvailable: false,
      fromCache: false,
      checkedAt: null,
      notice: null,
    };
  }

  const currentNow = Number(now());
  const cached = readUpdateCheckCache({
    stateDir,
    currentVersion: installed,
    now: currentNow,
    ttlMs,
    fsImpl,
  });
  if (!force && cached?.fresh) {
    return {
      ok: true,
      skipped: false,
      currentVersion: installed,
      latestVersion: cached.latestVersion,
      updateAvailable: cached.updateAvailable,
      fromCache: true,
      checkedAt: cached.checkedAt,
      notice: cached.notice,
    };
  }

  try {
    const rawBaseUrl = baseUrl !== undefined ? baseUrl : env?.TEHARNESS_UPDATE_BASE_URL;
    const safeBase = resolveSafeUpdateBaseUrl(rawBaseUrl);
    const release = await fetchLatestRelease({ baseUrl: safeBase, fetchImpl, timeoutMs });
    const checkedAt = Number(now());
    writeUpdateCheckCache({ stateDir, latestVersion: release.version, checkedAt, fsImpl });
    const updateAvailable = compareSemver(installed, release.version) < 0;
    return {
      ok: true,
      skipped: false,
      currentVersion: installed,
      latestVersion: release.version,
      latestSource: release.source,
      updateAvailable,
      fromCache: false,
      checkedAt,
      notice: formatUpdateBannerNotice({ updateAvailable, latestVersion: release.version }),
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      error: err?.code || err?.message || 'check_failed',
      currentVersion: installed,
      latestVersion: cached?.latestVersion || null,
      updateAvailable: Boolean(cached?.updateAvailable),
      fromCache: Boolean(cached),
      checkedAt: cached?.checkedAt || null,
      notice: cached ? cached.notice : null,
    };
  }
}
