// What a command-line program has written down of a conversation: the proof that a message which landed was read.
//
// Antigravity, Codex, Claude Code and Grok each keep a file with every step of a conversation, and a conversation that is
// resumed goes on with what that file holds. So this file says what became of a message, and not the moment when it was
// handed over: it counts as read only when an answer of the model follows it there.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEAD_CHARS = 400;
const DISTINCT_CHARS = 16;
const TAIL_BYTES = 65_536;
const LONG_TAIL_BYTES = 16 * TAIL_BYTES;

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const textOf = (content) => (Array.isArray(content) ? content.map((part) => part?.text || '').join(' ') : content);
const wordsOf = (value) => (value && typeof value === 'object' ? Object.values(value).map(wordsOf).join(' ') : String(value ?? ''));

// For each program: the text that a row gives to the model as a message, and whether the row ends an answer of the model.
const PROGRAMS = {
  antigravity: {
    message: (row) => row.content,
    isAnswer: (row) => row.type === 'PLANNER_RESPONSE' && row.status === 'DONE',
  },
  codex: {
    message: (row) => (row.type === 'response_item' && row.payload?.role === 'user' ? textOf(row.payload.content) : ''),
    isAnswer: (row) => row.type === 'token_usage_record',
    // Codex starts the tools of an answer while it still writes it, and a message then cuts the rest of it off. Between
    // the end of such an answer and the results of its tools, which come together when all of them have ended, nothing is
    // cut and another request is sure to follow.
    takesMessage(rows) {
      const steps = rows.filter((row) => row.type === 'token_usage_record' || row.type === 'response_item');
      const isInput = ({ payload }) => ['user', 'developer'].includes(payload?.role) || String(payload?.type).endsWith('_output');
      const answer = steps.slice(steps.findLastIndex(isInput) + 1);
      return answer.at(-1)?.type === 'token_usage_record' && answer.some(({ payload }) => payload?.call_id);
    },
  },
  claude: {
    message: (row) => textOf(row.type === 'attachment' && row.attachment?.type === 'queued_command' ? row.attachment.prompt
      : row.type === 'user' ? row.message?.content : ''),
    isAnswer: (row) => row.type === 'assistant' && !row.isSidechain && !row.isApiErrorMessage,
    // Written when a message comes in, before the model gets it.
    isNote: (row) => row.type === 'queue-operation',
  },
  grok: {
    message: (row) => (row.type === 'user' ? textOf(row.content) : ''),
    isAnswer: (row) => row.type === 'assistant',
  },
};

// The complete rows of a file between two byte positions. A row that is cut or still being written is left out.
function readRows(file, from, to) {
  const buffer = Buffer.alloc(to - from);
  const fd = fs.openSync(file, 'r');
  try {
    let filled = 0;
    while (filled < buffer.length) {
      const got = fs.readSync(fd, buffer, filled, buffer.length - filled, from + filled);
      if (!got) break;
      filled += got;
    }
  } finally {
    fs.closeSync(fd);
  }
  return buffer.toString('utf8').split('\n').flatMap((line) => {
    try {
      const row = JSON.parse(line);
      return row && typeof row === 'object' ? [row] : [];
    } catch {
      return [];
    }
  });
}

// The last rows of a file, back to one that passes the test, or none when it is not among the last `most` bytes.
function lastRows(file, size, test, most = Infinity) {
  for (let take = TAIL_BYTES; ; take *= 16) {
    const from = Math.max(0, size - take);
    const rows = readRows(file, from, size);
    if (rows.some(test)) return rows;
    if (!from || take >= most) return [];
  }
}

function ownFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Not a file of this user');
  return stat;
}

/**
 * Where the steps that a hook of Antigravity adds now will be written, or null when the transcript is not the one of this
 * conversation or is behind it. Nothing may land then: nobody could tell what became of it. (The hooks run one after
 * another, and the file already holds what those before this one have added.)
 */
export function transcriptPosition({ transcriptPath, conversationId, initialNumSteps } = {}) {
  try {
    if (!path.isAbsolute(transcriptPath) || !conversationId || !transcriptPath.split(/[\\/]/).includes(conversationId)) return null;
    const { size } = ownFile(transcriptPath);
    const isStep = (row) => Number.isInteger(row.step_index);
    const last = lastRows(transcriptPath, size, isStep).findLast(isStep)?.step_index;
    return last >= initialNumSteps - 1 ? { file: transcriptPath, at: size, step: last + 1 } : null;
  } catch {
    return null;
  }
}

/** The file in which Claude Code or Grok keeps the conversation `id`, or null. Codex names its file itself. */
export function findRecord(program, id, env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const [root, name] = {
    claude: [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects'), `${id}.jsonl`],
    grok: [path.join(env.GROK_HOME || path.join(home, '.grok'), 'sessions'), path.join(String(id), 'chat_history.jsonl')],
  }[program] || [];
  try {
    // One folder for each working folder, each program with its own way to name them.
    return fs.readdirSync(root).map((folder) => path.join(root, folder, name)).find((file) => fs.existsSync(file)) || null;
  } catch {
    return null;
  }
}

/**
 * Where a message will be written that Codex, Claude Code or Grok gets now. Null when nobody could tell what became of
 * it: the program has written nothing to its record since `since`, or no answer that is known here. `takesMessage` tells
 * for Codex whether the model waits for the tools of a complete answer.
 */
export function recordPosition(program, file, since) {
  try {
    const { isAnswer, takesMessage } = PROGRAMS[program];
    const { size, ino, mtimeMs } = ownFile(file);
    const rows = mtimeMs >= since ? lastRows(file, size, isAnswer, LONG_TAIL_BYTES) : [];
    return rows.length ? { proof: { program, file, at: size, inode: ino }, takesMessage: takesMessage?.(rows) } : null;
  } catch {
    return null;
  }
}

/** Where a steer will be written that Codex, Claude Code or Grok gets now, or null when it keeps no record here yet. */
export function steerPosition(program, file) {
  try {
    const { size, ino } = ownFile(file);
    return { program, file, at: size, inode: ino, steer: true };
  } catch {
    return null;
  }
}

/** The beginning of a landed text, by which it is found again in the record. */
export const landedHead = (text) => oneLine(text).slice(0, HEAD_CHARS);

/**
 * What became of something that landed at `proof`: 'answered' by the model, 'given' to it, or 'absent'. It is 'lost' when
 * the model has answered since then and it is still not there.
 */
export function landingState(proof) {
  if (!proof) return 'absent';
  const { message, isAnswer, isNote } = PROGRAMS[proof.program || 'antigravity'];
  let rows;
  let goesOn;
  try {
    const { size, ino } = fs.statSync(proof.file);
    // Grok writes a new file when it compacts a conversation.
    goesOn = size >= proof.at && (!proof.inode || proof.inode === ino);
    rows = readRows(proof.file, goesOn ? proof.at : 0, size);
  } catch {
    return 'absent';
  }
  let at = rows.findIndex((row) => !(row.step_index < proof.step) && oneLine(message(row)).includes(proof.head));
  // A program nearly always gives a steer to the model, and it must not be sent a second time only because it is written
  // down in another way: after an update of the program its words are enough, and a new file can hold it in a summary.
  if (at < 0 && proof.steer) {
    if (!goesOn) return 'answered';
    if (proof.head.length >= DISTINCT_CHARS) {
      at = rows.findIndex((row) => !isAnswer(row) && !isNote?.(row) && oneLine(wordsOf(row)).includes(proof.head));
    }
  }
  const answered = rows.slice(at + 1).some(isAnswer);
  if (at < 0) return answered ? 'lost' : 'absent';
  return answered ? 'answered' : 'given';
}
