/**
 * host.mjs — the /screen-control host: grants, single-holder control, queue,
 * idle release, audit. Ported in spirit from ToolsEnabled 1.0.50
 * screen-control-host.cjs, rewritten dependency-free and Electron-free.
 *
 * Containment contract:
 *   - The host owns NOTHING outside its state directory (grants, audit log).
 *   - Every action is serialized through one queue; one holder at a time.
 *   - Revocation is fail-closed: a failed revoke never lets access continue.
 *   - Idle release returns the desktop to the person automatically.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SCREEN_ERROR_CODES, screenError, asScreenError } from './errors.mjs';
import { createScreenPermissions } from './permissions.mjs';

const MAX_QUEUE = 32;
const DEFAULT_IDLE_RELEASE_MS = 90_000;
const ACTIONS = Object.freeze(['acquire', 'release', 'screenshot', 'list_windows', 'window_geometry', 'activate', 'move', 'click', 'drag', 'scroll', 'type', 'key']);

export function createScreenHost({
  adapter,
  stateDir,
  idleReleaseMs = DEFAULT_IDLE_RELEASE_MS,
  auditPath = null,
  now = () => Date.now(),
} = {}) {
  if (!adapter) throw new Error('host: adapter required');
  if (!stateDir) throw new Error('host: stateDir required');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const permissions = createScreenPermissions({ directory: stateDir });
  const auditFile = auditPath || path.join(stateDir, 'screen-control-actions.jsonl');

  let closing = false;
  let grantEpoch = 0;                 // bumped on every revoke/grant change
  const grants = new Map();           // sessionId -> grant record
  let holder = null;                  // { grant, expiresAt } — the single control holder
  let active = null;                  // grant currently executing an action
  let queued = 0;
  let tail = Promise.resolve();       // serialization chain
  let idleTimer = null;

  function audit(event) {
    try {
      fs.appendFileSync(auditFile, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
    } catch { /* audit failure must never block or fake a grant */ }
  }

  function fail(code, message) { throw screenError(code, message); }

  function requireGrant(sessionId) {
    const grant = grants.get(sessionId);
    if (!grant || grant.controller.signal.aborted) {
      fail(SCREEN_ERROR_CODES.SCREEN_ACCESS_OFF, 'Screen access is off for this session. Call screen_grant first (or ask the person to grant access).');
    }
    return grant;
  }

  function expireControl() {
    if (holder && now() >= holder.expiresAt) dropControl();
  }

  function dropControl() {
    holder = null;
    scheduleIdle();
  }

  function scheduleIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (closing || !grants.size) return;
    idleTimer = setTimeout(() => {
      if (!active && grants.size) {
        dropControl();
        audit({ event: 'screen-control-idle-release' });
      }
    }, Math.max(5000, idleReleaseMs));
    idleTimer.unref?.();
  }

  function releaseIfIdle() {
    if (!grants.size && !holder) {
      clearTimeout(idleTimer); idleTimer = null;
    }
  }

  function status(sessionId) {
    expireControl();
    let grant;
    try { grant = requireGrant(sessionId); }
    catch (error) {
      return { enabled: false, state: 'off', reason: error.code, nextAction: error.message,
        actions: ACTIONS, stopHint: 'Call screen_revoke to end all access for this host.' };
    }
    const ownsControl = holder?.grant === grant;
    const busy = Boolean(holder) && !ownsControl;
    return {
      enabled: true,
      state: busy ? 'busy' : ownsControl ? 'controlling' : 'ready',
      ownsControl,
      idleReleaseMs,
      actions: ACTIONS,
      nextAction: busy
        ? 'Another session has control. Wait before checking status again; do not send input yet.'
        : 'Call screen_control with action "screenshot" to acquire control and inspect. Keep dependent actions sequential; call action "release" when finished.',
      coordinates: 'Use screen coordinates from the latest screenshot (map image pixels by the returned scale).',
    };
  }

  function grantAccess({ sessionId, agentId = 'agent', label = '', lifetime = 'session' } = {}) {
    if (closing) fail(SCREEN_ERROR_CODES.SCREEN_HOST_CLOSING, 'This host is closing; screen access is off.');
    const sid = String(sessionId || '').trim();
    if (!sid || sid.length > 200) fail(SCREEN_ERROR_CODES.SCREEN_SELECTION_INVALID, 'sessionId must be 1-200 characters.');
    const supported = adapter.supported();
    if (!supported.supported) fail(SCREEN_ERROR_CODES.PLATFORM_UNSUPPORTED, supported.reason || 'Screen control unavailable on this platform.');
    if (grants.has(sid)) fail(SCREEN_ERROR_CODES.SCREEN_ACTION_ACTIVE, 'This session already holds screen access. Use screen_revoke first to re-grant.');
    grantEpoch += 1;
    const entry = {
      sessionId: sid,
      agentId: String(agentId || 'agent').slice(0, 80),
      label: String(label || '').slice(0, 80),
      grantedAt: new Date(now()).toISOString(),
      controller: new AbortController(),
    };
    grants.set(sid, entry);
    if (lifetime === 'remember') {
      try { permissions.add({ sessionId: sid, agentId: entry.agentId, label: entry.label || entry.agentId, grantedAt: entry.grantedAt }); }
      catch (error) { revokeSession(sid, { forget: false }); throw error; }
    }
    void audit({ event: 'screen-access-granted', sessionId: sid, agentId: entry.agentId, lifetime });
    return status(sid);
  }

  function revokeSession(sessionId, { forget = true } = {}) {
    grantEpoch += 1;
    const grant = grants.get(sessionId);
    if (!grant) return { revoked: false };
    grants.delete(sessionId);
    grant.controller.abort();
    if (holder?.grant === grant) dropControl();
    if (forget) { try { permissions.remove(sessionId); } catch {} }
    releaseIfIdle();
    void audit({ event: 'screen-access-revoked', sessionId });
    return { revoked: true };
  }

  /** Emergency stop: revokes everything BEFORE any error can surface. */
  function revokeAll() {
    grantEpoch += 1;
    closing = false; // revokeAll is usable while closing
    let failed = null;
    for (const sid of [...grants.keys()]) {
      try { revokeSession(sid); } catch (error) { failed = error; }
    }
    try { permissions.clear(); } catch (error) { failed = failed || error; }
    if (failed) throw failed;
    return { revoked: true };
  }

  function claimControl(grant) {
    expireControl();
    if (holder && holder.grant !== grant) {
      fail(SCREEN_ERROR_CODES.SCREEN_ACTION_ACTIVE, 'Another session holds screen control. Wait for it to release or go idle.');
    }
    const turn = { grant, expiresAt: now() + Math.max(10_000, idleReleaseMs) };
    holder = turn;
    clearTimeout(idleTimer); idleTimer = null;
    return turn;
  }

  function validateAction(input) {
    const action = String(input?.action || '').trim();
    if (!ACTIONS.includes(action)) fail(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, `Unknown action "${action}". Actions: ${ACTIONS.join(', ')}.`);
    if (['acquire', 'release'].includes(action) && Object.keys(input).some((k) => k !== 'action')) {
      fail(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'acquire and release take only the action field.');
    }
    return action;
  }

  function coordsInBounds(x, y, geo) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) fail(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'x and y must be numbers.');
    if (x < 0 || y < 0 || x > geo.width || y > geo.height) {
      fail(SCREEN_ERROR_CODES.SCREEN_COORDS_OUT_OF_BOUNDS, `Point (${x}, ${y}) is outside the screen (${geo.width}x${geo.height}).`);
    }
  }

  async function executeAction(action, input, grant) {
    switch (action) {
      case 'screenshot': {
        const cap = await adapter.capture({ maxSide: input.maxSide });
        return { status: 'completed', action, ...cap, note: 'The picture shows whatever is on screen at that moment, which can include private data. Nothing is redacted.' };
      }
      case 'list_windows': {
        const windows = await adapter.listWindows();
        return { status: 'completed', action, windows, rule: adapter.ruleText };
      }
      case 'window_geometry': {
        if (!input.windowId) fail(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'windowId is required.');
        return { status: 'completed', action, geometry: await adapter.windowGeometry(String(input.windowId)) };
      }
      case 'activate': {
        if (!input.windowId) fail(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'windowId is required.');
        return { status: 'completed', action, ...(await adapter.activateWindow(String(input.windowId))) };
      }
      case 'move': {
        const geo = await adapter.geometry();
        coordsInBounds(Number(input.x), Number(input.y), geo);
        await adapter.movePointer(Number(input.x), Number(input.y));
        return { status: 'completed', action };
      }
      case 'click': {
        const geo = await adapter.geometry();
        coordsInBounds(Number(input.x), Number(input.y), geo);
        await adapter.click({ x: Number(input.x), y: Number(input.y), button: input.button, clicks: input.clicks });
        return { status: 'completed', action, note: 'The click activated whatever was under the point; it can send, submit, delete or close.' };
      }
      case 'drag': {
        const geo = await adapter.geometry();
        coordsInBounds(Number(input.fromX), Number(input.fromY), geo);
        coordsInBounds(Number(input.toX), Number(input.toY), geo);
        await adapter.drag({ fromX: Number(input.fromX), fromY: Number(input.fromY), toX: Number(input.toX), toY: Number(input.toY) });
        return { status: 'completed', action };
      }
      case 'scroll': {
        const geo = await adapter.geometry();
        coordsInBounds(Number(input.x), Number(input.y), geo);
        await adapter.scroll({ x: Number(input.x), y: Number(input.y), direction: input.direction, amount: input.amount });
        return { status: 'completed', action };
      }
      case 'type': {
        await adapter.typeText(input.text);
        return { status: 'completed', action, note: 'Text was typed at the caret of whatever has focus.' };
      }
      case 'key': {
        await adapter.pressKey(input.key);
        return { status: 'completed', action };
      }
      default:
        fail(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, `Unhandled action ${action}.`);
    }
  }

  /**
   * The one entry point for every screen action. Serialized, single-holder,
   * grant-checked before AND after queueing, idle-released after.
   */
  function control(sessionId, input) {
    const original = requireGrant(sessionId);
    const management = ['acquire', 'release'].includes(String(input?.action || ''));
    const action = management ? String(input.action) : validateAction(input);
    if (queued >= MAX_QUEUE) fail(SCREEN_ERROR_CODES.SCREEN_QUEUE_FULL, 'Wait for a screen action to finish before sending another.');
    if (action === 'release' && holder?.grant !== original) {
      return Promise.resolve({ status: 'completed', action: 'release', released: false, control: status(sessionId) });
    }
    const turn = claimControl(original);
    queued += 1;
    const execute = tail.then(async () => {
      if (requireGrant(sessionId) !== original) fail(SCREEN_ERROR_CODES.SCREEN_ACCESS_CHANGED, 'This action belonged to a previous screen grant.');
      if (holder !== turn) fail(SCREEN_ERROR_CODES.SCREEN_ACCESS_CHANGED, 'The previous turn ended. Take a fresh screenshot before continuing.');
      if (management) {
        void audit({ event: 'screen-control-' + action, sessionId });
        if (action === 'release') dropControl();
        return { status: 'completed', action, released: action === 'release', control: status(sessionId) };
      }
      active = original;
      void audit({ event: 'screen-action-intent', sessionId, action });
      try {
        return await executeAction(action, input, original);
      } finally {
        active = null;
      }
    });
    const chained = execute.finally(() => {
      queued -= 1;
      scheduleIdle();
    });
    tail = chained.catch(() => {}); // one failed action never poisons the queue
    return chained;
  }

  function close() {
    closing = true;
    clearTimeout(idleTimer); idleTimer = null;
    for (const grant of grants.values()) grant.controller.abort();
    grants.clear();
    holder = null;
  }

  return Object.freeze({
    grantAccess,
    revokeSession,
    revokeAll,
    control,
    status,
    close,
    permissions,
    auditFile,
    get closing() { return closing; },
    get activeSessions() { return grants.size; },
  });
}
