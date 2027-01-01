/**
 * computers.mjs — the computers a lead can run on.
 *
 * "This computer" (id "local") always exists. Others are added by the user with a name and an SSH
 * target from their own ssh configuration, and are stored in the harness state folder
 * (computers.json, mode 0600). Nothing machine-specific lives in shipped code.
 *
 * A probe is read-only: it connects with BatchMode (never prompts) and a 10 s timeout and reports
 * whether the computer answered, which of the four CLIs are installed, its home folder and, when
 * asked, whether a folder exists. A failed probe says "could not be checked"; it claims nothing
 * about the computer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseLocalJson, replacePrivateFile, replacePrivateFileIfCurrent } from './local-json.mjs';

import { runProcess, RUN_OUTCOME, scrubEnvForSubscriptionCli } from './safety-guard.mjs';
import {
  validateSshTarget,
  sshArgv,
  buildProbeCommand,
  parseProbeOutput,
  REMOTE_CLI_BINS,
  SSH_CONNECT_TIMEOUT_SEC,
} from './remote-shell.mjs';

export const LOCAL_COMPUTER_ID = 'local';
export const LOCAL_COMPUTER_NAME = 'This computer';
export const BIN_TO_VENDOR = Object.freeze({
  agy: 'antigravity',
  codex: 'codex',
  grok: 'grok',
  claude: 'claude',
});
export const VENDOR_TO_BIN = Object.freeze({
  antigravity: 'agy',
  codex: 'codex',
  grok: 'grok',
  claude: 'claude',
});
const VENDOR_ORDER = Object.freeze(['antigravity', 'claude', 'codex', 'grok']);

export function vendorsFromClis(clis) {
  if (!clis || typeof clis !== 'object') return [];
  return VENDOR_ORDER.filter((vendor) => Boolean(clis[VENDOR_TO_BIN[vendor]]));
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_COMPUTERS = 32;

function cleanName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  return name.slice(0, 40);
}

function slugFor(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'computer';
}

function publicProbe(probe) {
  if (!probe || typeof probe !== 'object') return null;
  return {
    at: probe.at || null,
    reachable: probe.reachable === true,
    resources: probe.reachable && probe.resources ? { ...probe.resources } : null,
    clis: probe.clis && typeof probe.clis === 'object' ? { ...probe.clis } : null,
    home: typeof probe.home === 'string' ? probe.home : null,
    folder: typeof probe.folder === 'string' ? probe.folder : null,
    folderExists: typeof probe.folderExists === 'boolean' ? probe.folderExists : null,
    error: typeof probe.error === 'string' ? probe.error : null,
    elapsedMs: Number.isFinite(probe.elapsedMs) ? probe.elapsedMs : null,
  };
}

export function createComputersStore({
  stateDir,
  accessPath = file => file,
  sshCommand = 'ssh',
  runImpl = runProcess,
  probeTimeoutMs = (SSH_CONNECT_TIMEOUT_SEC + 2) * 1000,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  const sshPath = path.join(stateDir, 'ssh-computers.json');
  const legacyPath = path.join(stateDir, 'computers.json');
  let filePath = legacyPath;
  let computers = [];
  let loadError = null;
  const pendingProbes = new Map();
  // Bumped when a computer's address changes or it is removed: earlier checks no longer describe it.
  const targetEpochs = new Map();
  const bumpTarget = (id) => targetEpochs.set(id, (targetEpochs.get(id) || 0) + 1);
  let probeWrites = Promise.resolve();

  function load() {
    loadError = null;
    let raw;
    let source = filePath;
    try {
      source = fs.lstatSync(accessPath(sshPath), { throwIfNoEntry: false }) ? sshPath : legacyPath;
      filePath = source;
      raw = fs.readFileSync(accessPath(source));
    } catch (err) {
      if (err.code === 'STATE_DIRECTORY_MOVED' || err.code === 'HUB_CLOSED') throw err;
      if (err.code === 'ENOENT' && !fs.lstatSync(accessPath(source), { throwIfNoEntry: false })) {
        computers = [];
      } else {
        loadError = { ok: false, status: 503, error: 'computers_file_unreadable',
          message: `computers.json could not be read (${err.code || 'error'})` };
      }
      return;
    }
    try {
      const data = parseLocalJson(raw);
      if (!Array.isArray(data?.computers)) throw new Error('Missing computers list');
      if (data.version != null && data.version !== 1) throw new Error('Unsupported computer list version');
      // A previous bundled Fleet release used the SSH registry's filename.
      if (source === legacyPath && typeof data.localComputerId === 'string' &&
          data.computers.every(row => typeof row?.computerId === 'string' && !('id' in row))) {
        filePath = sshPath;
        computers = [];
        return;
      }
      const loaded = [];
      for (const c of data.computers) {
        if (!ID_RE.test(c?.id || '') || typeof c?.id !== 'string' || c.id === LOCAL_COMPUTER_ID ||
            loaded.some(row => row.id === c.id)) throw new Error('Invalid or repeated computer id');
        const v = validateSshTarget(c.sshTarget);
        const name = cleanName(c.name);
        if (!v.ok || !name) throw new Error('Invalid computer');
        if (c.allowWorkers !== undefined && typeof c.allowWorkers !== 'boolean') throw new Error('Invalid allowWorkers');
        loaded.push({ id: c.id, name, sshTarget: v.target, addedAt: c.addedAt || null, allowWorkers: c.allowWorkers !== false, probe: publicProbe(c.probe) });
      }
      computers = loaded;
      return raw;
    } catch {
      loadError = { ok: false, status: 409, error: 'computers_file_invalid',
        message: 'computers.json does not contain a valid computer list. Restore the file and retry.' };
    }
  }

  function save(next) {
    try {
      fs.mkdirSync(accessPath(stateDir), { recursive: true });
      replacePrivateFile(filePath, JSON.stringify({ version: 1, computers: next }, null, 2) + '\n', accessPath);
    } catch (err) {
      throw Object.assign(new Error('Could not save the computer list. Check the state folder and retry.', { cause: err }),
        { status: 503, code: err.code || 'computers_file_not_saved' });
    }
    computers = next;
  }

  function get(id) {
    if (!id || id === LOCAL_COMPUTER_ID) return null;
    return computers.find((c) => c.id === id) || null;
  }

  function exists(id) {
    return !id || id === LOCAL_COMPUTER_ID || Boolean(get(id));
  }

  function displayName(id) {
    if (!id || id === LOCAL_COMPUTER_ID) return LOCAL_COMPUTER_NAME;
    return get(id)?.name || id;
  }

  function list() {
    if (loadError) load();
    return computers.map((c) => ({ ...c, local: false, probe: publicProbe(c.probe) }));
  }

  function upsert(body = {}) {
    load();
    if (loadError) return loadError;
    const name = cleanName(body.name);
    if (!name) return { ok: false, status: 400, error: 'name_required', message: 'Give the computer a name.' };
    const v = validateSshTarget(body.sshTarget);
    if (!v.ok) return { ok: false, status: 400, error: v.error, message: v.message };
    if (name.toLowerCase() === LOCAL_COMPUTER_NAME.toLowerCase()) {
      return { ok: false, status: 400, error: 'name_reserved', message: '"This computer" is the name of the computer TEHarness runs on.' };
    }
    const existing = body.id ? get(body.id) : null;
    if (body.id && !existing) return { ok: false, status: 404, error: 'computer_not_found', message: 'No computer with that id.' };
    if (computers.some((c) => c !== existing && c.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, status: 409, error: 'name_taken', message: `A computer named "${name}" already exists.` };
    }
    if (existing) {
      const targetChanged = existing.sshTarget !== v.target;
      const allowWorkers = typeof body.allowWorkers === 'boolean' ? body.allowWorkers : existing.allowWorkers !== false;
      const changed = { ...existing, name, sshTarget: v.target, allowWorkers, probe: targetChanged ? null : existing.probe };
      save(computers.map(c => c === existing ? changed : c));
      if (targetChanged) { pendingProbes.delete(existing.id); bumpTarget(existing.id); }
      return { ok: true, computer: { ...changed } };
    }
    if (computers.length >= MAX_COMPUTERS) return { ok: false, status: 409, error: 'too_many_computers', message: `At most ${MAX_COMPUTERS} computers.` };
    let id = slugFor(name);
    if (id === LOCAL_COMPUTER_ID) id = 'local-2';
    let n = 2;
    const base = id;
    while (computers.some((c) => c.id === id)) id = `${base}-${n++}`;
    const allowWorkers = typeof body.allowWorkers === 'boolean' ? body.allowWorkers : true;
    const computer = { id, name, sshTarget: v.target, addedAt: new Date().toISOString(), allowWorkers, probe: null };
    save([...computers, computer]);
    return { ok: true, computer: { ...computer } };
  }

  function setAllowWorkers(id, allowWorkers) {
    load();
    if (loadError) return loadError;
    if (typeof allowWorkers !== 'boolean') {
      return { ok: false, status: 400, error: 'invalid_allow_workers', message: 'allowWorkers must be true or false.' };
    }
    const existing = get(id);
    if (!existing) return { ok: false, status: 404, error: 'computer_not_found', message: 'No computer with that id.' };
    const updated = { ...existing, allowWorkers };
    save(computers.map(c => c === existing ? updated : c));
    return { ok: true, computer: { ...updated, local: false, probe: publicProbe(updated.probe) } };
  }

  function remove(id, { inUseBy = [] } = {}) {
    load();
    if (loadError) return loadError;
    if (!id || id === LOCAL_COMPUTER_ID) return { ok: false, status: 400, error: 'local_protected', message: 'This computer cannot be removed.' };
    const idx = computers.findIndex((c) => c.id === id);
    if (idx < 0) return { ok: false, status: 404, error: 'computer_not_found', message: 'No computer with that id.' };
    if (inUseBy.length) {
      return { ok: false, status: 409, error: 'computer_in_use', message: `Leads still run on this computer: ${inUseBy.join(', ')}. Close them first.` };
    }
    save(computers.filter(c => c.id !== id));
    pendingProbes.delete(id);
    bumpTarget(id);
    return { ok: true, removedId: id };
  }

  // Snapshot the on-disk computer list so a caller can roll the durable
  // delete back if a later catalog save fails.
  function snapshot() {
    load();
    let raw = null;
    try { raw = fs.readFileSync(accessPath(filePath)); } catch { raw = null; }
    return { filePath, raw, computers: JSON.parse(JSON.stringify(computers)) };
  }

  function restore(snap) {
    if (!snap) return false;
    try {
      if (snap.raw) {
        fs.mkdirSync(accessPath(stateDir), { recursive: true });
        replacePrivateFile(snap.filePath, snap.raw.toString('utf8'), accessPath);
      }
      computers = JSON.parse(JSON.stringify(snap.computers || []));
      return true;
    } catch {
      return false;
    }
  }

  async function probe(id, { folder = null, recheck = false } = {}) {
    load();
    if (loadError) return loadError;
    const computer = get(id);
    if (!computer) return { ok: false, status: 404, error: 'computer_not_found', message: 'No computer with that id.' };
    const request = Symbol();
    pendingProbes.set(id, request);
    const started = Date.now();
    const target = computer.sshTarget;
    const epoch = targetEpochs.get(id) || 0;
    const sameTarget = (c) => Boolean(c) && c.sshTarget === target && c.addedAt === computer.addedAt && (targetEpochs.get(id) || 0) === epoch;
    const env = scrubEnvForSubscriptionCli(process.env);
    let res;
    try {
      res = await runImpl(sshCommand, sshArgv(target, buildProbeCommand(folder)), {
        env, timeoutMs: probeTimeoutMs, maxOutputBytes: 16 * 1024,
      });
    } catch (err) {
      res = { error: err };
    }
    const parsed = res.outcome === RUN_OUTCOME.SUCCESS ? parseProbeOutput(res.stdout) : { ok: false };
    const elapsedMs = Date.now() - started;
    let result;
    if (parsed.ok) {
      result = {
        at: new Date().toISOString(),
        reachable: true,
        resources: parsed.resources || null,
        clis: parsed.clis,
        home: parsed.home,
        folder: folder || null,
        folderExists: folder ? parsed.folderExists : null,
        error: null,
        elapsedMs,
      };
    } else {
      const errLine = String(res.stderr || res.error?.message || '')
        .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-1)[0] || '';
      const why = res.timedOut
        ? `No answer within ${Math.round(probeTimeoutMs / 1000)} s.`
        : (errLine ? errLine.slice(0, 200) : `ssh exited with code ${res.exitCode ?? 'none'}.`);
      result = {
        at: new Date().toISOString(),
        reachable: false,
        clis: null,
        home: null,
        folder: folder || null,
        folderExists: null,
        error: `Could not be checked: ${why}`,
        elapsedMs,
      };
    }
    // Run network checks concurrently, serialize only commits to the shared
    // registry. Manual edits and later checks stay live during a slow flush.
    const commit = async () => {
      const superseded = { ok: false, status: 409, error: 'computer_probe_superseded',
        message: 'The computer changed or a newer check started. Refresh to see its current status.' };
      // A status saved at or after this check started is at least as current as this check.
      const savedSince = (c) => Boolean(c?.probe?.at && Date.parse(c.probe.at) >= started);
      for (let attempt = 0; attempt < 3; attempt++) {
        const ownsStatus = pendingProbes.get(id) === request;
        if (!ownsStatus) {
          // A newer check of the same computer is running. Unless the computer itself changed, this check is
          // still a fresh answer for its own caller (its folder may differ).
          load();
          if (loadError) return loadError;
          const now = get(id);
          if (!sameTarget(now)) return superseded;
          if (savedSince(now)) {
            // The newer check already saved. Prefer its reachable answer over this check's failure.
            // The newer check saw it reachable but did not check this folder: check once more.
            if (!result.reachable && now.probe.reachable && folder && now.probe.folder !== folder && !recheck) return { recheck: true };
            const useSaved = !result.reachable && now.probe.reachable && (!folder || now.probe.folder === folder);
            return { ok: true, computer: { ...now }, probe: useSaved ? now.probe : publicProbe(result), saved: false };
          }
          // Nothing newer is saved yet: save this answer so the status is never empty; the newer check replaces it.
        }
        const before = load();
        if (loadError) return loadError;
        const current = get(id);
        if (!before || !sameTarget(current)) return superseded;
        if (!ownsStatus && savedSince(current)) continue;
        const updated = { ...current, probe: publicProbe(result) };
        const next = computers.map(c => c === current ? updated : c);
        const path = filePath;
        try {
          const contents = JSON.stringify({ version: 1, computers: next }, null, 2) + '\n';
          const saved = await replacePrivateFileIfCurrent(path, contents, accessPath, () => {
            if (ownsStatus && pendingProbes.get(id) !== request) return false;
            const latest = load();
            return path === filePath && latest?.equals(before);
          }, () => { computers = next; });
          if (!saved) continue;
          return { ok: true, computer: { ...updated }, probe: updated.probe };
        } catch (err) {
          return { ok: false, status: 503, error: err.code || 'computers_file_not_saved',
            message: 'Could not save the computer list. Check the state folder and retry.' };
        }
      }
      return loadError || superseded;
    };
    const saved = probeWrites.then(commit);
    probeWrites = saved.catch(() => {});
    let out;
    try {
      out = await saved;
    } finally {
      if (pendingProbes.get(id) === request) pendingProbes.delete(id);
    }
    return out?.recheck ? probe(id, { folder, recheck: true }) : out;
  }

  function isProbing(id) {
    return pendingProbes.has(id);
  }

  /** CLIs known to exist on a computer: local from PATH (passed in), remote from the last probe. */
  function cliInstalled(id, bin, localDetect) {
    if (!id || id === LOCAL_COMPUTER_ID) return Boolean(localDetect?.(bin));
    const p = get(id)?.probe;
    if (!p || !p.reachable || !p.clis) return null;
    return Boolean(p.clis[bin]);
  }

  load();

  return {
    filePath,
    reload: load,
    getLoadError: () => loadError?.message || null,
    get,
    exists,
    displayName,
    list,
    upsert,
    setAllowWorkers,
    remove,
    snapshot,
    restore,
    probe,
    isProbing,
    cliInstalled,
    REMOTE_CLI_BINS,
  };
}
