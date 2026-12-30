import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { userStateDirectory } from '../server/lib/state-migration.mjs';
import { awayDuration, awayEventLabel, awayEventTime, awayLeadName, awayPhrases, requestAway } from '../web/away-format.js';

const EIGHT_HOURS = 8 * 60 * 60 * 1000;
const terminalText = (text) => String(text ?? '').replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ');

function wrapCounts(phrases, width, cellLen) {
  const rows = [];
  for (const phrase of phrases) {
    const previous = rows.at(-1);
    const joined = previous ? `${previous} · ${phrase}` : phrase;
    if (previous && cellLen(joined) <= width) rows[rows.length - 1] = joined;
    else rows.push(phrase);
  }
  return rows;
}

export function createAwayView(baseUrl, render, showError) {
  const hub = createHash('sha256').update(baseUrl).digest('hex');
  const prefs = path.join(userStateDirectory(), 'tui');
  const file = path.join(prefs, `away-${hub}.txt`);
  let lastExit = null;
  try {
    const value = Date.parse(fs.readFileSync(file, 'utf8'));
    if (Number.isFinite(value) && value > 0 && value <= Date.now()) lastExit = new Date(value).toISOString();
  } catch {}

  let banner = null;
  let showBanner = true;
  let pending = false;
  let digest = null;
  let requestedSince = null;
  let offset = 0;
  let visibleRows = 1;
  let maxOffset = 0;
  let sequence = 0;
  return {
    get digest() { return digest; },
    get banner() { return banner; },
    async startup() {
      if (!lastExit) return;
      try {
        const next = await requestAway(baseUrl, lastExit);
        if (!showBanner || !awayPhrases(next.totals).length) return;
        const { turnsFinished, workersFinished, ...other } = next.totals;
        banner = [...awayPhrases({ turnsFinished, workersFinished }), ...awayPhrases(other)].join(' · ');
        render();
      } catch {}
    },
    async open(since, initialOffset = 0) {
      const id = ++sequence;
      showBanner = false;
      banner = null;
      digest = null;
      pending = true;
      requestedSince = since || lastExit || new Date(Date.now() - EIGHT_HOURS).toISOString();
      render();
      try {
        const next = await requestAway(baseUrl, requestedSince);
        if (id !== sequence) return;
        digest = next;
        offset = initialOffset;
        render();
      } catch (error) {
        if (id !== sequence) return;
        requestedSince = null;
        showError(error.status === 400 ? 'Away: use an ISO timestamp' : 'Could not load away activity');
        render();
      } finally {
        if (id === sequence) pending = false;
      }
    },
    dismiss() {
      showBanner = false;
      if (!banner && !digest && !pending) return false;
      sequence++;
      pending = false;
      banner = null;
      digest = null;
      requestedSince = null;
      render();
      return true;
    },
    scroll(key) {
      if (!digest) return false;
      const steps = { up: -1, down: 1, pageup: -visibleRows, pagedown: visibleRows };
      if (!Object.hasOwn(steps, key)) return false;
      offset = Math.max(0, Math.min(maxOffset, offset + steps[key]));
      render();
      return true;
    },
    draw(width, height, leads, { renderCard, padCell, wrapWords, cellLen, colors, muted, bold, need = '' }, needs = []) {
      const names = new Map(leads.map(({ id, name }) => [id, terminalText(name)]));
      const totals = awayPhrases(digest.totals);
      const innerWidth = width - 6;
      const summaries = totals.length ? wrapCounts(totals, innerWidth, cellLen) : ['No activity for this period.'];
      const details = [
        ...digest.leads.map((row) => `${awayLeadName(names, row.leadId)} · ${awayPhrases(row).join(' · ')}`),
        ...(digest.omittedLeads ? [`+${digest.omittedLeads} more leads`] : []),
        ...digest.recent.slice(0, 5).map((event) =>
          `${awayEventTime(event.at)} · ${awayEventLabel(event)} · ${awayLeadName(names, event.leadId)}`),
      ].flatMap(line => wrapWords(line, innerWidth));
      const attention = needs.flatMap(item => wrapWords(`Needs you · ${item.leadName} · ${item.text}`, innerWidth)).map(row => `${need}${row}`);
      const lines = [...attention, ...summaries.map(row => `${colors.white}${row}`), ...details];
      visibleRows = Math.max(1, height - 4);
      maxOffset = Math.max(0, lines.length - visibleRows);
      offset = Math.min(offset, maxOffset);
      const title = `${colors.white}${bold}While you were away · ${awayDuration(digest)}`;
      const hint = `${muted}${maxOffset ? '↑/↓ · ' : ''}Esc`;
      const card = renderCard(width, title, hint, lines.slice(offset, offset + visibleRows), 1);
      while (card.length < height) card.push(padCell('', width, colors.bgMain));
      return { lines: card.slice(0, height), localHits: [] };
    },
    capture() {
      return { lastExit, showBanner, since: requestedSince, offset };
    },
    async restore(session) {
      lastExit = session.lastExit;
      showBanner = session.showBanner;
      if (session.since) await this.open(session.since, session.offset);
      else if (showBanner) await this.startup();
    },
    saveExit() {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        fs.mkdirSync(prefs, { recursive: true, mode: 0o700 });
        fs.writeFileSync(tmp, new Date().toISOString(), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch {
        try { fs.unlinkSync(tmp); } catch {}
      }
    },
  };
}
