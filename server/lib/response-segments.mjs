// Shared vendor-agnostic response-segment accumulator for multi-step agent turns.
// Separates distinct response blocks (e.g., commentary -> tool calls -> next update -> final answer)
// cleanly during streaming and preserves delimiters when turn_completed returns a flat joined string.

export const DEFAULT_SEGMENT_DELIMITER = '\n\n---\n\n';

// The responses a turn's text holds, in order (the clients split them the same way, web/turn-timeline.js).
export function splitResponseSegments(text) {
  return String(text ?? '').split(DEFAULT_SEGMENT_DELIMITER).map((part) => part.trim()).filter(Boolean);
}

/** What follows the given texts in `whole`, compared without white space, or null when it does not begin with them. */
export function textAfterSegments(whole, segments) {
  const text = String(whole ?? '');
  const start = segments.join('').replace(/\s+/g, '');
  let at = 0;
  for (let i = 0; i < start.length; i += 1) {
    while (at < text.length && /\s/.test(text[at])) at += 1;
    if (text[at] !== start[i]) return null;
    at += 1;
  }
  return text.slice(at).trim();
}

function normalizeWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function createResponseAccumulator({ delimiter = DEFAULT_SEGMENT_DELIMITER } = {}) {
  const segments = []; // Array<{ id: string | null, text: string }>
  let breakPending = false;

  return {
    markToolBoundary() {
      if (segments.length > 0 && segments[segments.length - 1].text.trim()) {
        breakPending = true;
      }
    },

    pushDelta(text, itemId = null) {
      if (typeof text !== 'string' || !text) return;
      const cleanId = typeof itemId === 'string' && itemId.trim() ? itemId.trim() : null;
      const last = segments[segments.length - 1];
      const idChanged = Boolean(cleanId && last?.id && last.id !== cleanId);
      if (!last || breakPending || idChanged) {
        // Avoid starting a spurious empty segment from stray boundary newlines.
        if (!text.trim() && last) return;
        segments.push({ id: cleanId, text });
        breakPending = false;
      } else {
        if (cleanId && !last.id) last.id = cleanId;
        last.text += text;
      }
    },

    setFullItem(text, itemId = null) {
      if (typeof text !== 'string') return;
      const cleanId = typeof itemId === 'string' && itemId.trim() ? itemId.trim() : null;
      const last = segments[segments.length - 1];
      if (cleanId && last && last.id === cleanId) {
        last.text = text;
        breakPending = false;
        return;
      }
      if (!last || breakPending || (cleanId && last.id && last.id !== cleanId)) {
        if (text.trim()) {
          segments.push({ id: cleanId, text });
          breakPending = false;
        }
        return;
      }
      if (cleanId && !last.id) last.id = cleanId;
      last.text = text;
    },

    replaceAll(text) {
      segments.length = 0;
      breakPending = false;
      if (typeof text === 'string' && text.length) {
        segments.push({ id: null, text });
      }
    },

    reset() {
      segments.length = 0;
      breakPending = false;
    },

    snapshot() {
      return {
        segments: segments.map((seg) => ({ id: seg.id, text: seg.text })),
        breakPending,
      };
    },

    restore(snap) {
      segments.length = 0;
      breakPending = Boolean(snap?.breakPending);
      if (Array.isArray(snap?.segments)) {
        for (const seg of snap.segments) {
          if (seg && typeof seg.text === 'string') {
            segments.push({ id: seg.id ?? null, text: seg.text });
          }
        }
      }
    },

    render() {
      return segments.map((seg) => seg.text.trim()).filter(Boolean).join(delimiter);
    },

    reconcileFinal(finalText, { preserveEarlierSegments = true } = {}) {
      const rendered = this.render();
      if (finalText === undefined || finalText === null) return rendered;
      if (typeof finalText !== 'string') return rendered;
      // An empty final (Claude `result: ""`) never erases what the agent already said during the turn: the
      // streamed responses are the record of its work. Codex (preserveEarlierSegments false) keeps its own rule.
      if (finalText === '' && preserveEarlierSegments) return rendered;
      if (!finalText.trim()) return finalText;
      const nonEmpty = segments.filter((seg) => seg.text.trim());
      if (nonEmpty.length <= 1) return finalText;

      // Providers like Antigravity (`agy stream-json`) flatten multi-step agent_response
      // blocks with a single `\n` in result.response. Preserve our delimited segments
      // when result.response matches the exact same streamed text modulo whitespace.
      const flatStreamed = normalizeWhitespace(nonEmpty.map((seg) => seg.text).join(' '));
      const flatFinal = normalizeWhitespace(finalText);
      if (flatStreamed === flatFinal) return rendered;

      if (!preserveEarlierSegments) return finalText;

      // If finalText contains only the last segment (e.g., Claude `result`), keep earlier
      // streamed response segments delimited above it.
      const lastText = nonEmpty[nonEmpty.length - 1].text.trim();
      if (normalizeWhitespace(lastText) === flatFinal) return rendered;

      // If finalText equals our streamed segments plus an unstreamed trailing segment, append cleanly.
      const lastIdx = finalText.lastIndexOf(lastText);
      if (lastText && lastIdx >= 0) {
        const prefixFlat = normalizeWhitespace(finalText.slice(0, lastIdx + lastText.length));
        if (prefixFlat === flatStreamed) {
          const tail = finalText.slice(lastIdx + lastText.length).trim();
          return tail ? `${rendered}${delimiter}${tail}` : rendered;
        }
      }
      return finalText;
    },

    segmentCount() {
      return segments.filter((seg) => seg.text.trim()).length;
    },
  };
}
