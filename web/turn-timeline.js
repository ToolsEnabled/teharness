// What an agent turn did, in the order it did it, for the web and terminal clients.
// A turn's text holds its responses separated by the hub's segment delimiter; each tool call the hub
// recorded carries `seg`, the number of responses written before the call. Together they give the
// timeline: response, the calls made after it, the next response, ..., then the final answer.

export const SEGMENT_DELIMITER = '\n\n---\n\n';

/** The turn's responses, in order (the hub splits them the same way). */
export function splitSegments(text) {
  return String(text ?? '').split(SEGMENT_DELIMITER).map((part) => part.trim()).filter(Boolean);
}

const RESTARTED = /^interrupted/i;

/**
 * How the turn ended, for the footer line. kind is one of
 * live | done | interrupted | stopped | failed | waiting | steered.
 */
export function turnOutcome(msg) {
  const status = typeof msg?.turnStatus === 'string' ? msg.turnStatus : '';
  if (msg?.streaming) return { kind: 'live', label: 'Working' };
  if (status === 'steered') return { kind: 'steered', label: msg.landedBelow ? 'Continued below' : 'Steered' };
  if (status === 'waiting-for-reset') return { kind: 'waiting', label: 'Waiting for subscription' };
  if (status === 'waiting-for-sign-in') return { kind: 'waiting', label: 'Waiting for sign-in' };
  if (status === 'interrupted-by-restart') return { kind: 'interrupted', label: 'Interrupted by restart' };
  if (RESTARTED.test(status)) return { kind: 'interrupted', label: 'Interrupted' };
  if (status.startsWith('stopped')) {
    const why = status.replace(/^stopped:?\s*/, '');
    return { kind: 'stopped', label: why ? `Stopped: ${why}` : 'Stopped' };
  }
  if (msg?.turnFailed) return { kind: 'failed', label: 'Failed' };
  return { kind: 'done', label: 'Done' };
}

function isCall(event) {
  return event && (event.kind === 'tool' || event.kind === 'edit' || !event.kind);
}

/** Counts for a list of trace events; total is the calls the turn made, even beyond the kept list. */
export function toolSummary(events, msg = null) {
  const list = Array.isArray(events) ? events.filter(Boolean) : [];
  const calls = list.filter(isCall);
  const kept = calls.length;
  const counted = Math.max(Number(msg?.toolCallCount) || 0, Number(msg?.toolEventCount) || 0);
  const total = msg ? Math.max(kept, counted) : kept;
  let errors = 0;
  let edits = 0;
  let durationMs = 0;
  const names = new Map();
  let running = null;
  for (const event of calls) {
    if (event.status === 'error') errors += 1;
    if (event.status === 'running') running = event;
    if (event.kind === 'edit') edits += 1;
    const d = Number(event.durationMs);
    if (Number.isFinite(d) && d > 0) durationMs += d;
    const name = shortToolName(event.name);
    names.set(name, (names.get(name) || 0) + 1);
  }
  const byName = [...names.entries()].sort((a, b) => b[1] - a[1]);
  return { total, kept, errors, edits, durationMs, byName, running };
}

/** A tool's short name: "Bash", "Read", "mcp__tevault__vault_list" -> "vault_list". */
export function shortToolName(name) {
  const raw = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'tool';
  const mcp = raw.match(/^mcp__[^_]+(?:_[^_]+)*?__(.+)$/);
  if (mcp) return mcp[1];
  // A shell command recorded as the name (Codex, Antigravity): its program is the short name.
  if (/\s/.test(raw)) {
    const words = raw.replace(/^\/bin\/(?:ba)?sh\s+-l?c\s+['"]?/, '').split(' ');
    const program = (words.find((w) => w && !/^[A-Z_]+=/.test(w)) || words[0]).replace(/^['"(]+/, '');
    return program.split('/').pop().slice(0, 24) || 'shell';
  }
  return raw.slice(0, 40);
}

/** "Bash ×4 · Read ×2 · Edit" for a group's calls, at most `limit` names. */
export function toolNamesLine(summary, limit = 3) {
  const shown = summary.byName.slice(0, limit).map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  const rest = summary.byName.length - limit;
  return rest > 0 ? `${shown.join(' · ')} · +${rest}` : shown.join(' · ');
}

/** "0.4s", "12s", "3m 05s", "1h 02m". */
export function fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(s).padStart(2, '0')}s`;
}

/**
 * The turn as an ordered list of entries:
 *   { type: 'say', text, index, final }  a response (final: the finished turn's answer)
 *   { type: 'tools', events, index, live } the calls made between two responses
 * placed: false when the hub recorded no positions (older turns); the calls then come first, as one group.
 */
export function turnTimeline(msg) {
  const pieces = splitSegments(msg?.text);
  const trace = Array.isArray(msg?.toolEvents) ? msg.toolEvents.filter(Boolean) : [];
  const placed = trace.some((event) => Number.isInteger(event.seg));
  const live = Boolean(msg?.streaming);
  const outcome = turnOutcome(msg);
  const groups = new Map();
  let seg = 0;
  for (const event of trace) {
    if (Number.isInteger(event.seg) && event.seg >= 0) seg = event.seg;
    // Calls made after the last response stay after it: that is where they happened.
    const at = placed ? Math.min(seg, pieces.length) : 0;
    if (!groups.has(at)) groups.set(at, []);
    groups.get(at).push(event);
  }
  const entries = [];
  const lastGroup = Math.max(-1, ...groups.keys());
  for (let i = 0; i <= pieces.length; i += 1) {
    const events = groups.get(i);
    if (events?.length) entries.push({ type: 'tools', events, index: i, live: live && i === lastGroup });
    if (i < pieces.length) {
      entries.push({ type: 'say', text: pieces[i], index: i, final: !live && i === pieces.length - 1 && outcome.kind === 'done' });
    }
  }
  return { entries, placed, pieces: pieces.length, outcome };
}

/** ISO timestamp when an assistant turn finished (or null while still streaming). */
export function completionTimestamp(msg) {
  if (!msg || msg.streaming) return null;
  if (msg.completedAt) return msg.completedAt;
  if (msg.stoppedAt) return msg.stoppedAt;
  const baseMs = msg.at ? Date.parse(msg.at) : NaN;
  const elapsed = Number(msg.elapsedSec);
  if (Number.isFinite(baseMs) && Number.isFinite(elapsed) && elapsed > 0) {
    return new Date(baseMs + Math.round(elapsed * 1000)).toISOString();
  }
  return msg.at || null;
}

/** One line for the end of a finished turn: "Done · 14m 53s · 40 tool calls · 3 edits · 1 failed". */
export function turnFooterParts(msg) {
  const outcome = turnOutcome(msg);
  const summary = toolSummary(msg?.toolEvents, msg);
  const parts = [outcome.label];
  const elapsed = Number(msg?.elapsedSec);
  if (Number.isFinite(elapsed) && elapsed > 0) parts.push(fmtDuration(elapsed * 1000));
  if (summary.total) parts.push(`${summary.total} tool call${summary.total === 1 ? '' : 's'}`);
  if (summary.errors) parts.push(`${summary.errors} failed`);
  if (summary.edits) parts.push(`${summary.edits} edit${summary.edits === 1 ? '' : 's'}`);
  if (!splitSegments(msg?.text).length && outcome.kind === 'done') parts.push('no written reply');
  return { outcome, parts, summary };
}
