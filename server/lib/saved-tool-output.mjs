/**
 * saved-tool-output.mjs — bounded parser for CLI large-tool-output saved-file notes.
 *
 * Handles:
 *  - Antigravity / Gemini CLI notes: `file:///.../.system_generated/steps/<n>/output.txt`
 *    or bare paths containing `/.system_generated/steps/<n>/output.txt`
 *  - Claude Code saved tool outputs: `.../tool-results/<name>.{txt,json}`
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_SAVED_OUTPUT_BYTES = 256 * 1024;

const SAVED_FILE_URI_RE = /file:\/\/[^\s"'`<>)\]]+(?:\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt|tool-results[\\/][^\s"'`<>)\]]+\.(?:txt|json))/i;
const SAVED_PATH_RE = /(?:^|[\s(`"'\[])((?:\/|[A-Za-z]:[\\/])[^\s"'`<>)\]]+(?:\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt|tool-results[\\/][^\s"'`<>)\]]+\.(?:txt|json)))/i;

export function savedResultPath(text) {
  if (typeof text !== 'string' || !text) return null;
  const uriMatch = text.match(SAVED_FILE_URI_RE);
  if (uriMatch) {
    try {
      return fileURLToPath(uriMatch[0]);
    } catch {
      return uriMatch[0].replace(/^file:\/\//i, '');
    }
  }
  const pathMatch = text.match(SAVED_PATH_RE);
  if (pathMatch && pathMatch[1]) {
    return pathMatch[1];
  }
  return null;
}

export function readBoundedSavedFile(filePath, { maxBytes = DEFAULT_MAX_SAVED_OUTPUT_BYTES } = {}) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.floor(Number(maxBytes))
    : DEFAULT_MAX_SAVED_OUTPUT_BYTES;
  let fd = null;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile()) return null;
    fd = fs.openSync(filePath, 'r');
    const toRead = Math.min(st.size, cap + 1);
    const buf = Buffer.alloc(toRead);
    const n = fs.readSync(fd, buf, 0, toRead, 0);
    const truncated = n > cap || st.size > cap;
    const text = buf.subarray(0, Math.min(n, cap)).toString('utf8');
    return truncated ? `${text}\n... [truncated saved output at ${cap} bytes]` : text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function resolveSavedToolOutputText(text, { maxBytes = DEFAULT_MAX_SAVED_OUTPUT_BYTES, resolveFile = null } = {}) {
  const saved = savedResultPath(text);
  if (!saved) return { resolved: false, path: null, text: String(text || '') };
  const target = typeof resolveFile === 'function' ? resolveFile(saved) : saved;
  const content = target ? readBoundedSavedFile(target, { maxBytes }) : null;
  if (content === null) return { resolved: false, path: saved, text: String(text || '') };
  return { resolved: true, path: saved, text: content };
}
