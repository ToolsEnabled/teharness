import { awayDuration, awayEventLabel, awayEventTime, awayLeadName, awayPhrases, requestAway } from './away-format.js';

const LAST_SEEN = 'teharness.away.lastSeen';
const DISMISSED = 'teharness.away.dismissedThrough';
const MINUTE = 60_000;

function readTime(key) {
  try { return Date.parse(localStorage.getItem(key)) || 0; } catch { return 0; }
}

function writeTime(key, time) {
  if (time <= readTime(key)) return;
  try { localStorage.setItem(key, new Date(time).toISOString()); } catch {}
}

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

export function installAwayPanel(panel, getLeads, openLead, getNeeds = () => [], openNeed = () => {}) {
  let digest = null;
  let leadSignature = '';
  let request = 0;
  let hiddenAt = document.hidden ? Date.now() : null;
  let dismissThrough = readTime(DISMISSED);
  const initialSince = readTime(LAST_SEEN);
  const views = panel.nextElementSibling;
  const composer = views.querySelector('.composer-wrap');
  function fitSlashPopover() {
    const room = composer.getBoundingClientRect().top - views.getBoundingClientRect().top - 4;
    views.style.setProperty('--away-slash-room', `${Math.max(0, room)}px`);
  }
  const resize = new ResizeObserver(fitSlashPopover);

  function clearPanel() {
    resize.disconnect();
    panel.hidden = true;
    panel.replaceChildren();
  }

  function render() {
    const leads = getLeads();
    if (!digest || !leads) return;
    const needs = getNeeds();
    if (!needs.length && !awayPhrases(digest.totals).length) {
      if (!panel.hidden) clearPanel();
      return;
    }
    const names = new Map(leads.map(({ id, name }) => [id, name]));
    const signature = JSON.stringify([[...names], needs]);
    if (!panel.hidden && signature === leadSignature) return;
    leadSignature = signature;
    const heading = element('h2', '', `While you were away · ${awayDuration(digest)}`);
    heading.id = 'away-heading';
    const dismiss = element('button', 'away-dismiss', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => {
      request++;
      dismissThrough = Math.max(dismissThrough, Date.parse(digest.through));
      writeTime(DISMISSED, dismissThrough);
      digest = null;
      clearPanel();
      document.querySelector('#main-input')?.focus({ preventScroll: true });
    });
    const head = element('div', 'away-head');
    head.append(heading, dismiss);
    const attention = element('ul', 'away-needs');
    for (const need of needs) {
      const item = element('li', '');
      const button = element('button', 'away-event', `Needs you · ${need.leadName} · ${need.text}`);
      button.type = 'button';
      button.addEventListener('click', () => openNeed(need));
      item.append(button);
      attention.append(item);
    }
    const totals = element('ul', 'away-totals');
    for (const phrase of awayPhrases(digest.totals)) totals.append(element('li', '', phrase));
    const leadRows = element('ul', 'away-leads');
    for (const row of digest.leads) {
      const item = element('li');
      item.append(element('strong', '', awayLeadName(names, row.leadId)), ' · ', awayPhrases(row).join(' · '));
      leadRows.append(item);
    }
    if (digest.omittedLeads > 0) leadRows.append(element('li', '', `+${digest.omittedLeads} more leads`));
    const recent = element('ul', 'away-recent');
    for (const event of digest.recent.slice(0, 5)) {
      const item = element('li');
      const label = `${awayEventLabel(event)} · ${awayLeadName(names, event.leadId)}`;
      if (names.has(event.leadId)) {
        const button = element('button', 'away-event', label);
        button.type = 'button';
        button.addEventListener('click', () => openLead(event.leadId));
        item.append(button);
      } else {
        item.append(element('span', '', label));
      }
      const time = element('time', '', awayEventTime(event.at));
      time.dateTime = event.at;
      item.append(time);
      recent.append(item);
    }
    panel.replaceChildren(head, ...(needs.length ? [attention] : []), totals, leadRows, recent);
    panel.hidden = false;
    resize.observe(views);
    resize.observe(composer);
    fitSlashPopover();
  }

  async function refresh(since) {
    if (!since) return;
    since = Math.max(since, dismissThrough + 1, readTime(DISMISSED) + 1);
    if (since >= Date.now()) return;
    const id = ++request;
    let next;
    try { next = await requestAway('', new Date(since).toISOString()); } catch {}
    if (id !== request) return;
    clearPanel();
    digest = next || null;
    render();
  }

  function markVisible() {
    if (!document.hidden) writeTime(LAST_SEEN, Date.now());
  }
  function visibilityChanged() {
    if (document.hidden) {
      hiddenAt ??= Date.now();
      writeTime(LAST_SEEN, hiddenAt);
      return;
    }
    if (hiddenAt !== null && Date.now() - hiddenAt >= 10 * MINUTE) {
      void refresh(Math.max(hiddenAt, readTime(LAST_SEEN)));
    }
    hiddenAt = null;
    markVisible();
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('pagehide', () => {
    hiddenAt ??= Date.now();
    writeTime(LAST_SEEN, hiddenAt);
  });
  window.addEventListener('pageshow', (event) => { if (event.persisted) visibilityChanged(); });
  setInterval(markVisible, MINUTE);
  void refresh(initialSince);
  markVisible();
  return render;
}
