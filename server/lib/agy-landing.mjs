#!/usr/bin/env node
// Queued messages land in a running Antigravity (agy) turn right before its next model request; nothing is stopped.
//
// agy runs PreInvocation hooks before each model request and adds the steps that a hook returns to its conversation.
// The hub installs this file as such a hook. While messages wait for a lead, the hub keeps a small private file with its
// address and a token for this one run; the hook then asks the hub and passes the messages on. Without that file the
// hook does nothing, also in sessions that TEHarness did not start. Whenever anything goes wrong, agy simply goes on.
//
// agy writes every step of a conversation to its transcript file, those of hooks included, before it asks the model. The
// hub reads there what became of a message (landing-record.mjs).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveStableReleasePath, shellQuote } from './agy-schedule-hook.mjs';

export const AGY_LANDING_HOOK_PATH = path.resolve(fileURLToPath(import.meta.url));
export const AGY_LANDING_HOOK_ENTRY_NAME = 'teharness-agy-landing';
const OFFER_ENV = 'TEHARNESS_AGY_LANDING_FILE';
const HOOK_TIMEOUT_SEC = 10;
const HUB_ANSWER_MS = 8_000;
// The hub lands nothing for a question older than this: the hook may have given up on the answer already.
export const LANDING_QUESTION_MAX_AGE_MS = 5_000;

export function buildAgyLandingHooksObject({ nodePath = process.execPath, hookPath = AGY_LANDING_HOOK_PATH, platform = process.platform } = {}) {
  const run = `${shellQuote(nodePath)} ${shellQuote(resolveStableReleasePath(hookPath))}`;
  // agy asks before every single model request, so the shell looks for the file before it starts Node.
  const command = platform === 'win32' ? run : `if [ -s "$${OFFER_ENV}" ]; then ${run} || echo '{}'; else echo '{}'; fi`;
  return { PreInvocation: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SEC }] };
}

/** The private file that tells the hook of one run where to ask. It exists only while the offer is open. */
export function createLandingOffer(file, url) {
  const token = randomBytes(24).toString('hex');
  let isOpen = null;
  return {
    file,
    get isOpen() { return Boolean(isOpen); },
    set(open) {
      if (open === isOpen) return;
      try {
        if (open) {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          const next = `${file}.next`;
          fs.rmSync(next, { force: true });
          fs.writeFileSync(next, JSON.stringify({ url, token }), { flag: 'wx', mode: 0o600 });
          fs.renameSync(next, file);
        } else {
          fs.rmSync(file, { force: true });
        }
        isOpen = open;
      } catch { /* A full or read-only disk: the messages go on waiting, and the next call tries again. */ }
    },
    accepts(authorization) {
      const given = Buffer.from(String(authorization || ''));
      const wanted = Buffer.from(`Bearer ${token}`);
      return given.length === wanted.length && timingSafeEqual(given, wanted);
    },
  };
}

/** The answer for agy: results of finished work as information, messages as what they are. */
export function landingSteps(blocks) {
  return { injectSteps: blocks.map(({ text, result }) => (result ? { systemMessage: { systemMessage: text } } : { userMessage: text })) };
}

async function askHub() {
  const { url, token } = JSON.parse(fs.readFileSync(process.env[OFFER_ENV], 'utf8'));
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const { conversationId, initialNumSteps, invocationNum, transcriptPath } = JSON.parse(raw);
  const question = JSON.stringify({ conversationId, initialNumSteps, invocationNum, transcriptPath, askedAt: Date.now() });
  const answer = await new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST', agent: false, signal: AbortSignal.timeout(HUB_ANSWER_MS),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(question), authorization: `Bearer ${token}` },
    }, async (res) => {
      try {
        let body = '';
        res.setEncoding('utf8');
        for await (const chunk of res) body += chunk;
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
    req.end(question);
  });
  // agy refuses an answer with fields it does not know.
  return Array.isArray(answer.injectSteps) ? { injectSteps: answer.injectSteps } : {};
}

function isMainScript() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(AGY_LANDING_HOOK_PATH);
  } catch {
    return false;
  }
}

if (isMainScript()) askHub().catch(() => ({})).then((answer) => process.stdout.write(`${JSON.stringify(answer)}\n`));
