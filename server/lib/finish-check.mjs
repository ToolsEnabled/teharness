/**
 * finish-check.mjs — finds an answer that leaves finished work unused: built but not switched on, or a rest that the
 * agent names itself. The hub then sends the work back to the agent (RuntimeBuilder, "Finish check").
 *
 * It only reads what the agent wrote. It stays quiet when the person asked for less (a plan, a review, no release),
 * when the agent names what blocks it, and when the turn changed nothing.
 */
const NOT_LIVE = [
  /\b(?:not|isn['’]t|aren['’]t|wasn['’]t|hasn['’]t|haven['’]t|never|nothing(?: is| was)?)(?: been| is| are)?(?: yet)?(?: been)? (?:yet )?(?:deployed|released|live|shipped|rolled out|switched on|turned on|activated|installed|wired (?:in|up)|merged)\b/i,
  /\bready (?:to|for) (?:be )?(?:deploy(?:ed|ment)?|releas(?:e|ed)|ship(?:ped)?|merged?|go live|rollout|roll out|cutover|install(?:ed)?)\b/i,
  /\b(?:staged|parked|queued) (?:for|until)\b[^.\n]{0,40}\b(?:deploy\w*|release|rollout|cutover)\b/i,
  /\b(?:left|leaving|stays?|is still) (?:it |them |this )?(?:switched off|turned off|disabled|off by default)\b/i,
];
const REST = [
  /^\s*(?:[-*#>\s]*)(?:\*\*)?(?:still to do|remaining work|not done(?: yet)?|left to do|unfinished|open work|to do next)\b/im,
  /\b(?:not|isn['’]t) (?:yet )?(?:finished|complete|done)(?: yet)?\b/i,
];
// An intent-only reply: the agent announces it will check/resume, but did no work.
// Such a turn must never close as Done — it is sent back for the real work.
// Kept narrow on purpose: "will look like" / "will check nothing" are ordinary
// prose, so bare "will check|look|inspect" and "let me ..." are not triggers.
const INTENT_ONLY = /\b(?:resuming|checking the (?:lane|state|status)|before repeating|to see what'?s already done|checking first)\b/i;

// The agent says what stops it, or that the person holds the step back.
const NAMED_BLOCKER = /^\s*(?:[-*>\s]*)(?:\*\*)?blocked(?: by)?\s*:/im;
const HELD = /\b(?:you (?:asked|told|said|wanted)|as you asked|on your word|your (?:go|word|ok|approval|decision)|until you (?:say|approve|decide)|(?:launch|publication|publish|release) hold|on hold)\b/i;
const ASKED_FOR_LESS = /\b(?:(?:do not|don['’]?t|dont|never|without|no)\b[^.\n]{0,30}\b(?:deploy\w*|releas\w*|publish\w*|ship\w*|push\w*|merg\w*|install\w*|chang\w*|build\w*|implement\w*)|(?:plan|draft|preview|mock-?up|review|audit|explain|answer|question|research)\s+only|only (?:a |the )?(?:plan|draft|preview|review|answer)|just (?:a |the )?(?:plan|draft|preview|review|answer|look)|(?:wait|hold)(?: for)? (?:my|me|on|off|until)|before (?:you )?(?:deploy|release|publish|ship)|(?<!(?:n['’]?t|not|never) )stop|pause)\b/i;
const CHANGES = /write|edit|patch|create|delete|move|run_command|exec|bash|shell|terminal|command|apply/i;

function proseOf(text) {
  return String(text || '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/^\s*>.*$/gm, ' ');
}

export function turnChangedSomething(toolEvents) {
  return (Array.isArray(toolEvents) ? toolEvents : []).some((event) => CHANGES.test(String(event?.name || event?.toolName || '')));
}

/** An ACT turn that did no tool work and only announced intent, as { kind, quote }, or null. */
export function findNoWorkTurn({ reply, mode = 'ACT', toolEvents = [] } = {}) {
  if (String(mode).toUpperCase() !== 'ACT') return null;
  if (Array.isArray(toolEvents) && toolEvents.length > 0) return null;
  // The cap is on the raw reply, not the prose: a long technical answer whose
  // code blocks proseOf strips must still count as an answer, not an intent.
  if (String(reply || '').length > 800) return null;
  const text = proseOf(reply);
  // A named blocker is a legitimate terminal answer, never an intent-only turn.
  if (!text.trim() || NAMED_BLOCKER.test(text) || !INTENT_ONLY.test(text)) return null;
  return { kind: 'no-work', quote: text.replace(/\s+/g, ' ').trim().slice(0, 240) };
}

/** What the answer leaves open, as { kind, quote }, or null. */
export function findUnfinishedWork({ reply, request = '', mode = 'ACT', toolEvents = [] } = {}) {
  if (String(mode).toUpperCase() === 'READ' || !turnChangedSomething(toolEvents)) return null;
  if (ASKED_FOR_LESS.test(proseOf(request))) return null;
  const text = proseOf(reply);
  if (NAMED_BLOCKER.test(text)) return null;
  for (const [kind, patterns] of [['not-live', NOT_LIVE], ['rest', REST]]) {
    for (const pattern of patterns) {
      const hit = text.match(pattern);
      if (!hit) continue;
      const from = Math.max(text.lastIndexOf('\n', hit.index), text.lastIndexOf('. ', hit.index)) + 1;
      const ends = ['. ', '\n'].map((mark) => text.indexOf(mark, hit.index + hit[0].length)).filter((at) => at > 0);
      const sentence = text.slice(from, ends.length ? Math.min(...ends) + 1 : undefined).replace(/\s+/g, ' ').trim();
      if (HELD.test(sentence)) continue;
      return { kind, quote: sentence.slice(0, 240) };
    }
  }
  return null;
}

/** The message that sends the work back. It gives no new permission: the person's own limits stay. */
export function finishMessage(found) {
  return [
    'Unfinished-work continuation (internal automation, not a new request from the person).',
    `Your last answer leaves this open: "${found.quote}"`,
    found.kind === 'not-live'
      ? 'Finished work that nobody can use is not finished. If the request already covers it, put it into use now through the normal release steps, check that it works where the person uses it, and say what you checked.'
      : found.kind === 'no-work'
      ? 'You ended the turn with no tool work and only an intent statement. Do the work now with tools, verify the result, and report what you checked.'
      : 'Finish the rest of the request now and check the result.',
    'Preserve explicit user limits and genuinely external dependencies. This continuation does not allow spending, deleting, publishing or anything else that the person has not already allowed.',
    'If something really stops you, start a line with "Blocked:" and name the exact thing and who can clear it. Do not ask for permission that you already have.',
  ].join('\n');
}
