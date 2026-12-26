// What the model of a local or custom lead reads after a message came in while it was writing an answer or waiting for
// a tool: its own unfinished answer as notes, and what became of its tool calls. The message itself follows after them.

const CALL_HEAD_CHARS = 300;
const LEFT_OUT = '[earlier part left out]';

const newest = (text, max) => (text.length <= max ? text : `${LEFT_OUT}\n${text.slice(-max)}`);

// A half-written call needs its beginning (which file, which command) as well as the place where it stopped.
function callText({ name = '', rawArguments = '' }, max) {
  const args = String(rawArguments || '');
  return `${name || 'tool'} ${args.length <= max ? args : `${args.slice(0, CALL_HEAD_CHARS)}\n${newest(args.slice(CALL_HEAD_CHARS), max)}`}`;
}

/**
 * The answer that was stopped for a message, as the model's own notes: the newest part of its thinking, the reply text
 * and the tool call it was writing, in at most about maxChars. Null when there was nothing yet.
 */
export function unfinishedAnswerNotes({ thinking = '', text = '', toolCalls = [] } = {}, maxChars = 32_000) {
  const parts = [];
  let left = Math.max(400, maxChars);
  const add = (title, body, share, cut = newest) => {
    const clean = typeof body === 'string' ? body.trim() : body;
    if (!clean) return;
    const kept = cut(clean, Math.floor(left * share));
    left = Math.max(200, left - kept.length);
    parts.unshift(`${title}\n${kept}`);
  };
  for (const call of toolCalls.filter((c) => c?.name || c?.rawArguments).slice(0, 4).reverse()) {
    add('Tool call I was writing (it did not run):', call, 0.4, callText);
  }
  add('Reply I was writing:', text, 0.5);
  add('My thinking so far:', thinking, 1);
  if (!parts.length) return null;
  return ['[I stopped here to read the message below. These are my own unfinished notes. I act on the message first and '
    + 'then go on from here without starting over.]', ...parts].join('\n\n');
}

/** The result of a tool call that a steer did not wait for. The call goes on; `stop` is a command that ends it. */
export function stillRunningText({ seconds = 0, output = '', stop = null } = {}) {
  return [`Still running after ${seconds} s. A message from the user came in, so this call goes on in the background. `
    + 'Do not start it again: its full result comes to you by itself, as a message. If nothing else is left to do until '
    + `then, just end your reply.${stop ? ` To stop it: ${stop}` : ''}`,
  ...(output ? [`Output so far:\n${output}`] : [])].join('\n\n');
}

/** The message that brings the result of such a call. */
export function backgroundResultText({ label = 'tool', seconds = 0, output = '' } = {}) {
  return `[Result of the call that went on in the background, after ${seconds} s: ${label}]\n${output || '(no output)'}`;
}

/** The result of a call that had not started when the message came in. */
export const NOT_STARTED_TEXT = 'Not run: a message from the user came in before this call started. Read the message '
  + 'first. Then make the call again if it is still right.';
