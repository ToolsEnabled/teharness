// Hub-side Computer Card operations used by POST /api/leads/:leadId/computer-card and
// [TEHarness open-computer: <https-url>] directive rails.
//
// Security invariants:
//   - Strict HTTPS-only URLs without userinfo/control chars.
//   - Strict 32-hex cardId validation + workspace ownership enforcement (a lead/worker in
//     workspace A can never inspect, fill, navigate, screenshot, or close a card belonging
//     to workspace B).
//   - Read-only (Ask) turns may prepare/inspect/status/sign-in-check, never fill/navigate/close
//     arbitrary cards.
//   - Runs strictly on the hub; never exposes raw credentials, cookies, or hub secrets.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { computerRuntimeDir } from '../../bin/computer-command.mjs';
import { readCardRequestMeta } from './computer-card-viewer.mjs';
import { probeComputerMicroVmHost, normalizeComputerCardIsolation, ensureOpenMicroVmCard } from './computer-card-microvm.mjs';

const execFileAsync = promisify(execFile);
const CARD_ID_RE = /^[a-f0-9]{32}$/;

export function normalizeComputerHttpsUrl(raw) {
  const input = String(raw || '').trim();
  if (!input || input.length > 2048 || /[\x00-\x1f\x7f\s]/.test(input)) return null;
  const candidate = /^https:\/\//i.test(input)
    ? input
    : (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/:].*)?$/i.test(input) ? `https://${input}` : '');
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null;
    if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(parsed.pathname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function callFormSocket(cardId, payload, { env = process.env, timeoutMs = 45_000 } = {}) {
  if (!CARD_ID_RE.test(String(cardId || ''))) {
    return Promise.reject(Object.assign(new Error('Invalid computer card ID.'), { code: 'invalid_card_id', status: 400 }));
  }
  const socketPath = path.join(computerRuntimeDir(cardId, { env }), 'form.sock');
  if (!fs.existsSync(socketPath)) {
    return Promise.reject(Object.assign(new Error(`Form browser is not open for card ${cardId}.`), { code: 'form_not_open', status: 409 }));
  }
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let data = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(Object.assign(new Error('Timed out waiting for form browser response.'), { code: 'form_timeout', status: 504 }));
    }, timeoutMs);
    timer.unref?.();
    conn.setEncoding('utf8');
    conn.once('error', (err) => { clearTimeout(timer); reject(err); });
    conn.on('data', (chunk) => { data += chunk; });
    conn.once('end', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(data.trim())); }
      catch { reject(Object.assign(new Error('Malformed response from form browser.'), { code: 'form_malformed', status: 502 })); }
    });
    conn.once('connect', () => {
      conn.write(JSON.stringify(payload) + '\n');
    });
  });
}

function callSignInSocket(cardId, payload, { env = process.env, timeoutMs = 12_000 } = {}) {
  if (!CARD_ID_RE.test(String(cardId || ''))) {
    return Promise.reject(Object.assign(new Error('Invalid computer card ID.'), { code: 'invalid_card_id', status: 400 }));
  }
  const socketPath = path.join(computerRuntimeDir(cardId, { env }), 'sign-in.sock');
  if (!fs.existsSync(socketPath)) {
    return Promise.reject(Object.assign(new Error(`Sign-in browser is not open for card ${cardId}.`), { code: 'sign_in_not_open', status: 409 }));
  }
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let data = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(Object.assign(new Error('Timed out waiting for sign-in browser response.'), { code: 'sign_in_timeout', status: 504 }));
    }, timeoutMs);
    timer.unref?.();
    conn.setEncoding('utf8');
    conn.once('error', (err) => {
      clearTimeout(timer);
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT') {
        reject(Object.assign(new Error(`Sign-in browser is not open for card ${cardId}.`), { code: 'sign_in_not_open', status: 409 }));
      } else {
        reject(err);
      }
    });
    conn.on('data', (chunk) => {
      data += chunk;
      if (data.length > 16_384) {
        clearTimeout(timer);
        conn.destroy();
        reject(Object.assign(new Error('Oversized response from sign-in browser.'), { code: 'sign_in_malformed', status: 502 }));
      }
    });
    conn.once('end', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(data.trim())); }
      catch { reject(Object.assign(new Error('Malformed response from sign-in browser.'), { code: 'sign_in_malformed', status: 502 })); }
    });
    conn.once('connect', () => {
      conn.write(JSON.stringify(payload) + '\n');
    });
  });
}

export function createComputerCardOps({
  rootDir,
  stateDir = null,
  env = process.env,
  execFileImpl = execFileAsync,
  formSocketCall = null,
  signInSocketCall = null,
  pythonBin = null,
  microVmProbe = null,
} = {}) {
  const hostPy = path.join(rootDir, 'tui', 'computer', 'host.py');
  const resolvedPython = pythonBin || env?.TEHARNESS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const callForm = formSocketCall || ((cardId, payload, opts = {}) => callFormSocket(cardId, payload, { env, ...opts }));
  const callSignIn = signInSocketCall || ((cardId, payload, opts = {}) => callSignInSocket(cardId, payload, { env, ...opts }));
  const probeMicroVm = microVmProbe || (() => probeComputerMicroVmHost(env, stateDir, { verifyDigests: false }));

  const wsName = (workspaceId) => String(workspaceId || 'local');

  function selectCardBackend({ computerCardIsolation = 'auto', preferMicroVm = false } = {}) {
    const policy = normalizeComputerCardIsolation(computerCardIsolation, 'auto');
    if (policy === 'off') {
      throw Object.assign(new Error('Computer cards are disabled in this workspace policy. Change Computer Cards isolation in Workspace Settings to re-enable.'), {
        code: 'computer_cards_disabled',
        status: 403,
      });
    }
    if (policy === 'host-isolated') {
      return { backend: 'host-isolated', policy, microVmReady: false };
    }
    const probe = probeMicroVm();
    if (policy === 'microvm') {
      if (!probe?.ready) {
        const detail = Array.isArray(probe?.reasons) && probe.reasons.length ? probe.reasons.join(' ') : 'KVM MicroVM image not ready.';
        throw Object.assign(new Error(`This workspace requires MicroVM Computer Cards, but the host is not ready: ${detail} Run: teharness microvm build-computer-image`), {
          code: 'computer_microvm_unavailable',
          status: 503,
          probe,
        });
      }
      return { backend: 'microvm', policy, microVmReady: true };
    }
    if (probe?.ready && (preferMicroVm || env?.TEHARNESS_COMPUTER_CARD_AUTO_MICROVM !== '0')) {
      return { backend: 'microvm', policy, microVmReady: true };
    }
    return { backend: 'host-isolated', policy, microVmReady: Boolean(probe?.ready) };
  }

  function assertWorkspaceCard(cardId, workspaceId) {
    if (!CARD_ID_RE.test(String(cardId || ''))) {
      throw Object.assign(new Error('Invalid computer card ID.'), { code: 'invalid_card_id', status: 400 });
    }
    const meta = readCardRequestMeta(cardId, { env });
    if (!meta) {
      throw Object.assign(new Error('This computer card is unavailable or has expired.'), { code: 'card_not_found', status: 404 });
    }
    if (meta.workspace !== wsName(workspaceId)) {
      throw Object.assign(new Error('This computer card belongs to another workspace.'), { code: 'card_workspace_mismatch', status: 403 });
    }
    return meta;
  }

  async function prepareBrowserCard({ url, workspaceId, profileName = null, profileDir = null, computerCardIsolation = 'auto', preferMicroVm = false } = {}) {
    const cleanUrl = normalizeComputerHttpsUrl(url);
    if (!cleanUrl) {
      throw Object.assign(new Error('Provide a valid HTTPS URL without embedded credentials.'), { code: 'invalid_url', status: 400 });
    }
    const chosen = selectCardBackend({ computerCardIsolation, preferMicroVm });
    const args = [hostPy, 'prepare', cleanUrl, '--backend', chosen.backend];
    if (stateDir) args.push('--state-dir', stateDir);
    if (profileName && typeof profileName === 'string') args.push('--profile-name', profileName);
    else if (profileDir && typeof profileDir === 'string') args.push('--profile-dir', profileDir);
    const childEnv = { ...env, TEHARNESS_WORKSPACE_ID: wsName(workspaceId), ...(stateDir ? { TEHARNESS_STATE_DIR: stateDir } : {}) };
    const { stdout } = await execFileImpl(resolvedPython, args, { env: childEnv, encoding: 'utf8', timeout: 20_000, windowsHide: true });
    const cardId = /^\[TEHarness computer: ([a-f0-9]{32})\]$/.exec(String(stdout || '').trim())?.[1];
    if (!cardId) {
      throw Object.assign(new Error('Could not prepare the Computer card on this hub.'), { code: 'prepare_failed', status: 500 });
    }
    if (chosen.backend === 'microvm' && execFileImpl === execFileAsync && env?.TEHARNESS_COMPUTER_EAGER_OPEN !== '0'
        && (!process.env.NODE_TEST_CONTEXT || env?.TEHARNESS_COMPUTER_EAGER_OPEN === '1')) {
      const cardDir = computerRuntimeDir(cardId, { env: childEnv });
      if (fs.existsSync(path.join(cardDir, 'request.json'))) {
        void ensureOpenMicroVmCard({ sessionId: cardId, stateDir, env: childEnv }).catch(() => {});
      }
    }
    return { ok: true, cardId, url: cleanUrl, mode: 'browser', backend: chosen.backend, workspaceId: wsName(workspaceId), directive: `[TEHarness computer: ${cardId}]` };
  }

  async function openFormCard({ url, workspaceId, fromCard = null, computerCardIsolation = 'auto', preferMicroVm = false } = {}) {
    const cleanUrl = normalizeComputerHttpsUrl(url);
    if (!cleanUrl) {
      throw Object.assign(new Error('Provide a valid HTTPS URL without embedded credentials.'), { code: 'invalid_url', status: 400 });
    }
    let srcMeta = null;
    if (fromCard) {
      srcMeta = assertWorkspaceCard(fromCard, workspaceId);
    }
    const requestedPolicy = normalizeComputerCardIsolation(computerCardIsolation, 'auto');
    const inheritHostIsolated = Boolean(
      srcMeta && requestedPolicy === 'auto' && (srcMeta.backend || 'host-isolated') === 'host-isolated',
    );
    const chosen = selectCardBackend({
      computerCardIsolation: inheritHostIsolated ? 'host-isolated' : computerCardIsolation,
      preferMicroVm: inheritHostIsolated ? false : preferMicroVm,
    });
    const args = [hostPy, 'prepare', cleanUrl, '--form', '--backend', chosen.backend];
    if (stateDir) args.push('--state-dir', stateDir);
    if (fromCard) {
      args.push('--from-card', fromCard);
    }
    const childEnv = { ...env, TEHARNESS_WORKSPACE_ID: wsName(workspaceId), ...(stateDir ? { TEHARNESS_STATE_DIR: stateDir } : {}) };
    const { stdout } = await execFileImpl(resolvedPython, args, { env: childEnv, encoding: 'utf8', timeout: 20_000, windowsHide: true });
    const cardId = /^\[TEHarness computer: ([a-f0-9]{32})\]$/.exec(String(stdout || '').trim())?.[1];
    if (!cardId) {
      throw Object.assign(new Error('Could not prepare the form Computer card on this hub.'), { code: 'prepare_form_failed', status: 500 });
    }
    await execFileImpl(resolvedPython, [hostPy, 'open-form', cardId], { env: childEnv, encoding: 'utf8', timeout: 75_000, windowsHide: true });
    return { ok: true, cardId, url: cleanUrl, mode: 'form', backend: chosen.backend, workspaceId: wsName(workspaceId), directive: `[TEHarness computer: ${cardId}]` };
  }

  async function inspectFormCard({ cardId, workspaceId } = {}) {
    const meta = assertWorkspaceCard(cardId, workspaceId);
    const signInExited = Boolean(meta.dir && fs.existsSync(path.join(meta.dir, 'browser-exited')));
    if (!meta.formOpen && !meta.closed && !signInExited && (meta.signInOpen || (meta.assisted && !meta.form && typeof signInSocketCall === 'function'))) {
      const obs = await callSignIn(cardId, { action: 'observe' });
      // Inspection is provider-facing: never expose a callback URL (it can
      // carry the authorization code) or a code field.
      if (obs && typeof obs === 'object') { delete obs.callbackUrl; delete obs.code; }
      const signInState = typeof obs?.state === 'string' ? obs.state : 'unverified';
      return {
        ok: true,
        cardId,
        mode: 'sign-in',
        url: (typeof obs?.url === 'string' && obs.url) ? obs.url : (meta.url || null),
        backend: meta.backend || 'host-isolated',
        formOpen: false,
        signInOpen: true,
        signInState,
        observation: obs,
        hasUsernameField: Boolean(obs?.username),
        hasPasswordField: Boolean(obs?.password),
        hasChallenge: signInState === 'challenge',
        hasPasskey: signInState === 'passkey',
        needsSignInHint: ['login_required', 'challenge', 'passkey'].includes(signInState),
        fields: [],
        note: 'This is an open sign-in Computer Card (read-only sign-in observation). To inspect or fill general forms using this authenticated session, call computer_open(mode="form", from_card=cardId).',
      };
    }
    const reply = await callForm(cardId, { action: 'inspect' });
    return { ok: Boolean(reply?.ok !== false), cardId, ...reply };
  }

  async function fillFormCard({ cardId, workspaceId, steps } = {}) {
    assertWorkspaceCard(cardId, workspaceId);
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 200) {
      throw Object.assign(new Error('Provide a non-empty array of form fill steps.'), { code: 'invalid_steps', status: 400 });
    }
    const reply = await callForm(cardId, { action: 'fill', steps });
    return { ok: Boolean(reply?.ok !== false), cardId, ...reply };
  }

  async function navigateFormCard({ cardId, workspaceId, url } = {}) {
    assertWorkspaceCard(cardId, workspaceId);
    const cleanUrl = normalizeComputerHttpsUrl(url);
    if (!cleanUrl) {
      throw Object.assign(new Error('Provide a valid HTTPS destination URL without credentials.'), { code: 'invalid_url', status: 400 });
    }
    const reply = await callForm(cardId, { action: 'navigate', url: cleanUrl });
    return { ok: Boolean(reply?.ok !== false), cardId, url: cleanUrl, ...reply };
  }

  async function screenshotFormCard({ cardId, workspaceId } = {}) {
    assertWorkspaceCard(cardId, workspaceId);
    const dir = path.join(os.tmpdir(), 'teharness-card-shots');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const outPath = path.join(dir, `card-${cardId}-${crypto.randomBytes(6).toString('hex')}.png`);
    const reply = await callForm(cardId, { action: 'screenshot', path: outPath });
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(outPath).size; } catch {}
    if (sizeBytes === 0 && reply?.ok !== false && typeof reply?.base64 === 'string' && reply.base64) {
      const buf = Buffer.from(reply.base64, 'base64');
      fs.writeFileSync(outPath, buf, { mode: 0o600 });
      sizeBytes = buf.length;
    }
    const { base64: _b64, ...rest } = (reply && typeof reply === 'object') ? reply : {};
    return { ok: Boolean(reply?.ok !== false), cardId, path: outPath, sizeBytes, ...rest };
  }

  async function pdfFormCard({ cardId, workspaceId, displayHeaderFooter = true, printBackground = true, landscape = false } = {}) {
    assertWorkspaceCard(cardId, workspaceId);
    const reply = await callForm(cardId, {
      action: 'pdf',
      displayHeaderFooter: displayHeaderFooter !== false,
      printBackground: printBackground !== false,
      landscape: Boolean(landscape),
    }, { timeoutMs: 45_000 });
    if (!reply || reply.ok === false || typeof reply.base64 !== 'string' || !reply.base64) {
      return { ok: false, cardId, error: reply?.error || 'pdf_failed', message: reply?.message || 'PDF capture failed.' };
    }
    const buf = Buffer.from(reply.base64, 'base64');
    if (buf.length < 5 || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      return { ok: false, cardId, error: 'invalid_pdf_output', message: 'Browser did not return a valid PDF document.' };
    }
    const dir = path.join(os.tmpdir(), 'teharness-card-pdfs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const outPath = path.join(dir, `card-${cardId}-${crypto.randomBytes(6).toString('hex')}.pdf`);
    fs.writeFileSync(outPath, buf, { mode: 0o600 });
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return { ok: true, cardId, path: outPath, sizeBytes: buf.length, sha256, mime: 'application/pdf' };
  }

  async function closeCard({ cardId, workspaceId } = {}) {
    assertWorkspaceCard(cardId, workspaceId);
    const childEnv = { ...env, TEHARNESS_WORKSPACE_ID: wsName(workspaceId) };
    await execFileImpl(resolvedPython, [hostPy, 'close', cardId], { env: childEnv, encoding: 'utf8', timeout: 20_000, windowsHide: true });
    return { ok: true, cardId, closed: true };
  }

  function cardStatus({ cardId, workspaceId, trackedCards = [] } = {}) {
    if (cardId) {
      const meta = assertWorkspaceCard(cardId, workspaceId);
      return {
        ok: true,
        card: {
          cardId: meta.cardId,
          url: meta.url,
          mode: meta.form ? 'form' : (meta.assisted ? 'sign-in' : 'browser'),
          backend: meta.backend || 'host-isolated',
          ready: meta.ready,
          closed: meta.closed,
          formOpen: meta.formOpen,
          signInOpen: meta.signInOpen,
        },
      };
    }
    const seen = new Set();
    const cards = [];
    for (const entry of (Array.isArray(trackedCards) ? trackedCards : [])) {
      if (!entry?.cardId || seen.has(entry.cardId)) continue;
      seen.add(entry.cardId);
      const meta = readCardRequestMeta(entry.cardId, { env });
      cards.push({
        cardId: entry.cardId,
        url: meta?.url || entry.url || null,
        mode: entry.mode || (meta?.form ? 'form' : (meta?.assisted ? 'sign-in' : 'browser')),
        backend: meta?.backend || entry.backend || 'host-isolated',
        ready: Boolean(meta?.ready),
        closed: Boolean(meta?.closed),
        formOpen: Boolean(meta?.formOpen),
        signInOpen: Boolean(meta?.signInOpen),
      });
    }
    const targetWs = wsName(workspaceId);
    try {
      const runtimeRoot = path.dirname(computerRuntimeDir('0'.repeat(32), { env }));
      if (fs.existsSync(runtimeRoot)) {
        for (const name of fs.readdirSync(runtimeRoot)) {
          if (!CARD_ID_RE.test(name) || seen.has(name)) continue;
          const meta = readCardRequestMeta(name, { env });
          if (!meta || meta.closed || !meta.ready) continue;
          if (wsName(meta.workspace) !== targetWs) continue;
          const dir = path.join(runtimeRoot, name);
          const hasLiveSocket = Boolean(meta.formOpen || meta.signInOpen || fs.existsSync(path.join(dir, 'rfb')));
          if (!hasLiveSocket) continue;
          if (fs.existsSync(path.join(dir, 'browser-exited'))) continue;
          seen.add(name);
          cards.push({
            cardId: name,
            url: meta.url || null,
            mode: meta.form ? 'form' : (meta.assisted ? 'sign-in' : 'browser'),
            backend: meta.backend || 'host-isolated',
            ready: Boolean(meta.ready),
            closed: false,
            formOpen: Boolean(meta.formOpen),
            signInOpen: Boolean(meta.signInOpen),
          });
        }
      }
    } catch {
      // Best-effort live workspace card discovery.
    }
    return { ok: true, cards };
  }

  return Object.freeze({
    assertWorkspaceCard,
    selectCardBackend,
    probeMicroVm,
    prepareBrowserCard,
    openFormCard,
    inspectFormCard,
    fillFormCard,
    navigateFormCard,
    screenshotFormCard,
    pdfFormCard,
    closeCard,
    cardStatus,
  });
}
