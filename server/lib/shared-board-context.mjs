/**
 * shared-board-context.mjs — Lightweight automatic unread Shared Board (/board)
 * inter-lead context collector.
 *
 * Guarantees:
 *   - Completely silent (returns `{ count: 0, text: null, entries: [] }`, zero tokens)
 *     whenever there are no unread authored Shared Board posts.
 *   - Skips routine automated harness/doctor activity entries (`isAutomaticLine`),
 *     preview demo seed entries, and posts authored by the lead itself.
 *   - Bounded by `maxEntries` and `maxChars` and scrubbed for secrets before injection.
 */
import { RESTART_NOTE } from './restart-recovery.mjs';
import { scrubSecrets } from './safety-guard.mjs';

/** Earlier versions wrote one line per lead and restart, without a mark. They stay stored, but nobody reads them. */
const isOldRestartLine = (entry) => entry?.tag === 'RESTART' && !entry.generatedBy
  && (String(entry.text).includes(RESTART_NOTE) || String(entry.text).endsWith('expired when the hub restarted.'));

/** Written by the hub, not by a person or a lead. */
export const isAutomaticLine = (entry) => Boolean(entry?.generatedBy) || isOldRestartLine(entry);

/** The board as people see it. */
export const visibleBoard = (board) => (Array.isArray(board) ? board.filter((entry) => !isOldRestartLine(entry)) : []);

/**
 * The board, newest first, with at most `capacity` visible lines. The oldest automatic lines give way first. Notes
 * only give way to a new note (`forNote`).
 */
export function fitBoard(board, capacity, { forNote = false } = {}) {
  const lines = visibleBoard(board);
  let excess = lines.length - capacity;
  if (excess <= 0) return board;
  const gone = new Set();
  for (const wanted of [(entry) => entry?.generatedBy, () => forNote]) {
    for (let i = lines.length - 1; i > 0 && excess > 0; i -= 1) {
      if (gone.has(lines[i]) || !wanted(lines[i])) continue;
      gone.add(lines[i]);
      excess -= 1;
    }
  }
  return board.filter((entry) => !gone.has(entry));
}

const DEMO_SEED_BOARD_IDS = new Set(['b-101', 'b-102', 'b-103']);

function isSelfAuthored(entry, lead) {
  if (!entry?.author || !lead) return false;
  if (lead.id && entry.author === lead.id) return true;
  if (lead.name && entry.author === lead.name) return true;
  return false;
}

export function collectUnreadBoardPosts(
  lead,
  board,
  { maxEntries = 8, maxChars = 2400 } = {},
) {
  const empty = { entries: [], text: null, newestId: null, newestAt: null, count: 0 };
  if (!lead || !Array.isArray(board) || board.length === 0) return empty;

  const lastSeenId =
    typeof lead.lastSeenBoardId === 'string' && lead.lastSeenBoardId ? lead.lastSeenBoardId : null;
  const hasSeenAnchor = Boolean(lastSeenId && board.some((e) => e && e.id === lastSeenId));
  const lastSeenMs = lead.lastSeenBoardAt ? Date.parse(lead.lastSeenBoardAt) : NaN;
  const unreadNewestFirst = [];

  for (const entry of board) {
    if (!entry || typeof entry !== 'object') continue;
    if (lastSeenId && entry.id === lastSeenId) break;
    if (isAutomaticLine(entry)) continue;
    if (DEMO_SEED_BOARD_IDS.has(entry.id)) continue;
    if (typeof entry.text !== 'string' || !entry.text.trim()) continue;
    if (isSelfAuthored(entry, lead)) continue;
    if (!hasSeenAnchor && Number.isFinite(lastSeenMs) && entry.at) {
      const entryMs = Date.parse(entry.at);
      if (Number.isFinite(entryMs) && entryMs <= lastSeenMs) break;
    }
    unreadNewestFirst.push(entry);
  }

  if (unreadNewestFirst.length === 0) return empty;

  const newest = unreadNewestFirst[0];
  // Chronological order (oldest unread first), keeping the most recent `maxEntries`.
  const chronological = unreadNewestFirst.slice(0, Math.max(1, maxEntries)).reverse();
  const header = `[Unread Shared Board updates (${chronological.length} new)]`;
  const footer = '[End of Shared Board updates]';
  const lines = [];
  let usedChars = header.length + footer.length + 2;

  for (const item of chronological) {
    const cleanText = scrubSecrets(item.text).replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;
    const tag = item.tag || item.kind || 'NOTE';
    const who = item.author || 'operator';
    const ts = item.at ? `[${item.at}] ` : '';
    const prefix = `- ${ts}${who} (${tag}): `;
    const remaining = maxChars - usedChars - prefix.length - 1;
    if (remaining < 24) break;
    const clipped =
      cleanText.length > remaining ? `${cleanText.slice(0, Math.max(1, remaining - 1))}…` : cleanText;
    const line = `${prefix}${clipped}`;
    lines.push(line);
    usedChars += line.length + 1;
  }

  if (lines.length === 0) return empty;

  return {
    entries: chronological,
    text: `${header}\n${lines.join('\n')}\n${footer}`,
    newestId: newest.id || null,
    newestAt: newest.at || null,
    count: lines.length,
  };
}

export function markBoardPostsSeen(lead, collectedOrBoard) {
  if (!lead) return;
  if (collectedOrBoard && !Array.isArray(collectedOrBoard)) {
    if (collectedOrBoard.newestId) lead.lastSeenBoardId = collectedOrBoard.newestId;
    if (collectedOrBoard.newestAt) lead.lastSeenBoardAt = collectedOrBoard.newestAt;
    return;
  }
  if (Array.isArray(collectedOrBoard)) {
    const newest = collectedOrBoard.find(
      (e) => e && !isAutomaticLine(e) && !DEMO_SEED_BOARD_IDS.has(e.id),
    );
    if (newest) {
      if (newest.id) lead.lastSeenBoardId = newest.id;
      if (newest.at) lead.lastSeenBoardAt = newest.at;
    }
  }
}
