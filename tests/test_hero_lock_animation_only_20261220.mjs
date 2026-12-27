import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TUI = path.join(ROOT, 'tui/teharness-tui.mjs');
const HERO_LOCK = path.join(ROOT, 'scripts/hero-lock.mjs');
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runNode(script, args = [], cwd = ROOT) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd,
      env: { ...process.env, TZ: 'UTC', NO_COLOR: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

async function startStateServer(stateObj) {
  const body = JSON.stringify(stateObj);
  const server = http.createServer((req, res) => {
    const p = String(req.url || '').split('?')[0];
    if (p === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    } else if (p === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"ok":false}');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function liveFixtureState() {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/hero-lock.state.json'), 'utf8'));
  return {
    ...base,
    execMode: 'live-cli',
    teciApiEnabled: false,
    byoLocal: { enabled: true, url: 'http://127.0.0.1:19100/v1', model: 'local-qwen' },
    telemetry: { ...(base.telemetry || {}), byoLocalReachable: true },
    savings: { cliTokensIn: 800_000, cliTokensOut: 400_000 },
    providers: {
      ...(base.providers || {}),
      antigravity: { ...(base.providers?.antigravity || {}), short: 'AGY', name: 'Antigravity', quotaRemainingPct: 42 },
      codex: { ...(base.providers?.codex || {}), short: 'CDX', name: 'OpenAI Codex', quotaRemainingPct: null },
      grok: { ...(base.providers?.grok || {}), short: 'GRK', name: 'xAI Grok', quotaRemainingPct: 0 },
      claude: { ...(base.providers?.claude || {}), short: 'CLD', name: 'Claude Code', quotaRemainingPct: 8 },
      teci: { ...(base.providers?.teci || {}), short: 'TECI 1', name: 'TECI 1', quotaRemainingPct: 99 },
    },
    offloadPolicy: {
      ...(base.offloadPolicy || {}),
      teciApiEnabled: false,
      byoLocalEnabled: true,
      metrics: {
        dollarsSavedToday: 0,
        todayQuotaSavedPct: 0,
        offloadPct: 0,
        todayQuotaMultiplierX: 1.0,
        frontierTokensTotal: 1_200_000,
      },
    },
    leads: [
      {
        id: 'lead-custom-1',
        name: 'Local Model Lead',
        provider: 'custom',
        customProviderId: 'cp-local',
        model: 'local-model-1',
        modelShort: 'Local Model 1',
        workspace: '~/workspace/demo',
        status: 'ready',
        mode: 'ACT',
        effort: 'high',
        tokensUsed: 500_000,
        asks: [],
        messages: [],
      },
      {
        id: 'lead-claude-1',
        name: 'Claude Lead',
        provider: 'claude',
        model: 'claude-opus-4-6',
        modelShort: 'Opus 4.6',
        workspace: '~/workspace/demo',
        status: 'ready',
        mode: 'ACT',
        effort: 'high',
        tokensUsed: 250_000,
        asks: [],
        messages: [],
      },
    ],
    activeLeadId: 'lead-custom-1',
    customProviders: [
      { id: 'cp-local', label: 'Local Endpoint', model: 'local-model-1', baseUrl: 'http://127.0.0.1:19100/v1', protocol: 'openai' },
    ],
  };
}

test('Hero page keeps all 8 tabs visible (no disappearing Instances/Builder) and fixes Hero chrome/rail/cards/dock', async (t) => {
  const srv = await startStateServer(liveFixtureState());
  t.after(() => srv.close());

  for (const size of ['144x40', '120x34', '80x24']) {
    for (const theme of ['dark', 'light']) {
      const res = await runNode(TUI, ['--url', srv.url, '--snapshot-ansi', size, '--view', 'hero', '--theme', theme]);
      assert.equal(res.code, 0, `Hero render failed at ${size} ${theme}: ${res.stderr}`);
      const lines = res.stdout.replace(ANSI_RE, '').split('\n');
      const topRow = lines[0] || '';
      for (const tab of ['Leads', 'Workers', 'Changes', 'Offload', 'System', 'Hero', 'Instances', 'Builder']) {
        assert.ok(topRow.includes(tab), `Hero ${size} ${theme} top bar missing tab "${tab}": "${topRow}"`);
      }
      const plain = lines.join('\n');
      // Bottom dock uses the real unlocked controls (Fleet on wide terminals, never legacy Speed / − 0n +)
      if (size !== '80x24') {
        assert.ok(plain.includes('Fleet'), `Hero ${size} ${theme} bottom dock missing Fleet control`);
      }
      assert.ok(!plain.includes('Speed ‹'), `Hero ${size} ${theme} still showing legacy Speed stepper`);
      assert.ok(!plain.includes('− 0n +'), `Hero ${size} ${theme} still showing legacy TECI 0n stepper`);
      // Honest live-cli telemetry on Hero right card (no hardcoded preview 28.6x KV or duplicate "tok tok")
      assert.ok(!plain.includes('28.6x KV'), `Hero ${size} ${theme} leaked preview KV metric in live-cli mode`);
      assert.ok(!plain.includes('tok tok'), `Hero ${size} ${theme} has duplicate "tok tok" label`);
      if (size === '144x40' && theme === 'dark') {
        // Left rail shows unlocked Leads header and honest GPU badge for a lead on a local model (not mislabeled AGY)
        assert.ok(plain.includes('Leads  2'), 'Hero left rail should use unlocked Leads header');
        assert.ok(!plain.includes('LEADS (2)'), 'Hero left rail should not revert to legacy LEADS (N)');
        assert.ok(plain.includes('GPU Local Model'), 'Hero left rail should show the GPU badge for a lead on a local model, not AGY');
        // Left card meter bars align cleanly across AGY, CDX, GRK, CLD, and TECI 1
        const agyLine = lines.find((l) => l.includes('AGY') && l.includes('Antigravity'));
        const teciLine = lines.find((l) => l.includes('TECI 1') && l.includes('99%'));
        assert.ok(agyLine && teciLine, 'Expected AGY and TECI 1 rows in CONNECTED MINDS & LEADS card');
        const agyBarCol = agyLine.search(/[█▉▊▋▌▍▎▏░]/);
        const teciBarCol = teciLine.search(/[█▉▊▋▌▍▎▏░]/);
        assert.equal(teciBarCol, agyBarCol, `TECI 1 meter bar column (${teciBarCol}) should align with AGY (${agyBarCol})`);
      }
    }
  }
});

test('scripts/hero-lock.mjs stays unlocked for Hero page chrome/cards/tabs while strictly locking the animation box', async () => {
  const mkSandbox = (label) => {
    const dir = makeTempDir(`th-hero-lock-${label}-`);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tui'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts/hero-lock.mjs'), path.join(dir, 'scripts/hero-lock.mjs'));
    fs.copyFileSync(path.join(ROOT, 'scripts/hero-lock.json'), path.join(dir, 'scripts/hero-lock.json'));
    fs.copyFileSync(path.join(ROOT, 'scripts/hero-lock.state.json'), path.join(dir, 'scripts/hero-lock.state.json'));
    fs.copyFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), path.join(dir, 'tui/teharness-tui.mjs'));
    // Symlink all sibling top-level entries that tui/teharness-tui.mjs may import
    for (const entry of fs.readdirSync(ROOT)) {
      if (entry === 'scripts' || entry === 'tui') continue;
      fs.symlinkSync(path.join(ROOT, entry), path.join(dir, entry));
    }
    for (const f of fs.readdirSync(path.join(ROOT, 'tui'))) {
      if (f === 'teharness-tui.mjs') continue;
      fs.symlinkSync(path.join(ROOT, 'tui', f), path.join(dir, 'tui', f));
    }
    return dir;
  };

  // 1. Editing Hero page cards OUTSIDE the animation box MUST still pass hero-lock.mjs!
  const unlockedDir = mkSandbox('unlocked');
  const unlockedTui = path.join(unlockedDir, 'tui/teharness-tui.mjs');
  const origSrc = fs.readFileSync(unlockedTui, 'utf8');
  assert.ok(origSrc.includes('CONNECTED MINDS & LEADS'));
  fs.writeFileSync(unlockedTui, origSrc.replace('CONNECTED MINDS & LEADS', 'CONNECTED MINDS & LEADS (TEST)'));
  const passRes = await runNode(path.join(unlockedDir, 'scripts/hero-lock.mjs'), ['--root', unlockedDir], unlockedDir);
  assert.equal(passRes.code, 0, `Editing unlocked Hero cards outside animation box must PASS hero-lock: ${passRes.stderr}`);

  // 2. Editing ANYTHING inside the animation box (renderHeroBannerBox) MUST fail hero-lock.mjs!
  const lockedBoxDir = mkSandbox('locked-box');
  const lockedTui = path.join(lockedBoxDir, 'tui/teharness-tui.mjs');
  assert.ok(origSrc.includes("['ToolsEnabled'],"));
  fs.writeFileSync(lockedTui, origSrc.replace("['ToolsEnabled'],", "['ToolsEnabled!'],"));
  const failRes = await runNode(path.join(lockedBoxDir, 'scripts/hero-lock.mjs'), ['--root', lockedBoxDir], lockedBoxDir);
  assert.equal(failRes.code, 1, `Editing inside animation box must FAIL hero-lock (got ${failRes.code}): ${failRes.stdout} ${failRes.stderr}`);
  assert.match(failRes.stderr, /hero banner box|box:/i);
});
