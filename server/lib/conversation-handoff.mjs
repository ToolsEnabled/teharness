import { scrubSecrets } from './safety-guard.mjs';

export const STATE_HANDOFF_OPTS = Object.freeze({
  maxTurns: 8,
  maxChars: 3500,
  includeMeta: false,
  includeOutline: false,
});

export const DELIVERY_HANDOFF_OPTS = Object.freeze({
  maxTurns: 40,
  maxChars: 48000,
  includeMeta: true,
  includeOutline: true,
});

export const CUSTOM_CLI_HANDOFF_OPTS = Object.freeze({
  maxTurns: 30,
  maxChars: 24000,
  includeMeta: true,
  includeOutline: true,
});

export const CONNECT_HANDOFF_OPTS = Object.freeze({
  maxTurns: 32,
  maxChars: 32000,
  includeMeta: true,
  includeOutline: true,
});

const LEADING_SWITCH_BANNER_RE = /^(?:>\s*Switched from \*\*[^\n]*\*\*[^\n]*\.?\s*\n*)+/i;
const RESTART_BOILERPLATE_RE = /(?:\n+|\s+)?The hub restarted during this turn \(not completed\)\.(?:\s+(?:Queued to continue once\.|Queued to continue after a \d+s cooldown\.|Superseded by newer steer\.|Automatic restart recovery is off\.|Recovery was interrupted repeatedly\. Automatic retry has ended\.|The old process could not be confirmed stopped\. Automatic recovery was skipped\.|No safely replayable request was retained\.|The outstanding approval expired\. This turn was not retried\.|The watchdog continuation had already been claimed\. It was not repeated after restart\.))?(?:\s*\(×\d+\))?/gi;
const PURE_NOISE_PATTERNS = [
  /^The saved conversation is unavailable on its original route\.\s*Automatic recovery stopped\.$/i,
  /^Waiting for an eligible subscription\.\s*This turn will resume automatically\.$/i,
  /^Waiting for a healthier route\.\s*This turn will resume automatically\.$/i,
  /^The hub restarted during this turn \(not completed\)\./i,
  /^Stopped by operator\.?$/i,
  /^Steered by newer message\.?$/i,
  /^Superseded by newer steer\.?$/i,
  /^No response requested\.?$/i,
];

export function stripHandoffBoilerplate(rawText) {
  if (typeof rawText !== 'string') return '';
  let text = rawText.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  text = text.replace(LEADING_SWITCH_BANNER_RE, '').trim();
  if (!text) return '';
  text = text.replace(RESTART_BOILERPLATE_RE, '').trim();
  if (!text) return '';
  for (const re of PURE_NOISE_PATTERNS) {
    if (re.test(text)) return '';
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function clipWithHeadTail(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, Math.max(0, maxLen));
  if (maxLen < 260) return `${text.slice(0, maxLen - 1)}…`;
  const sampleMarker = `\n…[${text.length} chars omitted]…\n`;
  const reserve = sampleMarker.length;
  const usable = maxLen - reserve;
  if (usable < 80) return `${text.slice(0, maxLen - 1)}…`;
  const headLen = Math.floor(usable * 0.6);
  const tailLen = usable - headLen;
  const omitted = Math.max(1, text.length - headLen - tailLen);
  const marker = `\n…[${omitted} chars omitted]…\n`;
  const remaining = maxLen - marker.length;
  const finalHead = Math.floor(remaining * 0.6);
  const finalTail = remaining - finalHead;
  return `${text.slice(0, finalHead)}${marker}${text.slice(text.length - finalTail)}`;
}

function allocateBudgets(lengths, weights, totalBudget) {
  const n = lengths.length;
  const caps = new Array(n).fill(0);
  const active = new Set();
  for (let i = 0; i < n; i += 1) active.add(i);
  let remaining = Math.max(0, totalBudget);

  while (active.size > 0 && remaining > 0) {
    let totalWeight = 0;
    for (const i of active) totalWeight += weights[i];
    let lockedAny = false;
    for (const i of [...active]) {
      const share = Math.floor((remaining * weights[i]) / totalWeight);
      if (lengths[i] <= share) {
        caps[i] = lengths[i];
        remaining -= lengths[i];
        active.delete(i);
        lockedAny = true;
      }
    }
    if (!lockedAny) {
      const ids = [...active];
      let distributed = 0;
      for (const i of ids) {
        const share = Math.floor((remaining * weights[i]) / totalWeight);
        caps[i] = share;
        distributed += share;
      }
      let leftover = remaining - distributed;
      for (let idx = ids.length - 1; idx >= 0 && leftover > 0; idx -= 1) {
        caps[ids[idx]] += 1;
        leftover -= 1;
      }
      break;
    }
  }
  return caps;
}

function formatRoleTag(msg, includeProviderTag) {
  if (msg.kind === 'worker-result') return 'WORKER RESULT';
  const base = String(msg.role || 'message').toUpperCase();
  if (includeProviderTag && base === 'ASSISTANT') {
    const label = msg.providerLabel || msg.provider || '';
    if (label) return `ASSISTANT (${label})`;
  }
  return base;
}

function buildEarlierOutline(earlierItems, maxOutlineChars) {
  if (!earlierItems.length || maxOutlineChars < 160) return { text: '', count: 0 };
  const heading = `Earlier conversation outline (${earlierItems.length} earlier message${earlierItems.length === 1 ? '' : 's'} before the verbatim window):\n`;
  const budget = maxOutlineChars - heading.length;
  if (budget < 80) return { text: '', count: 0 };

  const lines = [];
  let used = 0;
  // Prioritize keeping earlier user turns and milestone assistant turns in chronological order.
  const sampled = earlierItems.length <= 24
    ? earlierItems
    : [
        ...earlierItems.slice(0, 6),
        ...earlierItems.slice(6, -10).filter((item) => item.role === 'user').slice(-8),
        ...earlierItems.slice(-10),
      ];
  const perLineCap = Math.max(70, Math.min(220, Math.floor(budget / Math.max(1, sampled.length)) - 14));
  for (const item of sampled) {
    const oneLine = item.text.replace(/\s+/g, ' ').trim();
    const snippet = oneLine.length > perLineCap ? `${oneLine.slice(0, perLineCap - 1)}…` : oneLine;
    const line = `- ${item.roleTag}: ${snippet}`;
    if (used + line.length + 1 > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return { text: '', count: 0 };
  return { text: `${heading}${lines.join('\n')}\n\n`, count: lines.length };
}

function summarizeCompletedToolEvents(toolEvents, scrub = scrubSecrets) {
  if (!Array.isArray(toolEvents) || toolEvents.length === 0) return '';
  const done = toolEvents.filter((te) => te && te.status === 'done');
  if (done.length === 0) return '';
  const samples = done.slice(-8).map((te) => {
    const name = String(te.name || te.tool || 'tool').trim();
    let argHint = '';
    if (typeof te.input === 'string' && te.input.trim()) {
      const cleanIn = (typeof scrub === 'function' ? scrub(te.input) : te.input).replace(/\s+/g, ' ').trim();
      argHint = cleanIn.length > 64 ? `(${cleanIn.slice(0, 63)}…)` : `(${cleanIn})`;
    }
    return `${name}${argHint}`;
  });
  const prefix = done.length > samples.length ? `…+${done.length - samples.length} earlier, ` : '';
  return `[Completed ${done.length} tool call${done.length === 1 ? '' : 's'} before interruption: ${prefix}${samples.join('; ')}]`;
}

export function buildConversationHandoff(
  lead,
  fromProviderLabel,
  {
    maxTurns = 8,
    maxChars = 3500,
    includeMeta = maxChars >= 8000,
    includeOutline = maxChars >= 8000,
    scrub = scrubSecrets,
  } = {}
) {
  if (!lead || !Array.isArray(lead.messages) || lead.messages.length === 0) return null;

  const cleanedEntries = [];
  for (const m of lead.messages) {
    if (!m || m.kind === 'handoff' || m.kind === 'gpu-model') continue;
    if (m.steering && m.steering !== 'steered') continue;
    let stripped = typeof m.text === 'string' && m.text.trim() ? stripHandoffBoilerplate(m.text) : '';
    if (!stripped && String(m.role || '').toLowerCase() === 'assistant') {
      stripped = summarizeCompletedToolEvents(m.toolEvents, scrub);
    }
    if (!stripped) continue;
    const safeText = typeof scrub === 'function' ? scrub(stripped) : stripped;
    if (!safeText.trim()) continue;
    cleanedEntries.push({
      role: String(m.role || 'message').toLowerCase(),
      kind: m.kind || null,
      roleTag: formatRoleTag(m, includeMeta),
      text: includeMeta ? safeText : safeText.replace(/\s+/g, ' ').trim(),
    });
  }

  if (cleanedEntries.length === 0) return null;

  let recent = cleanedEntries.slice(-Math.max(1, maxTurns));
  const metaParts = [];
  if (includeMeta) {
    if (typeof lead.workspace === 'string' && lead.workspace.trim()) {
      metaParts.push(`workspace: ${lead.workspace.trim()}`);
    }
    if (lead.goal?.status === 'active') metaParts.push('active /goal');
    if (lead.loop?.status === 'active') metaParts.push('active /loop');
    if (lead.scheduler?.status === 'active') metaParts.push('active /scheduler');
    if (lead.hillclimb?.status === 'active') metaParts.push('active /hillclimb');
    if (lead.ownerPlan && ['planning', 'armed', 'active'].includes(lead.ownerPlan.status)) {
      const opKind = lead.ownerPlan.kind || 'task-owner';
      const opVer = lead.ownerPlan.plan?.version || 1;
      const trigCnt = (lead.ownerPlan.triggers || []).filter((t) => t && t.enabled).length;
      metaParts.push(`active /${opKind} (plan v${opVer}${trigCnt ? `, ${trigCnt} event trigger${trigCnt === 1 ? '' : 's'}` : ''}${lead.ownerPlan.schedule?.nextWakeAt ? ', scheduled wake' : ''})`);
    }
  }
  const metaLine = metaParts.length ? `(${metaParts.join(' · ')})\n` : '';
  const header = `[Context handoff from ${fromProviderLabel} on lead "${lead.name || lead.id}" (${lead.branch || 'main'})]\n${metaLine}`;
  const separator = includeMeta ? '\n\n' : '\n';
  const minTextPerTurn = 48;
  const maxFooterReserve = includeMeta ? 260 : 80;
  // If maxChars is tight relative to maxTurns, drop oldest turns rather than slicing off the newest ones.
  while (recent.length > 1) {
    const prefLen = recent.reduce((acc, entry) => acc + entry.roleTag.length + 2, 0);
    const sepLen = (recent.length - 1) * separator.length;
    if (header.length + maxFooterReserve + prefLen + sepLen + recent.length * minTextPerTurn <= maxChars) break;
    recent = recent.slice(1);
  }
  const earlier = cleanedEntries.slice(0, Math.max(0, cleanedEntries.length - recent.length));

  const outlineBudget = includeOutline && earlier.length > 0
    ? Math.min(3200, Math.floor(maxChars * 0.14))
    : 0;
  const outline = outlineBudget > 0 ? buildEarlierOutline(earlier, outlineBudget) : { text: '', count: 0 };

  const footer = includeMeta
    ? `\n[End of handed-off conversation (${recent.length} of ${cleanedEntries.length} meaningful message${cleanedEntries.length === 1 ? '' : 's'} inline${outline.count > 0 ? `, ${outline.count} earlier outlined above` : ''}). Continue helping the operator seamlessly from the prior conversation above without re-reading lead history files or hub UI.]`
    : '\n[Continue helping the operator seamlessly from the prior conversation above.]';

  const prefixes = recent.map((entry) => `${entry.roleTag}: `);
  const overhead = header.length + outline.text.length + footer.length
    + prefixes.reduce((acc, p) => acc + p.length, 0)
    + Math.max(0, recent.length - 1) * separator.length;
  const textBudget = Math.max(40, maxChars - overhead);

  const rawLengths = recent.map((entry) => entry.text.length);
  const totalRaw = rawLengths.reduce((acc, n) => acc + n, 0);

  let rendered;
  if (totalRaw <= textBudget) {
    rendered = recent.map((entry, idx) => `${prefixes[idx]}${entry.text}`);
  } else {
    const recencyCutoff = Math.max(0, recent.length - 6);
    const weights = recent.map((entry, idx) => {
      let w = idx >= recencyCutoff ? 2.5 : 1;
      if (entry.role === 'user') w *= 1.35;
      return w;
    });
    const caps = allocateBudgets(rawLengths, weights, textBudget);
    rendered = recent.map((entry, idx) => {
      const cap = Math.max(16, caps[idx]);
      const body = includeMeta
        ? clipWithHeadTail(entry.text, cap)
        : (entry.text.length > cap ? `${entry.text.slice(0, Math.max(1, cap - 1))}…` : entry.text);
      return `${prefixes[idx]}${body}`;
    });
  }

  let body = `${outline.text}${rendered.join(separator)}`;
  const bodyBudget = Math.max(120, maxChars - header.length - footer.length);
  if (body.length > bodyBudget) {
    body = `${body.slice(0, Math.max(0, bodyBudget - 1))}…`;
  }
  const full = `${header}${body}${footer}`;
  return full.length > maxChars ? full.slice(0, maxChars) : full;
}

export function isUncommittedAssistantMessage(msg) {
  if (!msg || String(msg.role || '').toLowerCase() !== 'assistant') return false;
  if (msg.streaming || msg.turnFailed) return true;
  return typeof msg.turnStatus === 'string' && /^(?:interrupted|waiting-|stopped:)/i.test(msg.turnStatus.trim());
}

export function findUncommittedSessionStartIndex(messages, cliSession, candidateStart = -1) {
  const list = Array.isArray(messages) ? messages : [];
  if (Number.isInteger(cliSession?.lastMessageCount) && cliSession.lastMessageCount >= 0 && cliSession.lastMessageCount <= list.length) {
    return Math.max(0, Math.min(cliSession.lastMessageCount, list.length));
  }
  let idx = Number.isInteger(candidateStart) && candidateStart >= 0 && candidateStart <= list.length
    ? candidateStart
    : list.length;
  while (idx > 0) {
    const tail = list[idx - 1];
    if (isUncommittedAssistantMessage(tail)) {
      idx -= 1;
      while (idx > 0 && String(list[idx - 1]?.role || '').toLowerCase() !== 'assistant') {
        idx -= 1;
      }
    } else if (tail && String(tail.role || '').toLowerCase() !== 'assistant') {
      idx -= 1;
    } else {
      break;
    }
  }
  return idx;
}
