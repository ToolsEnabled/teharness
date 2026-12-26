// Real CLI fixture with a private working directory and no inherited account or
// routing configuration. Only the absolute Node binary is available to the hub.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const LOCAL_TEST_URL = 'http://127.0.0.1:9';
export const cliPath = root => path.join(root, 'bin', 'teharness.mjs');

export function previewEnv(dir, extra = {}) {
  return {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: dir,
    USERPROFILE: dir,
    PATH: dir,
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    NO_PROXY: '127.0.0.1',
    PYTHONDONTWRITEBYTECODE: '1',
    TEHARNESS_STATE_DIR: dir,
    TECI_LOCAL_URL: LOCAL_TEST_URL,
    TECI_API_URL: `${LOCAL_TEST_URL}/api/v1/teci`,
    ...extra,
  };
}

export async function temporaryState(operation, root = os.tmpdir()) {
  const dir = await fs.mkdtemp(path.join(root, '.feature-lock-state-'));
  try {
    return await operation(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

// The preview hub starts as a new install, so its API needs the operator token (server/lib/operator-auth.mjs).
// The fixture reads it from the private state folder, like any TEHarness program on the computer.
const previewTokens = new Map(); // hub origin -> operator token

export async function readPreviewToken(dir) {
  try {
    const value = (await fs.readFile(path.join(dir, 'operator-token'), 'utf8')).trim();
    return /^thop_[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function operatorHeaders(url) {
  const token = previewTokens.get(new URL(url).origin);
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** A one-time address that signs a browser in to the preview hub. */
export async function signedInUrl(url) {
  const reply = await request(url, '/api/operator/login-code', { method: 'POST' });
  if (reply.status !== 200) return url;
  return JSON.parse(reply.bytes.toString('utf8')).url || url;
}

export function request(url, route, { body, headers = {}, ...options } = {}) {
  // Match curl's request-to-body measurement using Node's native HTTP client.
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(route, url), {
      signal: AbortSignal.timeout(3000), ...options, headers: { ...operatorHeaders(url), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        const ms = performance.now() - started;
        resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks), ms });
      });
    });
    req.once('error', reject);
    req.end(body);
  });
}

export async function jsonRequest(url, route, options) {
  const reply = await request(url, route, options);
  assert.match(reply.headers['content-type'] || '', /^application\/json\b/, `${route} must return JSON`);
  return { ...reply, json: JSON.parse(reply.bytes.toString('utf8')) };
}

export function settings(url, body, headers) {
  return jsonRequest(url, '/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

export async function withPreview(root, dir, operation, {
  args = [], env = {}, onPid = () => {},
} = {}) {
  const child = fork(cliPath(root), ['serve', '--host', '127.0.0.1', '--port', '0', ...args], {
    cwd: dir, env: previewEnv(dir, env), stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  // Register completion immediately so a quick exit or spawn error is observed.
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const listening = await new Promise((resolve, reject) => {
      // The process can be scheduled late on a busy machine. HTTP and feature
      // latency are measured separately after the hub reports its address.
      const deadline = setTimeout(() => reject(new Error('Preview hub did not report its address within 30 seconds')), 30000);
      const finish = (callback, value) => { clearTimeout(deadline); callback(value); };
      child.once('message', msg => finish(resolve, msg.listening));
      child.once('error', err => finish(reject, err));
      child.once('exit', code => finish(reject, new Error(`Preview hub exited ${code}: ${stderr.trim()}`)));
    });
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(listening), 'Preview process returned a loopback address');
    const token = await readPreviewToken(dir);
    if (token) previewTokens.set(new URL(listening).origin, token);
    onPid(child.pid, listening);
    return await operation(listening);
  } finally {
    // On Windows SIGTERM is forceful. Wait for the normal initial state write before
    // shutdown in any test that needs to restart on the same state.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const shutdown = AbortSignal.timeout(3000);
      try {
        await once(child, 'close', { signal: shutdown });
      } catch (err) {
        if (!shutdown.aborted) throw err;
        child.kill('SIGKILL');
      }
    }
    await closed;
  }
}

export async function waitFor(check, description, timeout = 3000) {
  const end = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(20);
  } while (performance.now() < end);
  assert.fail(`Timed out waiting for ${description}`);
}
