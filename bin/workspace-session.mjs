import { execFile } from 'node:child_process';
import { constants, promises as fs, realpathSync } from 'node:fs';
import {installedStateDirectory} from '../server/lib/state-migration.mjs';
import {hubAuthHeaders} from '../server/lib/operator-auth.mjs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const hubStateDirectory = () => installedStateDirectory(fileURLToPath(new URL('../', import.meta.url)));
export async function workspaceProfile(file) {
  file ??= path.join(hubStateDirectory(), 'workspace-session.json');
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await handle.stat();
    const wrongOwner = process.platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid();
    const looseMode = process.platform !== 'win32' && (st.mode & 0o077);
    if (!st.isFile() || wrongOwner || looseMode) throw Error('Workspace profile must be private to the current OS user.');
    const value = JSON.parse(await handle.readFile('utf8'));
    const u = new URL(value.harnessOrigin);
    if (u.origin !== value.harnessOrigin || u.protocol !== 'http:' || u.hostname !== '127.0.0.1' ||
        !u.port || !/^[a-z0-9_-]{1,64}$/.test(value.instance) || !path.isAbsolute(value.ctl)) throw Error('Invalid native workspace profile.');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { await handle?.close(); }
}

async function ctl(profile, action) {
  try {
    const { stdout } = await run(process.execPath, [profile.ctl, action, '--instance', profile.instance], { timeout:8000, maxBuffer:16384 });
    return stdout.trim();
  } catch { throw Error('TECI could not open the configured workspace profile.'); }
}

export async function nativeSession(profile) {
  const spec = JSON.parse(await ctl(profile, 'describe'));
  if (spec.instance !== profile.instance || !Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) throw Error('TECI returned an invalid local port.');
  const origin = 'http://127.0.0.1:' + spec.port;
  const ticket = await ctl(profile, 'ticket');
  const response = await fetch(origin + '/auth/exchange', {
    method:'POST', redirect:'error', headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({ticket}), signal:AbortSignal.timeout(8000)
  });
  if (!response.ok) throw Error('TECI declined the local workspace session.');
  const expected = 'tesi_local_' + profile.instance + '=';
  const cookie = response.headers.getSetCookie().map(value => value.split(';',1)[0]).find(value => value.startsWith(expected));
  if (!cookie || !/^[A-Za-z0-9_-]+$/.test(cookie.slice(expected.length))) throw Error('TECI returned an invalid workspace session.');
  return cookie;
}

// WebKit has a private cookie jar. Give it only a handle the workspace API understands.
export async function desktopHandle(origin) {
  const profile = await workspaceProfile();
  if (!profile || origin !== profile.harnessOrigin) return '';
  const cookie = await nativeSession(profile);
  // Operator sign-in (server/lib/operator-auth.mjs): this helper runs as the hub's owner, reads the hub's token
  // from its state folder, and sends it only after the hub proves it holds it. The TECI cookie identifies the
  // workspace session; the token authorizes the call.
  const auth = await hubAuthHeaders(origin, { stateDir: hubStateDirectory() });
  const response = await fetch(origin + '/api/workspace-files/session', {
    method:'POST', headers:{...auth, Origin:origin, Cookie:cookie}, redirect:'error', signal:AbortSignal.timeout(10000)
  });
  if (!response.ok) throw Error('Workspace session refused.');
  const data = await response.json();
  if (!/^[A-Za-z0-9_-]{43}$/.test(data.handle)) throw Error('Invalid workspace session.');
  return data.handle;
}

const isDirectWorkspaceSessionEntry = process.argv[1] && (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); }
})();
if (isDirectWorkspaceSessionEntry) {
  try { process.stdout.write(await desktopHandle(process.argv[2])); }
  catch { process.exitCode = 1; }
}

let session, sessionProfile;
export async function workspaceFetch(url, options = {}) {
  const u = new URL(url);
  const profile = await workspaceProfile();
  if (!profile || u.origin !== profile.harnessOrigin) return fetch(u, options);
  if (!/^\/api\/workspace-files(?:\/[a-zA-Z0-9_-]+\/folders)?$/.test(u.pathname)) throw Error('Workspace session requested outside workspace routes.');
  const identity = JSON.stringify([profile.instance, profile.ctl, profile.harnessOrigin]);
  if (identity !== sessionProfile) { session = undefined; sessionProfile = identity; }
  if (!session) session = nativeSession(profile).catch(err => { session = undefined; throw err; });
  const headers = new Headers(options.headers);
  headers.set('Cookie', await session);
  headers.set('Origin', u.origin);
  const result = await fetch(u, {...options, headers, redirect:'error'});
  if (result.status === 401) session = undefined;
  return result;
}
