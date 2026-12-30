import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';

import { createComputerCardOps } from '../server/lib/computer-card-ops.mjs';
import { COMPUTER_CARD_MCP_TOOLS } from '../server/lib/computer-card-mcp.mjs';
import { startFormSocketService } from '../tui/computer/form-card.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_PY = path.join(ROOT_DIR, 'tui', 'computer', 'host.py');
const CLI_JS = path.join(ROOT_DIR, 'bin', 'computer-command.mjs');

function makeTmp(prefix) {
  // macOS os.tmpdir() (/var/folders/...) is ~49 bytes, leaving <55 bytes before the 104-byte AF_UNIX sun_path limit.
  const shortUnix = process.platform !== 'win32' && (process.platform === 'darwin' || os.tmpdir().length > 24) && fs.existsSync('/tmp');
  const base = shortUnix ? '/tmp' : os.tmpdir();
  const shortPrefix = shortUnix ? 'th-cc-' : prefix;
  return fs.mkdtempSync(path.join(base, shortPrefix));
}

function makeFakePdfBuffer() {
  return Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n', 'utf8');
}

test('openFormCard(fromCard) inherits host-isolated backend under auto policy even when MicroVM host is ready', async (t) => {
  const runtimeRoot = makeTmp('teharness-handoff-ops-');
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));

  const srcId = 'a'.repeat(32);
  const srcDir = path.join(runtimeRoot, 'teharness-computer', srcId);
  fs.mkdirSync(srcDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(srcDir, 'request.json'), JSON.stringify({
    url: 'https://sso.example.test/login',
    workspace: 'ws-test',
    assisted: true,
    backend: 'host-isolated',
  }));

  const calls = [];
  const ops = createComputerCardOps({
    rootDir: ROOT_DIR,
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeRoot, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
    microVmProbe: () => ({ ready: true, reasons: [] }),
    execFileImpl: async (_bin, args) => {
      calls.push(args);
      if (args[1] === 'prepare') return { stdout: `[TEHarness computer: ${srcId}]\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    },
  });

  const res = await ops.openFormCard({
    url: 'https://portal.example.test/transcript',
    workspaceId: 'ws-test',
    fromCard: srcId,
    computerCardIsolation: 'auto',
    preferMicroVm: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.cardId, srcId);
  assert.equal(res.backend, 'host-isolated');
  const prepareArgs = calls.find((a) => a[1] === 'prepare');
  assert.ok(prepareArgs);
  const backendIdx = prepareArgs.indexOf('--backend');
  assert.equal(prepareArgs[backendIdx + 1], 'host-isolated');

  // Explicit microvm policy MUST still be honored (fail-closed, never silently downgraded)
  const explicitRes = await ops.openFormCard({
    url: 'https://portal.example.test/transcript',
    workspaceId: 'ws-test',
    fromCard: srcId,
    computerCardIsolation: 'microvm',
  });
  assert.equal(explicitRes.backend, 'microvm');
});

test('host.py prepare --form --from-card promotes a live host-isolated sign-in card in place', async (t) => {
  const runtimeRoot = makeTmp('teharness-promote-host-');
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));

  const cardId = 'b'.repeat(32);
  const cardDir = path.join(runtimeRoot, 'teharness-computer', cardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({
    url: 'https://sso.example.test/login',
    profile: null,
    workspace: 'ws-test',
    backend: 'host-isolated',
    assisted: true,
  }));
  fs.writeFileSync(path.join(cardDir, 'ready'), ':105\n');

  // Mock live RFB socket and sign-in.sock that simulates sign-in-card.mjs promote_form
  const rfbSrv = net.createServer();
  await new Promise((resolve, reject) => rfbSrv.once('error', reject).listen(path.join(cardDir, 'rfb'), resolve));
  t.after(() => rfbSrv.close());

  let sawPromoteFile = false;
  let promotedUrl = null;
  let formSrv = null;

  const signInSrv = net.createServer((conn) => {
    let line = '';
    conn.setEncoding('utf8');
    conn.on('data', async (chunk) => {
      line += chunk;
      if (!line.endsWith('\n')) return;
      const req = JSON.parse(line.trim());
      if (req.action === 'promote_form') {
        const pf = path.join(cardDir, 'promote-form.json');
        sawPromoteFile = fs.existsSync(pf);
        if (sawPromoteFile) {
          promotedUrl = JSON.parse(fs.readFileSync(pf, 'utf8')).url;
        }
        formSrv = net.createServer();
        await new Promise((resolve, reject) => formSrv.once('error', reject).listen(path.join(cardDir, 'form.sock'), resolve));
        conn.end(JSON.stringify({ state: 'promoted', url: promotedUrl }) + '\n');
      } else {
        conn.end(JSON.stringify({ state: 'unverified' }) + '\n');
      }
    });
  });
  await new Promise((resolve, reject) => signInSrv.once('error', reject).listen(path.join(cardDir, 'sign-in.sock'), resolve));
  t.after(() => {
    signInSrv.close();
    formSrv?.close();
  });

  const { stdout: out } = await execFileAsync('python3', [
    HOST_PY, 'prepare', 'https://portal.example.test/records', '--form', '--from-card', cardId, '--backend', 'host-isolated',
  ], {
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeRoot, TEHARNESS_STRICT_RUNTIME_DIR: '1', TEHARNESS_WORKSPACE_ID: 'ws-test' },
    encoding: 'utf8',
    timeout: 15000,
  });

  assert.equal(out.trim(), `[TEHarness computer: ${cardId}]`);
  assert.equal(sawPromoteFile, true);
  assert.equal(promotedUrl, 'https://portal.example.test/records');
  assert.equal(fs.existsSync(path.join(cardDir, 'promote-form.json')), false, 'promote-form.json must be cleaned up');

  const updatedReq = JSON.parse(fs.readFileSync(path.join(cardDir, 'request.json'), 'utf8'));
  assert.equal(updatedReq.form, true);
  assert.equal(updatedReq.assisted, false);
  assert.equal(updatedReq.promotedFromSignIn, true);
  assert.equal(updatedReq.url, 'https://portal.example.test/records');
});

test('form-card startFormSocketService pdf action, CLI computer form pdf, and pdfFormCard work end-to-end', async (t) => {
  const runtimeRoot = makeTmp('teharness-pdf-test-');
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));

  const cardId = 'c'.repeat(32);
  const cardDir = path.join(runtimeRoot, 'teharness-computer', cardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/transcript',
    workspace: 'ws-test',
    form: true,
    backend: 'host-isolated',
  }));

  const pdfBytes = makeFakePdfBuffer();
  const seenCdp = [];
  const sessions = new Map([
    ['sid-main', { sessionId: 'sid-main', targetId: 'tgt-1', type: 'page', url: 'https://portal.example.test/transcript', title: 'Transcript', parentSessionId: null }],
  ]);

  const { service } = await startFormSocketService({
    runtime: cardDir,
    sessions,
    mainSessionId: 'sid-main',
    command: async (method, params, sid) => {
      seenCdp.push({ method, params, sid });
      if (method === 'Page.printToPDF') {
        return { data: pdfBytes.toString('base64') };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('\x89PNG\r\n\x1a\n', 'binary').toString('base64') };
      }
      throw new Error('Unexpected CDP method: ' + method);
    },
  });
  t.after(() => service.close());

  // 1. CLI: computer form pdf
  const cliOutPath = path.join(runtimeRoot, 'out.pdf');
  const { stdout: cliRaw } = await execFileAsync(process.execPath, [
    '--input-type=module', '-e',
    `import { runComputerCommand } from ${JSON.stringify('file://' + CLI_JS)}; const code = await runComputerCommand(['form', 'pdf', ${JSON.stringify(cardId)}, '--out', ${JSON.stringify(cliOutPath)}]); process.exit(code);`,
  ], {
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeRoot, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
    encoding: 'utf8',
  });
  const cliRes = JSON.parse(cliRaw);
  assert.equal(cliRes.ok, true);
  assert.equal(cliRes.cardId, cardId);
  assert.equal(cliRes.bytes, pdfBytes.length);
  assert.equal(cliRes.sha256, crypto.createHash('sha256').update(pdfBytes).digest('hex'));
  assert.deepEqual(fs.readFileSync(cliOutPath), pdfBytes);
  assert.equal(seenCdp[0].method, 'Page.printToPDF');
  assert.equal(seenCdp[0].params.displayHeaderFooter, true);
  assert.equal(seenCdp[0].params.printBackground, true);

  // 2. Hub ops: pdfFormCard + screenshotFormCard file persistence
  const ops = createComputerCardOps({
    rootDir: ROOT_DIR,
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeRoot, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
  });
  const pdfRes = await ops.pdfFormCard({ cardId, workspaceId: 'ws-test', displayHeaderFooter: true });
  t.after(() => { try { fs.unlinkSync(pdfRes.path); } catch {} });
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.mime, 'application/pdf');
  assert.equal(pdfRes.sizeBytes, pdfBytes.length);
  assert.equal(pdfRes.sha256, crypto.createHash('sha256').update(pdfBytes).digest('hex'));
  assert.deepEqual(fs.readFileSync(pdfRes.path), pdfBytes);

  const shotRes = await ops.screenshotFormCard({ cardId, workspaceId: 'ws-test' });
  t.after(() => { try { fs.unlinkSync(shotRes.path); } catch {} });
  assert.equal(shotRes.ok, true);
  assert.ok(shotRes.sizeBytes > 0);
  assert.equal(shotRes.base64, undefined, 'raw base64 must not bloat MCP metadata');

  // 3. MCP tool schema exposes computer_pdf
  assert.ok(COMPUTER_CARD_MCP_TOOLS.some((tool) => tool.name === 'computer_pdf'));

  // 4. Reject invalid non-PDF payloads
  const badOps = createComputerCardOps({
    rootDir: ROOT_DIR,
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeRoot, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
    formSocketCall: async () => ({ ok: true, mime: 'application/pdf', base64: Buffer.from('NOT_A_PDF').toString('base64') }),
  });
  const badRes = await badOps.pdfFormCard({ cardId, workspaceId: 'ws-test' });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error, 'invalid_pdf_output');
});

test('form-card submit guard permits Save & Continue and read-only transcript query while strictly blocking final Submit/Pay/Send', async () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'tui', 'computer', 'form-card.mjs'), 'utf8');
  assert.match(src, /save\\s\*\(\?:&\|and\)\\s\*\(\?:continue\|next\)/);
  assert.match(src, /readOnlyRecordQueryRe/);
  // Verify both inspectDocumentInWorld and executeStepInWorld contain the exact guard
  const navMatches = src.match(/readOnlyRecordQueryRe/g) || [];
  assert.ok(navMatches.length >= 6, `expected readOnlyRecordQueryRe in both inspect and execute paths, got ${navMatches.length}`);

  // Direct regex unit check mirroring form-card.mjs rules
  const submitWordRe = /\b(?:submit|send(?:\s+(?:application|form|request|message|now))?|apply(?:\s+now)?|register(?:\s+now)?|confirm(?:\s+(?:and\s+)?(?:pay|order|submit|booking|purchase))?|place\s+order|complete\s+(?:order|purchase|application|registration|payment)|pay(?:\s+now)?|checkout|check\s+out|buy\s+now|purchase|finish(?:\s+(?:and\s+)?submit)?|delete(?:\s+account)?|remove\s+account|cancel\s+subscription)\b/i;
  const navStepRe = /^(?:next|continue|back|previous|prev|step\s+\d+|save\s*(?:&|and)\s*(?:continue|next))$/i;
  const readOnlyRecordQueryRe = /\bpress\s+tab\s+to\s+access\s+(?:transcript|grade|schedule|academic|record)\s+information\b/i;
  const checkBlocked = ({ tag, type, label, ariaLabel = '' }) => {
    const meta = [label, ariaLabel].filter(Boolean).join(' ');
    if ((readOnlyRecordQueryRe.test(label) || readOnlyRecordQueryRe.test(ariaLabel)) && !/\b(?:pay|checkout|purchase|order|delete|remove|cancel|apply|application|register|send)\b/i.test(meta)) {
      return false;
    }
    if (submitWordRe.test(meta)) return true;
    const nativeSubmit = (tag === 'input' && type === 'submit') || (tag === 'button' && type === 'submit');
    if (nativeSubmit && !navStepRe.test(label)) return true;
    return false;
  };
  assert.equal(checkBlocked({ tag: 'input', type: 'submit', label: 'Save & Continue' }), false);
  assert.equal(checkBlocked({ tag: 'button', type: 'button', label: 'Submit', ariaLabel: 'Submit. After clicking on submit press tab to access transcript information.' }), false);
  assert.equal(checkBlocked({ tag: 'input', type: 'submit', label: 'Submit' }), true);
  assert.equal(checkBlocked({ tag: 'button', type: 'submit', label: 'Submit Application' }), true);
  assert.equal(checkBlocked({ tag: 'input', type: 'submit', label: 'Save' }), true);
  assert.equal(checkBlocked({ tag: 'button', type: 'button', label: 'Pay Now' }), true);
  assert.equal(checkBlocked({ tag: 'button', type: 'button', label: 'Send Application' }), true);
});

test('sign-in-card and browser-sign-in expose origin-locked SSO IdP fill and CAS confirmation detection', async () => {
  const signInSrc = fs.readFileSync(path.join(ROOT_DIR, 'tui', 'computer', 'sign-in-card.mjs'), 'utf8');
  const bsiSrc = fs.readFileSync(path.join(ROOT_DIR, 'tui', 'computer', 'browser-sign-in.mjs'), 'utf8');
  assert.match(signInSrc, /sso_login_required/);
  assert.match(signInSrc, /ssoOriginMatches/);
  assert.match(signInSrc, /have\\s\+successfully\\s\+logged\\s\+in/);
  assert.match(bsiSrc, /isSsoFill/);
  assert.match(bsiSrc, /vault_list/);
  assert.match(bsiSrc, /'sso'/);
});
