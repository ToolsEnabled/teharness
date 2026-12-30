// The names of models, by rule. The hub, the terminal and the browser view share this file, so a model that a
// vendor adds tomorrow gets the same name everywhere and an old name means the same model everywhere.
// No model is written down here: which models exist comes from the hub, which asks the vendors' programs.

// Families that a vendor renamed, and what followed. Without versions: the newest one is taken from the list.
const RENAMED_FAMILIES = Object.freeze({
  'gemini-pro': 'gemini-carbon',
  'gemini-flash': 'gemini-hydrogen',
  'gemini-pro-orchestrator-carbon': 'gemini-pro-orchestrator',
  'orchestrator-carbon': 'gemini-pro-orchestrator',
  'orchestrator-neon': 'gemini-pro-orchestrator-neon',
  gpt: 'gpt-sol',
  'gpt-codex': 'gpt-sol',
  'gpt-codex-spark': 'gpt-astra',
  'gpt-spark': 'gpt-astra',
  spark: 'gpt-astra',
  'grok-code': 'grok',
  'grok-fast': 'grok-build-fast',
  teci: 'teci-preview',
  'teci-2b': 'teci-preview',
  'teci-2b-moe': 'teci-preview',
});
const LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'fast', 'ultrafast', 'standard']);
const EFFORT_AT_END = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/i;

/** Splits a model ID into its family and version: "x-pro-4-2" is family "x-pro", version [4, 2]. */
export function modelVersion(id) {
  const family = [];
  const version = [];
  for (const word of String(id || '').toLowerCase().replace(/\[.*$/, '').split('/').pop().split('-')) {
    if (/^\d{6,}$/.test(word)) continue;       // the date of a snapshot
    if (/^v?\d+(?:\.\d+)*$/.test(word)) version.push(...word.replace(/^v/, '').split('.').map(Number));
    else if (word) family.push(word);
  }
  return { family: family.join('-'), version };
}

export function newerVersion(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

/** The first word of an ID says who makes the model: every ID of one vendor begins with it. */
export const modelMaker = (id) => String(id || '').toLowerCase().split('/').pop().split(/[-.]/)[0].replace(/\d+$/, '');

/** A readable name for a model ID, for models that no list has named yet. */
export function modelNames(id) {
  const words = [];
  let number = false;
  for (const word of String(id || '').split('/').pop().split('-')) {
    if (/^\d{6,}$/.test(word)) continue;
    const digits = /^\d{1,2}$/.test(word);
    if (digits && number) words[words.length - 1] += `.${word}`;
    else words.push(word === 'gpt' ? 'GPT' : word.charAt(0).toUpperCase() + word.slice(1));
    number = digits;
  }
  if (words[0] === 'GPT' && words.length > 1) words.splice(0, 2, `GPT-${words[1]}`);
  const label = (words.join(' ') || String(id || '')).slice(0, 60);
  let short = label;
  if (words[0] === 'Claude' && words.length > 1) short = words.slice(1).join(' ');
  else if (words[0] === 'Gemini') short = ['Gem', ...words.slice(1)].join(' ');
  return { label, short: short.slice(0, 16).trim() };
}

/** The offered model with exactly this ID, label or short name, also with its effort at the end of the ID. */
export function offeredModel(rows, text) {
  const wanted = String(text || '').trim();
  if (!wanted || !Array.isArray(rows)) return null;
  const low = wanted.toLowerCase();
  const row = rows.find((m) => m.id === wanted)
    || rows.find((m) => m.id.toLowerCase() === low || m.label?.toLowerCase() === low || m.short?.toLowerCase() === low);
  if (row) return { row, effort: null };
  const level = EFFORT_AT_END.exec(low);
  const base = level && rows.find((m) => m.effortInModelId && m.id.toLowerCase() === level[1]
    && (!m.efforts?.length || m.efforts.includes(level[2])));
  return base ? { row: base, effort: level[2] } : null;
}

/**
 * The offered model that somebody means: an ID or name, a family ("opus", "gemini pro") or an older name. A
 * version that is not offered leads to the newest model of its family.
 */
export function meantModel(rows, text) {
  const exact = offeredModel(rows, text);
  if (exact) return exact;
  let spoken = String(text || '').trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '').replace(/^gem-/, 'gemini-');
  if (!spoken || !Array.isArray(rows)) return null;
  const level = EFFORT_AT_END.exec(spoken);
  if (level) spoken = level[1];
  const { family: said, version } = modelVersion(spoken);
  if (!said || LEVELS.has(said)) return null;
  const family = RENAMED_FAMILIES[said] || said;
  const all = rows.map((row) => ({ row, ...modelVersion(row.id) }));
  const same = all.filter((m) => m.family === family);
  const relatives = same.length ? same : all.filter((m) => m.family.endsWith(`-${family}`));
  if (!relatives.length) return null;
  const row = ((version.length && relatives.find((m) => m.version.join('.') === version.join('.')))
    || relatives.reduce((a, b) => (newerVersion(b.version, a.version) ? b : a))).row;
  const effort = level && row.effortInModelId && row.efforts?.includes(level[2]) ? level[2] : null;
  return { row, effort };
}

/** "3 h", "2 days": how long ago the vendor's program gave its list. */
export function listAge(at, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(at || '')) / 1000));
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 90) return 'just now';
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86_400)} days ago`;
}
