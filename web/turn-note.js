// The note shown in place of an agent reply when the reply has no text.
// A finished turn without a message is normal: the agent did its work with tools and had nothing to add in writing.
// It must read as done, not as an error; only a failed turn says that it ended without a reply.

// Notes saved by earlier releases for a completed turn with no text.
const EARLIER_DONE_NOTES = Object.freeze(['The provider finished without a written reply.']);

/** The note for a completed turn with no text, from the tool steps it ran ("Done · worked in 3 tool steps"). */
export function doneNote(toolEvents) {
  const steps = Array.isArray(toolEvents)
    ? toolEvents.filter((event) => event && (event.kind === 'tool' || event.kind === 'edit')).length
    : 0;
  return steps > 0 ? `Done · worked in ${steps} tool step${steps === 1 ? '' : 's'}` : 'Done';
}

/** What to show for a message that has no text yet (or none at all). */
export function emptyReplyNote(message) {
  const status = typeof message?.statusLine === 'string' ? message.statusLine : '';
  if (message?.streaming) return status || 'Working…';
  if (status && !EARLIER_DONE_NOTES.includes(status)) return status;
  return message?.turnFailed ? 'The turn ended without a reply.' : 'Done';
}

/** True when the note is a normal completion, so clients show it quietly instead of as a warning. */
export function isDoneNote(message) {
  return !message?.streaming && !message?.turnFailed && /^Done\b/.test(emptyReplyNote(message));
}

/** Titles of the messages in a chat that neither the user nor the lead has written. */
export const NOTE_TITLES = Object.freeze({ 'worker-result': 'Worker result', 'model-gone': 'Model' });
