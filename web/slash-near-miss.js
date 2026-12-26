// A command typed without its space ("/schedulerok lets try it") or with a stray character
// ("/theme'") is not a command the harness knows, so it used to leave as an ordinary message or as
// an unknown command for the agent. This finds the command that was almost certainly meant, so the
// client can ask before anything is sent. Pure text logic, shared by the terminal and the app.

const MIN_COMMAND_LETTERS = 4;

// `commands` is a list of command names with their leading slash. Returns the corrected text, or
// null when the text is a known command, an ordinary message, or a file path.
export function slashNearMiss(text, commands) {
  const raw = String(text || '');
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  const firstLine = raw.split('\n', 1)[0];
  const head = /^\/([A-Za-z][A-Za-z-]*)(\S*)/.exec(firstLine);
  if (!head) return null;
  const token = head[1].toLowerCase();
  const glued = head[2];
  const known = new Set((commands || []).map((c) => String(c || '').toLowerCase()).filter((c) => c.startsWith('/')));
  const after = raw.slice(1 + head[1].length + glued.length);
  if (known.has(`/${token}`)) {
    // A known command with its argument or a stray character stuck to it ("/loop5m", "/theme'").
    if (!glued || /^[/:.]/.test(glued)) return null;
    const arg = glued.replace(/^[^\w]+/, '');
    return `/${token}${arg ? ` ${arg}` : ''}${after}`.trimEnd();
  }
  // "/home/user/notes.txt" is a path, and "/name:skill" or "/name_2" belong to an agent's own commands.
  if (/^[/:.\w]/.test(glued)) return null;
  let best = null;
  for (const cmd of known) {
    const name = cmd.slice(1);
    if (name.length < MIN_COMMAND_LETTERS || name.length >= token.length || !token.startsWith(name)) continue;
    if (!best || name.length > best.length) best = name;
  }
  if (!best) return null;
  return `/${best} ${token.slice(best.length)}${after}`.trimEnd();
}
