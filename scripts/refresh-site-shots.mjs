#!/usr/bin/env node
/**
 * refresh-site-shots.mjs — Automated, zero-spend, D74-clean website screenshot
 * capture and manifest verification for TEHarness.
 *
 * Captures 5 real screenshots from the current TEHarness build on an isolated
 * ephemeral localhost server (never touching live user state or running ports):
 *   1. gui-dark.png   — 1440x900 GUI in Obsidian Dark mode (expanded tool trace)
 *   2. gui-light.png  — 1440x900 GUI in Porcelain Light mode (expanded tool trace)
 *   3. tui-dark.png   — 144x40 Terminal UI in Obsidian Dark mode (rendered at 2x, like the GUI shots)
 *   4. tui-light.png  — 144x40 Terminal UI in Porcelain Light mode
 *   5. tui-hero.png   — 144x40 Terminal UI Collective Field Hero
 *
 * Usage:
 *   node scripts/refresh-site-shots.mjs [--out <dir>] [--also <dir>]...
 *   node scripts/refresh-site-shots.mjs --check-only [--out <dir>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RESTART_NOTE, RESTART_STATUS } from '../server/lib/restart-recovery.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DEFAULT_OUT_DIR = path.join(ROOT_DIR, 'site-preview', 'assets', 'shots');
export const MANIFEST_FILENAME = 'shots-manifest.json';
export const MAX_SHOT_BYTES = 2 * 1024 * 1024; // 2 MiB release budget per image

export const SHOT_SPECS = Object.freeze([
  { key: 'guiDark', file: 'gui-dark.png', kind: 'gui', theme: 'dark' },
  { key: 'guiLight', file: 'gui-light.png', kind: 'gui', theme: 'light' },
  { key: 'tuiDark', file: 'tui-dark.png', kind: 'tui', view: 'leads', theme: 'dark' },
  { key: 'tuiLight', file: 'tui-light.png', kind: 'tui', view: 'leads', theme: 'light' },
  { key: 'tuiHero', file: 'tui-hero.png', kind: 'tui', view: 'hero', theme: 'dark' },
]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const UI_BUILD_HASH_FILES = [
  'web/index.html',
  'web/app.css',
  'web/app.js',
  'web/collective-field.js',
  'web/state-stream.js',
  'tui/teharness-tui.mjs',
  'package.json',
];

export function readPackageVersion(rootDir = ROOT_DIR) {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg || typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error(`Invalid package.json version at ${pkgPath}`);
  }
  return pkg.version.trim();
}

export function computeBuildUiId(rootDir = ROOT_DIR) {
  const hash = crypto.createHash('sha256');
  for (const rel of UI_BUILD_HASH_FILES) {
    const abs = path.join(rootDir, rel);
    hash.update(rel);
    hash.update('\0');
    if (fs.existsSync(abs)) {
      hash.update(fs.readFileSync(abs));
    }
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

export function parsePngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    return { valid: false, error: 'Buffer shorter than 24-byte PNG header' };
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { valid: false, error: 'Missing PNG magic signature' };
  }
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    return { valid: false, error: `Expected IHDR chunk at offset 12, found "${chunkType}"` };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { valid: false, error: `Invalid PNG dimensions ${width}x${height}` };
  }
  return { valid: true, width, height };
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function verifyShotsDir(outDir, { rootDir = ROOT_DIR, expectedVersion = null } = {}) {
  const errors = [];
  const resolvedDir = path.resolve(outDir);
  const pkgVersion = expectedVersion || readPackageVersion(rootDir);
  const manifestPath = path.join(resolvedDir, MANIFEST_FILENAME);

  if (!fs.existsSync(resolvedDir)) {
    return { ok: false, errors: [`Shots directory does not exist: ${resolvedDir}`], manifest: null };
  }
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, errors: [`Missing manifest file: ${manifestPath}`], manifest: null };
  }

  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`Invalid JSON in ${MANIFEST_FILENAME}: ${err.message}`], manifest: null };
  }

  if (!manifest || typeof manifest !== 'object') {
    errors.push(`${MANIFEST_FILENAME} must contain a JSON object`);
  } else {
    if (manifest.version !== pkgVersion) {
      errors.push(`Manifest version mismatch: manifest has "${manifest.version}", package.json has "${pkgVersion}"`);
    }
    if (typeof manifest.uiBuildId !== 'string' || manifest.uiBuildId.trim().length < 6) {
      errors.push('Manifest uiBuildId must be a non-empty hash string');
    }
    if (typeof manifest.capturedAt !== 'string' || Number.isNaN(Date.parse(manifest.capturedAt))) {
      errors.push('Manifest capturedAt must be a valid ISO-8601 timestamp');
    }
    if (manifest.source !== 'teharness-current-build') {
      errors.push(`Manifest source must be "teharness-current-build", found "${manifest.source}"`);
    }
    if (!manifest.shots || typeof manifest.shots !== 'object') {
      errors.push('Manifest missing "shots" object');
    } else {
      for (const spec of SHOT_SPECS) {
        const entry = manifest.shots[spec.key];
        if (!entry || typeof entry !== 'object') {
          errors.push(`Manifest missing shots.${spec.key}`);
          continue;
        }
        if (entry.file !== spec.file) {
          errors.push(`shots.${spec.key}.file must be "${spec.file}", found "${entry.file}"`);
        }
        const imgPath = path.join(resolvedDir, spec.file);
        if (!fs.existsSync(imgPath)) {
          errors.push(`Missing screenshot file: ${spec.file}`);
          continue;
        }
        const buf = fs.readFileSync(imgPath);
        if (buf.length === 0) {
          errors.push(`Screenshot file is empty: ${spec.file}`);
          continue;
        }
        if (buf.length > MAX_SHOT_BYTES) {
          errors.push(`Screenshot exceeds 2 MiB budget (${buf.length} bytes): ${spec.file}`);
        }
        const hdr = parsePngHeader(buf);
        if (!hdr.valid) {
          errors.push(`Invalid PNG header for ${spec.file}: ${hdr.error}`);
          continue;
        }
        if (hdr.width < 320 || hdr.height < 200) {
          errors.push(`Screenshot dimensions too small for ${spec.file}: ${hdr.width}x${hdr.height}`);
        }
        if (entry.width !== hdr.width || entry.height !== hdr.height) {
          errors.push(
            `Manifest dimensions mismatch for ${spec.file}: manifest=${entry.width}x${entry.height}, actual=${hdr.width}x${hdr.height}`
          );
        }
        if (entry.bytes !== buf.length) {
          errors.push(`Manifest byte count mismatch for ${spec.file}: manifest=${entry.bytes}, actual=${buf.length}`);
        }
        const actualHash = sha256Hex(buf);
        if (entry.sha256 !== actualHash) {
          errors.push(`Manifest SHA-256 mismatch for ${spec.file}: manifest=${entry.sha256}, actual=${actualHash}`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, manifest };
}

function parseCliArgs(argv) {
  const opts = {
    out: DEFAULT_OUT_DIR,
    also: [],
    checkOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--check-only') {
      opts.checkOnly = true;
    } else if (arg === '--out') {
      const val = argv[++i];
      if (!val) throw new Error('--out requires a directory path');
      opts.out = path.resolve(val);
    } else if (arg === '--also') {
      const val = argv[++i];
      if (!val) throw new Error('--also requires a directory path');
      opts.also.push(path.resolve(val));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/refresh-site-shots.mjs [options]

Options:
  --out <dir>     Primary output directory (default: site-preview/assets/shots)
  --also <dir>    Additional target directory to mirror PNGs + manifest (repeatable)
  --check-only    Verify existing shots + shots-manifest.json without launching Playwright
  -h, --help      Show this help message`);
}

function writeFileAtomic(destPath, data) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, destPath);
}

// Isolated hubs start as new installs, so their API needs the operator token from their private state folder.
const hubTokens = new Map(); // origin -> operator token
function registerHubToken(url, stateDir) {
  try {
    const value = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();
    if (/^thop_[A-Za-z0-9_-]{43}$/.test(value)) hubTokens.set(new URL(url).origin, value);
  } catch { /* an older hub without operator sign-in */ }
}
async function signedIn(url) {
  if (!hubTokens.has(new URL(url).origin)) return url;
  const res = await httpJson(new URL('/api/operator/login-code', url).href, 'POST', {});
  return res.status === 200 && res.json?.url ? res.json.url : url;
}

function httpJson(urlStr, method = 'GET', bodyObj = null, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        timeout: timeoutMs,
        headers: {
          ...(hubTokens.has(u.origin) ? { authorization: `Bearer ${hubTokens.get(u.origin)}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, json, text });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function buildSanitizedServerEnv(stateDir, execMode = 'preview') {
  const env = {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: process.env.PATH || '',
    HOME: stateDir,
    USERPROFILE: stateDir,
    XDG_CONFIG_HOME: stateDir,
    XDG_STATE_HOME: stateDir,
    TMPDIR: stateDir,
    TEMP: stateDir,
    TMP: stateDir,
    NO_PROXY: '127.0.0.1,localhost',
    TEHARNESS_STATE_DIR: stateDir,
    TEHARNESS_NO_LIVE_BRIDGE: '1',
    TEHARNESS_EXEC_MODE: execMode,
    TECI_LOCAL_URL: 'http://127.0.0.1:9',
    TECI_API_URL: 'http://127.0.0.1:9/api/v1/teci',
  };
  return env;
}

function startIsolatedServer({ stateDir, execMode = 'preview' }) {
  const serverEntry = path.join(ROOT_DIR, 'server', 'teharness-server.mjs');
  const serverArgs = [serverEntry, '--host', '127.0.0.1', '--port', '0'];
  if (execMode === 'live-cli') serverArgs.push('--live');
  const child = spawn(
    process.execPath,
    serverArgs,
    {
      cwd: ROOT_DIR,
      env: buildSanitizedServerEnv(stateDir, execMode),
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let stdoutBuf = '';
  let stderrBuf = '';

  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Isolated server startup timed out.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
    }, 15000);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const m = stdoutBuf.match(/listening on (http:\/\/127\.0\.0\.1:(\d+))/);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], port: Number(m[2]) });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Isolated server exited early (code=${code}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
    });
  });

  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 4000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  return readyPromise.then(({ url, port: boundPort }) => ({ url, port: boundPort, stop }));
}

function seedShowcaseState(stateDir) {
  const statePath = path.join(stateDir, 'harness-state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const now = Date.now();
  const iso = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();

  state.execMode = 'live-cli';
  state.hostedTeciEnabled = false;
  state.uiTheme = 'dark';
  state.activeLeadId = 'lead-api';
  state.sideLeadIds = ['lead-dag'];
  state.sideChatsExplicit = true;
  state.savings = {
    ...(state.savings || {}),
    savedUsd: 0,
    apiTokensIn: 0,
    apiTokensOut: 0,
    cliTokensIn: 9200,
    cliTokensOut: 3200,
    totalTokens: 12400,
  };
  if (state.offloadPolicy && typeof state.offloadPolicy === 'object') {
    state.offloadPolicy.teciApiEnabled = false;
    state.offloadPolicy.metrics = {
      ...(state.offloadPolicy.metrics || {}),
      totalTurns: 4,
      totalContracts: 4,
      offloadedContracts: 0,
      offloadPct: 0,
      dollarsSavedToday: 0,
      cliTokensIn: 9200,
      cliTokensOut: 3200,
      apiTokensIn: 0,
      apiTokensOut: 0,
    };
  }

  // Keep shared board crisp, honest, and D74-clean.
  state.board = [
    {
      id: 'b-101',
      at: iso(-420),
      author: 'lead-dag',
      provider: 'codex',
      tag: 'CONTRACT',
      kind: 'note',
      text: 'TEAA / f(x) preflight verified 0 open points before worktree patch.',
    },
    {
      id: 'b-102',
      at: iso(-210),
      author: 'lead-api',
      provider: 'antigravity',
      tag: 'TRACE',
      kind: 'note',
      text: 'Live CLI toolEvents and thinking blocks now stream over incremental SSE diffs.',
    },
    {
      id: 'b-103',
      at: iso(-75),
      author: 'lead-ui',
      provider: 'claude',
      tag: 'SYNC',
      kind: 'note',
      text: 'GUI and Terminal share one full-height Side Chat, Ctrl+O traces, and Alt+F conversation forks.',
    },
  ];

  const leadApi = Array.isArray(state.leads) ? state.leads.find((l) => l.id === 'lead-api') : null;
  if (leadApi) {
    leadApi.name = 'API & Trace Bridge';
    leadApi.provider = 'antigravity';
    leadApi.model = 'gemini-4-neon';
    leadApi.modelLabel = 'Gemini 4 Neon';
    leadApi.modelShort = 'Gem 4 Neon';
    leadApi.workspace = '~/workspace/teharness';
    leadApi.branch = 'feat/tool-traces';
    // Seed the showcase at rest. The capture boots a fresh server on this state, and a fresh boot correctly
    // reconciles any in-flight lead or worker as lost on restart, which would print a "hub restarted" notice
    // into every screenshot.
    leadApi.status = 'ready';
    leadApi.mode = 'ACT';
    leadApi.effort = 'high';
    leadApi.parallelism = 'auto';
    leadApi.offloadPct = 0;
    leadApi.tokensSavedK = 0;
    leadApi.tokensUsed = 8400;
    leadApi.totalTurns = 2;
    leadApi.messages = [
      {
        id: 'm-1',
        role: 'user',
        at: iso(-360),
        mode: 'ACT',
        effort: 'high',
        text: 'Stream live CLI tool calls and thinking traces through state-diff.mjs so both the Browser GUI and Terminal UI show collapsible per-call inputs, outputs, and timings.',
      },
      {
        id: 'm-2',
        role: 'assistant',
        at: iso(-180),
        elapsedSec: 4.2,
        provider: 'antigravity',
        providerLabel: 'Antigravity',
        model: 'Gemini 4 Neon',
        modelId: 'gemini-4-neon',
        modelLabel: 'Gemini 4 Neon',
        modelShort: 'Gem 4 Neon',
        routeBadge: 'Direct CLI · Local Worktree',
        thinkingSec: 3,
        thinking:
          'Inspect server/lib/state-diff.mjs first to ensure toolEvents and thinking fields diff incrementally without resending full transcripts. Then update web/app.js trace dropdown rows and verify the suite with npm test.',
        toolEvents: [
          {
            id: 'te_1',
            kind: 'read',
            name: 'Read',
            status: 'done',
            input: 'server/lib/state-diff.mjs',
            output: 'export function diffState(prev, next) { // incremental lead message patches }',
            durationMs: 140,
          },
          {
            id: 'te_2',
            kind: 'edit',
            name: 'Edit',
            status: 'done',
            input: 'web/app.js (+42 / -6 lines)',
            output: 'Wired collapsible tool-call dropdown with per-call Input/Output Copy buttons',
            durationMs: 320,
          },
          {
            id: 'te_3',
            kind: 'command',
            name: 'Bash',
            status: 'done',
            input: 'npm test',
            output: 'All suites passed (0 failures) · hero-lock unchanged · rebrand clean',
            durationMs: 760,
          },
        ],
        steps: [
          { label: 'TEAA/f(x) Preflight', status: 'done', detail: '0 open · compact envelope' },
          { label: 'Stream Tool Trace Deltas', status: 'done', detail: '3 calls · 1 edit · 1.2s' },
          { label: 'Verify GUI & TUI Parity', status: 'done', detail: 'npm test · 0 failures' },
        ],
        text: [
          'Wired collapsible live **Tool-Call & Thinking** traces across the server SSE stream, Browser GUI, and Terminal UI (`Ctrl+O` / `/trace`).',
          '',
          '```js',
          '// Incremental SSE patch preserves toolEvents[] and thinking blocks',
          'const patch = diffState(previousSnapshot, currentSnapshot);',
          'broadcastSseEvent(clients, "patch", patch);',
          '```',
          '',
          '- **Direct CLIs by default:** Runs your own installed `claude`, `codex`, `grok`, and `agy` CLIs locally with zero telemetry or phone-home.',
          '- **Full transparency:** Every file read, edit, and command records its duration plus copyable input/output.',
          '- **Verified locally:** All unit and E2E suites pass cleanly with isolated worktree diffs ready for review.',
        ].join('\n'),
        contract: {
          schema: 'teaa.fx.receipt.v1',
          id: 'fc_trace_v1_01',
          title: 'Stream collapsible tool traces across GUI and TUI',
          placement: 'Direct CLI Lead',
          checks: [
            { name: 'contract-preflight (0 open)', pass: true },
            { name: 'state-diff-incremental', pass: true },
            { name: 'no-secrets-scan', pass: true },
          ],
          elapsedSec: 1.22,
        },
      },
    ];
    leadApi.asks = [];
    leadApi.workers = [
      {
        id: 'w-101',
        name: 'trace-stream-check',
        role: 'SSE Diff Verifier',
        placement: 'frontier',
        provider: 'antigravity',
        nodes: 1,
        status: 'done',
        elapsedSec: 0.76,
        checks: ['tool-events-schema', 'thinking-bounded'],
        kvSavings: 'Local CLI',
        logs: [
          '[preflight] TEAA/f(x) contract validated: 0 open points',
          '[verify] Checked incremental state-diff patches for toolEvents[] and thinking',
          '[receipt] teaa.fx.receipt.v1 PASS in 0.76s',
        ],
      },
      {
        id: 'w-102',
        name: 'worktree-guard',
        role: 'Isolated Diff Guard',
        placement: 'frontier',
        provider: 'codex',
        nodes: 1,
        status: 'done',
        elapsedSec: 4.1,
        checks: ['branch-isolated', 'no-secrets'],
        kvSavings: 'Local CLI',
        logs: [
          '[git] Verified clean branch isolation on feat/tool-traces',
          '[verify] Diff hunks checked before PR staging',
        ],
      },
    ];
  }

  const leadDag = Array.isArray(state.leads) ? state.leads.find((l) => l.id === 'lead-dag') : null;
  if (leadDag) {
    leadDag.name = 'Side Review Lead';
    leadDag.provider = 'codex';
    leadDag.model = 'gpt-6.2-sol';
    leadDag.modelLabel = 'GPT-6.2 Sol';
    leadDag.modelShort = 'GPT-6.2 Sol';
    leadDag.workspace = '~/workspace/teharness';
    leadDag.branch = 'feat/fork-handoff';
    leadDag.status = 'ready';
    leadDag.mode = 'ACT';
    leadDag.effort = 'xhigh';
    leadDag.parallelism = 'auto';
    leadDag.offloadPct = 0;
    leadDag.tokensSavedK = 0;
    leadDag.tokensUsed = 4000;
    leadDag.totalTurns = 2;
    leadDag.messages = [
      {
        id: 'm-201',
        role: 'user',
        at: iso(-290),
        mode: 'ACT',
        effort: 'xhigh',
        text: 'Fork the active thread onto Codex in the Side Chat so we can cross-check the diff independently while Gemini keeps coding.',
      },
      {
        id: 'm-202',
        role: 'assistant',
        at: iso(-120),
        elapsedSec: 2.9,
        provider: 'codex',
        providerLabel: 'OpenAI Codex',
        model: 'GPT-6.2 Sol',
        modelId: 'gpt-6.2-sol',
        modelLabel: 'GPT-6.2 Sol',
        modelShort: 'GPT-6.2 Sol',
        routeBadge: 'Direct CLI · Side Chat',
        toolEvents: [
          {
            id: 'te_201',
            kind: 'read',
            name: 'Read',
            status: 'done',
            input: 'tests/test_tool_trace_stream.mjs',
            output: '2 tests verifying SSE toolEvents and thinking persistence',
            durationMs: 110,
          },
          {
            id: 'te_202',
            kind: 'command',
            name: 'Bash',
            status: 'done',
            input: 'node scripts/hero-lock.mjs',
            output: 'hero-lock: unchanged',
            durationMs: 240,
          },
        ],
        text: [
          'Cross-checked the forked thread on **GPT-6.2 Sol** — zero regressions found:',
          '',
          '- `GET /api/leads/:id` and incremental SSE patches stay backwards-compatible.',
          '- One full-height Side Chat stays synced between the Browser GUI and Terminal UI (`Tab`).',
          '- `hero-lock` and the TUI theme lock both pass.',
        ].join('\n'),
      },
    ];
  }

  // Ensure any other demo leads also have clean, accurate, D74-clean text without stale figures.
  if (Array.isArray(state.leads)) {
    for (const lead of state.leads) {
      if (lead.id === 'lead-api' || lead.id === 'lead-dag') continue;
      lead.offloadPct = 0;
      lead.tokensSavedK = 0;
    }
  }

  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

async function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [];

  if (process.env.PLAYWRIGHT_PATH) {
    candidates.push(process.env.PLAYWRIGHT_PATH);
  }
  candidates.push('playwright', 'playwright-core');

  // Generic local discovery under home directory without hardcoding any user path.
  try {
    const homeDir = os.homedir();
    if (homeDir && fs.existsSync(homeDir)) {
      for (const entry of fs.readdirSync(homeDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const probe = path.join(homeDir, entry.name, 'node_modules', 'playwright');
        if (fs.existsSync(path.join(probe, 'package.json'))) {
          candidates.push(probe);
        }
      }
    }
  } catch {}

  let lastErr = null;
  for (const cand of candidates) {
    try {
      const mod = require(cand);
      if (mod && mod.chromium) return mod;
    } catch (err) {
      lastErr = err;
      if (path.isAbsolute(cand) && fs.existsSync(cand)) {
        try {
          const entry = fs.statSync(cand).isDirectory() ? path.join(cand, 'index.js') : cand;
          const mod = await import(pathToFileURL(entry).href);
          if (mod && mod.chromium) return mod;
          if (mod && mod.default && mod.default.chromium) return mod.default;
        } catch (impErr) {
          lastErr = impErr;
        }
      }
    }
  }
  throw new Error(
    `Playwright not found. Set PLAYWRIGHT_PATH or install playwright. Last error: ${lastErr?.message || 'none'}`
  );
}

function findChromeExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(bin)) return bin;
  }
  return undefined;
}

async function captureGuiShots(serverUrl, stageDir, tmpBaseDir) {
  const playwright = await loadPlaywright();
  const executablePath = findChromeExecutable();

  // Strip GUI display env vars for clean headless rendering; keep short TMPDIR for Chromium sockets.
  const launchEnv = { ...process.env };
  delete launchEnv.DISPLAY;
  delete launchEnv.WAYLAND_DISPLAY;
  const chromeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'te-pw-'));
  launchEnv.TMPDIR = chromeTmp;
  launchEnv.TEMP = chromeTmp;
  launchEnv.TMP = chromeTmp;

  let browser;
  try {
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath,
      args: ['--password-store=basic', '--disable-background-networking'],
      env: launchEnv,
      timeout: 20000,
    });

    const captureTheme = async (theme, outFile) => {
      // Align server uiTheme before opening page so initial hydration matches cleanly.
      await httpJson(`${serverUrl}/api/settings`, 'POST', { uiTheme: theme });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const origin = new URL(serverUrl).origin;
      await page.route('**/*', (route) => {
        try {
          return new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
        } catch {
          return route.abort();
        }
      });
      await page.addInitScript((t) => {
        try {
          localStorage.setItem('teharness-theme', t);
          localStorage.setItem('teharness_side_open', '1');
        } catch {}
      }, theme);

      await Promise.all([
        page.waitForResponse((res) => new URL(res.url()).pathname === '/api/state' && res.ok(), { timeout: 12000 }),
        page.goto(await signedIn(serverUrl), { waitUntil: 'load', timeout: 15000 }),
      ]);

      await page.waitForSelector('button[data-toggle-tools="m-2"]', { timeout: 10000 });
      await page.evaluate((t) => {
        document.documentElement.setAttribute('data-te-theme', t);
      }, theme);

      // Expand the tool-call trace dropdown cleanly so visitors see real tool-call transparency.
      const expanded = await page.getAttribute('button[data-toggle-tools="m-2"]', 'aria-expanded');
      if (expanded !== 'true') {
        await page.click('button[data-toggle-tools="m-2"]');
        await page.waitForSelector('.trace-tool-list .trace-tool-item', { timeout: 5000 });
      }

      // Let Collective Field canvas waves glow and layout settle cleanly.
      await page.waitForTimeout(550);

      const destPath = path.join(stageDir, outFile);
      await page.screenshot({ path: destPath, fullPage: false });

      // Ensure file stays well within the 2 MiB release budget; fall back to 1x if ever oversized.
      if (fs.statSync(destPath).size > MAX_SHOT_BYTES) {
        await context.close();
        const fallbackCtx = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          deviceScaleFactor: 1,
        });
        const fbPage = await fallbackCtx.newPage();
        await fbPage.route('**/*', (route) => {
          try {
            return new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
          } catch {
            return route.abort();
          }
        });
        await fbPage.addInitScript((t) => {
          try {
            localStorage.setItem('teharness-theme', t);
            localStorage.setItem('teharness_side_open', '1');
          } catch {}
        }, theme);
        await Promise.all([
          fbPage.waitForResponse((res) => new URL(res.url()).pathname === '/api/state' && res.ok(), { timeout: 12000 }),
          fbPage.goto(await signedIn(serverUrl), { waitUntil: 'load', timeout: 15000 }),
        ]);
        await fbPage.waitForSelector('button[data-toggle-tools="m-2"]', { timeout: 10000 });
        await fbPage.click('button[data-toggle-tools="m-2"]');
        await fbPage.waitForSelector('.trace-tool-list .trace-tool-item', { timeout: 5000 });
        await fbPage.waitForTimeout(550);
        await fbPage.screenshot({ path: destPath, fullPage: false });
        await fallbackCtx.close();
        return;
      }

      await context.close();
    };

    await captureTheme('dark', 'gui-dark.png');
    await captureTheme('light', 'gui-light.png');
    await httpJson(`${serverUrl}/api/settings`, 'POST', { uiTheme: 'dark' });
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(chromeTmp, { recursive: true, force: true });
    void tmpBaseDir;
  }
}

function captureTuiShot(serverUrl, stageDir, { file, view, theme }) {
  const tuiScript = path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs');
  const rendererScript = path.join(ROOT_DIR, 'tests', 'render_ansi_png.py');
  const args = [tuiScript, '--url', serverUrl, '--snapshot-ansi', '144x40', '--view', view];
  if (theme === 'light' || theme === 'dark') args.push('--theme', theme);

  const ansiRes = spawnSync(process.execPath, args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 20000,
    env: {
      ...process.env,
      NO_PROXY: '127.0.0.1,localhost',
    },
  });
  if (ansiRes.status !== 0 || !ansiRes.stdout || !ansiRes.stdout.trim()) {
    throw new Error(
      `TUI ANSI snapshot failed for ${file} (status=${ansiRes.status}): ${(ansiRes.stderr || '').slice(0, 400)}`
    );
  }

  const destPath = path.join(stageDir, file);
  // Padding/default background = the theme's TUI bgMain (dark #070709, light #F8F9FB), so light shots get no dark frame.
  const canvas = theme === 'light' ? '#F8F9FB' : '#070709';
  const renderRes = spawnSync('python3', [rendererScript, destPath, '144', '40', '2', canvas], {
    cwd: ROOT_DIR,
    input: ansiRes.stdout,
    encoding: 'utf8',
    timeout: 20000,
  });
  if (renderRes.status !== 0 || !fs.existsSync(destPath)) {
    throw new Error(
      `render_ansi_png.py failed for ${file} (status=${renderRes.status}): ${(renderRes.stderr || renderRes.stdout || '').slice(0, 400)}`
    );
  }
}

export async function refreshSiteShots({ out = DEFAULT_OUT_DIR, also = [] } = {}) {
  const version = readPackageVersion(ROOT_DIR);
  const uiBuildId = computeBuildUiId(ROOT_DIR);
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-site-shots-'));
  const stageDir = path.join(tmpStateDir, 'stage');
  fs.mkdirSync(stageDir, { recursive: true });

  let server = null;
  try {
    // 1. Bootstrap clean demo state inside isolated tmpStateDir, then seed D74-clean showcase traces.
    const bootstrap = await startIsolatedServer({ stateDir: tmpStateDir });
    registerHubToken(bootstrap.url, tmpStateDir);
    try {
      const initRes = await httpJson(`${bootstrap.url}/api/settings`, 'POST', { uiTheme: 'dark' });
      if (initRes.status !== 200) {
        throw new Error(`Bootstrap /api/settings returned HTTP ${initRes.status}`);
      }
    } finally {
      await bootstrap.stop();
    }
    seedShowcaseState(tmpStateDir);

    // 2. Boot isolated server on seeded state (OS-assigned port; honest live-cli display, zero spawns).
    server = await startIsolatedServer({ stateDir: tmpStateDir, execMode: 'live-cli' });
    registerHubToken(server.url, tmpStateDir);
    const health = await httpJson(`${server.url}/health`);
    if (health.status !== 200 || !health.json?.ok) {
      throw new Error(`Isolated server /health failed: status=${health.status}`);
    }
    // The showcase must still be at rest after boot: a reconciled in-flight turn or worker would put a
    // restart notice into every screenshot.
    const shown = await httpJson(`${server.url}/api/state`, 'GET', null, 20000);
    if (shown.status !== 200 || !shown.json) {
      throw new Error(`Isolated server /api/state failed: status=${shown.status}`);
    }
    if (shown.text.includes(RESTART_NOTE) || shown.text.includes(RESTART_STATUS)) {
      throw new Error('Showcase state was reconciled as lost on restart; seed every lead and worker at rest');
    }

    // 3. Capture 2 real GUI shots (Dark + Porcelain Light) via headless Playwright.
    await captureGuiShots(server.url, stageDir, tmpStateDir);

    // 4. Capture 3 real TUI shots (Dark, Porcelain Light, Hero) via snapshot-ansi + render_ansi_png.py.
    for (const spec of SHOT_SPECS.filter((s) => s.kind === 'tui')) {
      captureTuiShot(server.url, stageDir, spec);
    }

    // 5. Inspect PNG IHDR dimensions, byte counts, and SHA-256 checksums -> build shots-manifest.json.
    const shots = {};
    const stagedBuffers = new Map();
    for (const spec of SHOT_SPECS) {
      const imgPath = path.join(stageDir, spec.file);
      const buf = fs.readFileSync(imgPath);
      const hdr = parsePngHeader(buf);
      if (!hdr.valid) {
        throw new Error(`Captured ${spec.file} failed PNG IHDR check: ${hdr.error}`);
      }
      if (buf.length > MAX_SHOT_BYTES) {
        throw new Error(`Captured ${spec.file} exceeds 2 MiB budget (${buf.length} bytes)`);
      }
      shots[spec.key] = {
        file: spec.file,
        width: hdr.width,
        height: hdr.height,
        bytes: buf.length,
        sha256: sha256Hex(buf),
      };
      stagedBuffers.set(spec.file, buf);
    }

    const manifest = {
      version,
      uiBuildId,
      capturedAt: new Date().toISOString(),
      source: 'teharness-current-build',
      shots,
    };
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

    // 6. Atomically publish all 5 PNGs followed by shots-manifest.json to --out and every --also target.
    const targets = [...new Set([path.resolve(out), ...also.map((d) => path.resolve(d))])];
    for (const targetDir of targets) {
      fs.mkdirSync(targetDir, { recursive: true });
      for (const [filename, buf] of stagedBuffers.entries()) {
        writeFileAtomic(path.join(targetDir, filename), buf);
      }
      writeFileAtomic(path.join(targetDir, MANIFEST_FILENAME), Buffer.from(manifestJson, 'utf8'));
    }

    // 7. Self-verify primary output directory.
    const verified = verifyShotsDir(targets[0], { rootDir: ROOT_DIR, expectedVersion: version });
    if (!verified.ok) {
      throw new Error(`Self-verification failed: ${verified.errors.join('; ')}`);
    }

    return { ok: true, targets, manifest };
  } finally {
    if (server) await server.stop().catch(() => {});
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.checkOnly) {
    const res = verifyShotsDir(opts.out, { rootDir: ROOT_DIR });
    const summary = {
      ok: res.ok,
      mode: 'check-only',
      version: res.manifest?.version || null,
      uiBuildId: res.manifest?.uiBuildId || null,
      shotsCount: res.manifest?.shots ? Object.keys(res.manifest.shots).length : 0,
      errors: res.errors,
    };
    console.log(JSON.stringify(summary));
    process.exit(res.ok ? 0 : 1);
  }

  const result = await refreshSiteShots({
    out: opts.out,
    also: opts.also,
  });
  console.log(JSON.stringify({
    ok: true,
    version: result.manifest.version,
    uiBuildId: result.manifest.uiBuildId,
    capturedAt: result.manifest.capturedAt,
    targetsCount: result.targets.length,
    shots: Object.fromEntries(
      Object.entries(result.manifest.shots).map(([k, v]) => [k, `${v.file} (${v.width}x${v.height}, ${v.bytes}B)`])
    ),
  }));
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error(`[refresh-site-shots] ${err?.message || err}`);
    process.exit(1);
  });
}
