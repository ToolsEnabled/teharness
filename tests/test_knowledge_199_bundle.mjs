// Bundled Knowledge 1.9.9 (2026-12-16): the hub carries the version with the hard brief size limit and without
// word-for-word message capture, and no longer writes operator messages into the capture spool on its own.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'server', 'vendor', 'knowledge');

test('the bundled Knowledge is 1.9.9 and every bundled file matches its recorded hash', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'PACKAGE.json'), 'utf8'));
  assert.equal(manifest.version, '1.9.9');
  for (const [name, expected] of Object.entries(manifest.sha256)) {
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR, name))).digest('hex');
    assert.equal(digest, expected, `${name} differs from PACKAGE.json`);
  }
  for (const v of ['1.9.6:', '1.9.7:', '1.9.8:', '1.9.9:']) assert.ok(manifest.changes.some((line) => line.startsWith(v)), v);
});

test('the bundled server lists 18 tools, none of them memory tools, and does not ask for message capture', () => {
  const frames = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bundle-test', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map((frame) => JSON.stringify(frame)).join('\n') + '\n';
  const script = [
    'import io, json, sys',
    `sys.path.insert(0, ${JSON.stringify(DIR)})`,
    'import knowledge as k, memory_layer',
    'out = io.StringIO()',
    'k.serve(None, io.StringIO(sys.stdin.read()), out)',
    'rows = {row.get("id"): row for row in map(json.loads, out.getvalue().splitlines())}',
    'print(json.dumps({"version": k.VERSION, "all": len(k.TOOLS), "holds": memory_layer.OWNER_WORD_HOLDS,',
    '                  "serverVersion": rows[1]["result"]["serverInfo"]["version"],',
    '                  "instructions": rows[1]["result"]["instructions"],',
    '                  "listed": [tool["name"] for tool in rows[2]["result"]["tools"]]}))',
  ].join('\n');
  const run = spawnSync('python3', ['-I', '-B', '-c', script], { input: frames, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(run.status, 0, run.stderr);
  const seen = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(seen.version, '1.9.9');
  assert.equal(seen.serverVersion, '1.9.9');
  assert.equal(seen.all, 28, 'older clients can still call every tool');
  assert.equal(seen.listed.length, 18);
  assert.deepEqual(seen.listed.filter((name) => name.startsWith('memory_')), []);
  assert.ok(seen.listed.includes('project_brief') && seen.listed.includes('project_update') && seen.listed.includes('project_reorganize'));
  assert.equal(seen.holds, false);
  assert.ok(!/memory_capture|Capture owner turns/.test(seen.instructions), seen.instructions);
});

async function sendOneMessage(options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-kn199-'));
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: dir, defaultWorkspace: dir, execMode: 'preview', ...options });
  const { url } = await harness.listen();
  try {
    const made = await fetch(`${url}/api/leads`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Capture Check', provider: 'codex', mode: 'ACT', workspace: dir }) });
    assert.equal(made.status, 201);
    const { lead } = await made.json();
    const sent = await fetch(`${url}/api/leads/${lead.id}/message`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Always verify real end-to-end behavior before shipping.', mode: 'ACT' }) });
    assert.ok([200, 201, 202].includes(sent.status), `message status ${sent.status}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const spools = [];
    const walk = (at, depth) => {
      if (depth > 8) return;
      for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
        const full = path.join(at, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'owner-capture-spool') spools.push(full);
          else walk(full, depth + 1);
        }
      }
    };
    walk(dir, 0);
    return spools.flatMap((spool) => ['pending', 'reconciled'].flatMap((part) => {
      try { return fs.readdirSync(path.join(spool, part)); } catch { return []; }
    }));
  } finally {
    await harness.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the hub does not capture an operator message on its own; an embedding that asks for it still gets it', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'server', 'teharness-server.mjs'), 'utf8');
  assert.match(source, /if \(!ownerMessageCaptureHook && !allowHostOwnerCaptureInTests\) return;/);
  assert.deepEqual(await sendOneMessage({}), [], 'no capture file may be written by default');
  const captured = [];
  await sendOneMessage({ onOwnerMessageCapture: (payload) => { captured.push(payload); return { ok: true }; } });
  assert.equal(captured.length, 1, 'the explicit hook still receives the message');
  assert.equal(captured[0].request.text, 'Always verify real end-to-end behavior before shipping.');
});
