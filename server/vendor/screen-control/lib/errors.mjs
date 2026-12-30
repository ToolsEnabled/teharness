/**
 * errors.mjs — the single failure vocabulary of /screen-control.
 *
 * Every throw in the system is a ScreenControlError with a stable code, so a
 * caller (MCP server, CLI, TEHarness catalog, TESolo) can branch on `code`
 * without parsing text. Codes are part of the public contract.
 */

export const SCREEN_ERROR_CODES = Object.freeze({
  // Platform / environment
  PLATFORM_UNSUPPORTED: 'PLATFORM_UNSUPPORTED',
  DISPLAY_UNAVAILABLE: 'DISPLAY_UNAVAILABLE',
  TOOL_MISSING: 'TOOL_MISSING',
  // Permission lifecycle (ported from ToolsEnabled screen-control-host)
  SCREEN_ACCESS_OFF: 'SCREEN_ACCESS_OFF',
  SCREEN_ACCESS_CHANGED: 'SCREEN_ACCESS_CHANGED',
  SCREEN_ACTION_ACTIVE: 'SCREEN_ACTION_ACTIVE',
  SCREEN_QUEUE_FULL: 'SCREEN_QUEUE_FULL',
  SCREEN_HOST_CLOSING: 'SCREEN_HOST_CLOSING',
  SCREEN_SELECTION_INVALID: 'SCREEN_SELECTION_INVALID',
  SCREEN_PERMISSION_STORAGE_FAILED: 'SCREEN_PERMISSION_STORAGE_FAILED',
  // Input validation / safety
  SCREEN_ACTION_INVALID: 'SCREEN_ACTION_INVALID',
  SCREEN_PROTECTED_WINDOW: 'SCREEN_PROTECTED_WINDOW',
  SCREEN_COORDS_OUT_OF_BOUNDS: 'SCREEN_COORDS_OUT_OF_BOUNDS',
  SCREEN_IDENTITY_STALE: 'SCREEN_IDENTITY_STALE',
  SCREEN_NOT_ACQUIRED: 'SCREEN_NOT_ACQUIRED',
  // Runtime
  SCREEN_COMMAND_FAILED: 'SCREEN_COMMAND_FAILED',
  SCREEN_TIMEOUT: 'SCREEN_TIMEOUT',
  SCREEN_INTERNAL: 'SCREEN_INTERNAL',
});

export class ScreenControlError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ScreenControlError';
    this.code = code;
    if (details && typeof details === 'object') this.details = details;
  }

  /** JSON-safe shape for MCP tool results. */
  toJSON() {
    const out = { ok: false, error: this.code, message: this.message };
    if (this.details) out.details = this.details;
    return out;
  }
}

export function screenError(code, message, details) {
  return new ScreenControlError(code, message, details);
}

/** Wrap any throw into a ScreenControlError without losing the code. */
export function asScreenError(err) {
  if (err instanceof ScreenControlError) return err;
  return new ScreenControlError(SCREEN_ERROR_CODES.SCREEN_INTERNAL, String(err?.message || err));
}
