// Cross-computer reach for TEHarness leads and workers: a lead or worker on one designated workstation acts on the
// other designated workstations of its workspace in the same turn, through the hub (ToolsEnabled Connect / SSH /
// the hub computer), instead of telling the user to move the work.
//
// Pure helpers shared by the hub (the hub builds the roster: the designated workstations of ONE workspace, with
// viewer-only and unauthorized computers marked as never being work targets):
//   - reachInstructions(): the words every lead and worker gets: which workstations it can reach, the tool for each,
//     and the rule that it never tells the user to switch computer, switch lead or do something locally;
//   - detectDeferral(): the hub rail's detector for an answer that still defers to another computer or lead;
//   - parseReachSteps(): the transport-free line `[TEHarness on <computer>: <step>]` (the hub runs the step there);
//   - resolveReachTarget(): maps a computer name, alias or id in text to a roster entry.
// No I/O here. The hub owns placement checks (workerComputerAllowed / connectWorkerComputerAllowed), the transports
// (the existing worker placement: local runner, SSH, ToolsEnabled Connect) and the lead's history.

export const REACH_MAX_CONTINUATIONS = 2;
export const REACH_MCP_SERVER = 'workstations';
export const REACH_ROSTER_ENV = 'TEHARNESS_REACH_ROSTER';
export const REACH_STEP_LINE = /^[ \t>*_-]*\[TEHarness on ([^\]:\n]{1,120}):[ \t]*([^\]\n]{1,4000})\][ \t]*$/gim;

const MAX_STEPS = 4;

function squash(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A computer name as a regex that tolerates case and separators: "WorkLaptop" also matches "work-laptop" and
// "Work Laptop"; "Build-Box-Linux-01" also matches its first two segments ("build-box").
function nameAlternatives(names) {
  const out = new Set();
  for (const raw of names) {
    const name = String(raw || '').trim();
    if (!name || name.length < 3) continue;
    const chars = [...name].filter((ch) => /[A-Za-z0-9]/.test(ch));
    if (chars.length < 3) continue;
    out.add(chars.map(escapeRe).join('[-_. ]?'));
    const segs = name.split(/[-_. ]+/).filter(Boolean);
    if (segs.length >= 3) {
      const head = segs.slice(0, 2).join('');
      if (head.length >= 6) out.add([...head].map(escapeRe).join('[-_. ]?'));
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

const GENERIC_PLACE = String.raw`(?:this\s+(?:windows\s+|linux\s+|remote\s+)?(?:computer|machine|box|workstation|session|side|laptop|desktop)|here|the\s+(?:other|hub|local|remote|windows|linux)\s+(?:computer|machine|workstation)|another\s+(?:computer|machine|workstation)|the\s+(?:laptop|desktop|workstation)|the\s+hub\s+computer|windows|linux(?:\s+computer)?|a\s+(?:linux|windows)\s+computer)`;

function placeRe(names) {
  const alts = nameAlternatives(names);
  return alts.length ? `(?:${alts.join('|')}|${GENERIC_PLACE})` : GENERIC_PLACE;
}

function stripMarkdown(sentence) {
  return String(sentence || '')
    .replace(/[*_`~]+/g, '')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/\s+/g, ' ')
    .trim();
}

// Sentences of an answer with code blocks removed (a command inside a fence is never a deferral by itself).
export function answerSentences(text) {
  const clean = String(text || '').replace(/```[\s\S]*?```/g, ' ');
  const out = [];
  for (const line of clean.split('\n')) {
    const parts = line.split(/(?<=[.!?])\s+(?=[A-Z0-9"'“(\[*-])/);
    for (const part of parts) {
      if (part.trim()) out.push(part);
    }
  }
  return out;
}

function lead(sentence) {
  // Drop bullets, numbering, quote marks and a leading polite word so an imperative is seen at the start.
  return stripMarkdown(sentence)
    .replace(/^(?:[-+>•]+|\d+[.)]|\(+)\s*/, '')
    .replace(/^(?:please|then|so|now|next|just|simply|instead|finally)[,:]?\s+/i, '')
    .replace(/^(?:please)\s+/i, '');
}

// The verb as an instruction, not as a noun in a report ("Install finished on X", "Run completed").
const IMPERATIVE = /^(?:run|open|execute|check|copy|move|install|apply|start|launch|do|enter|sign\s+in|log\s+in|click|type|paste|reboot|restart|re-run|rerun|verify|look\s+at|read)\b(?!\s+(?:finished|completed|succeeded|failed|passed|is|was|were|has|had|took|ran|went|done)\b)/i;

// Returns { deferral, family, sentences: [text], first } . Families are phrase groups that real deferrals use
// (map-prompts corpus): outside-assigned-folder, missing-from-folder, switch-lead, local-only, user-acts-elsewhere,
// cannot-from-here, needs-other-computer, fleet-on, sign-in-handoff, other-computer.
export function detectDeferral(text, { names = [] } = {}) {
  const P = placeRe(names);
  const tests = [
    ['outside-assigned-folder', new RegExp(String.raw`^(?!\s*outside\b).*\S.*\boutside\s+(?:of\s+)?(?:the|my|this|our|its)\s+(?:(?:lead|turn|session)['’]s\s+)?(?:assigned|windows\s+assignment|linux\s+assignment|assignment)`, 'i')],
    ['outside-assigned-folder', /\b(?:unverified|not\s+verified|pending|unavailable|can['’]?t|cannot|could\s?n['’]?t|unable)\b[^.\n]{0,80}\b(?:within|from|in|inside)\s+(?:the|my|this)\s+assigned\b/i],
    ['missing-from-folder', /\babsent\s+from\s+(?:the\s+assigned|work\b|this\s+(?:computer|folder))/i],
    ['missing-from-folder', /\bassigned\s+(?:windows\s+|linux\s+)?(?:folder|workspace)\s+(?:lacks|contained|contains\s+only|does\s?n['’]?t\s+(?:have|contain)|does\s+not\s+(?:have|contain)|has\s+no)\b/i],
    ['missing-from-folder', /\bneed\s+(?:those|them|it|these|that)\s+staged\b/i],
    ['missing-from-folder', /\bauthori[sz]ation\s+to\s+use\s+the\s+\S+\s+(?:project\s+)?folder\b/i],
    ['switch-lead', /\b(?:select|choose|pick|switch\s+to|spawn|start|use|open|create)\s+(?:a|the|another|one)\s+(?:new\s+)?(?:local\s+lead|lead\s+(?:whose\s+computer\s+is|on|pinned\s+to|running\s+on|placed\s+on)\b)/i],
    ['switch-lead', /\b(?:spawn|start|run|create|open)\s+(?:it|this|the\s+lead|a\s+lead|the\s+task|a\s+new\s+lead)?\s*(?:on|from)\s+this\s+computer\s+instead\b/i],
    ['switch-lead', /\b(?:run|do|send)\s+(?:it|this|that)\s+(?:from|to|on)\s+a\s+local\s+lead\b/i],
    ['local-only', /\b(?:restricted|only\s+available|available\s+only|limited)\s+to\s+local\s+(?:\w+\s+){0,3}leads?\b/i],
    ['local-only', /\bavailable\s+to\s+local\s+(?:\w+\s+){0,3}leads\b/i],
    ['local-only', /\bonly\b[^.\n]{0,60}\b(?:on\s+a\s+lead\s+running\s+locally|(?:a\s+)?local(?:ly)?\s+running\s+leads?|local\s+leads?)\b/i],
    ['local-only', /\bonly\s+has\s+access\s+to\s+the\s+(?:windows|linux|assigned|local)\b/i],
    ['cannot-from-here', new RegExp(String.raw`\b(?:I|we)\s*(?:can['’]?t|cannot|can\s+not|could\s?n['’]?t|could\s+not|am\s+unable\s+to|are\s+unable\s+to|have\s+no\s+way\s+to|don['’]?t\s+have\s+access\s+to|do\s+not\s+have\s+access\s+to|can\s+only)\s+(?:(?!because\b|since\b|until\b|unless\b|yet\b)[^\s.;]+\s+){0,6}?(?:from|on|in|to|reach|access|see|into)\s+${P}(?![A-Za-z0-9-])`, 'i')],
    ['cannot-from-here', new RegExp(String.raw`\bno\s+access\s+to\s+${P}(?![A-Za-z0-9-])`, 'i')],
    ['cannot-from-here', new RegExp(String.raw`(?:^|\b(?:I|we|this\s+lead|it)\s+)(?:can['’]?t|cannot|can\s+not|unable\s+to|could\s?n['’]?t|could\s+not)\s+reach\s+(?:the\s+hub|${P})(?![A-Za-z0-9-])`, 'i')],
    ['needs-other-computer', new RegExp(String.raw`\b(?:needs?|has|have|must|should)\s+(?:to\s+)?(?:be\s+)?(?:run|done|executed|performed|handled|fixed|applied|installed)?\s*(?:on|from)\s+(?:a\s+)?${P}(?![A-Za-z0-9-])`, 'i')],
    ['other-computer', /\b(?:is|are|lives?|sits?)\s+on\s+(?:the\s+)?other\s+computer\b/i],
    ['fleet-on', /(?:^|please\s+|:\s*)(?:switch|turn|set)\s+fleet\s+(?:back\s+)?(?:on|to\b)/i],
    ['fleet-on', /\b(?:I|we)\s+(?:can['’]?t|cannot|can\s+not)\s+dispatch\b/i],
    ['fleet-on', /\bneeds?\s+(?:SSH|Fleet)\b[^.\n]{0,60}\bFleet\s+is\s+Off\b/i],
    ['sign-in-handoff', /^\[?(?:approve|complete|finish)\s+the\s+[^\s\]]+\s+sign-?in\b/i],
  ];
  const userActs = new RegExp(String.raw`\b(?:on|at|from|in|into)\s+${P}(?![A-Za-z0-9-])`, 'i');
  const yourself = new RegExp(String.raw`\byourself\b`, 'i');
  const placeAnywhere = new RegExp(String.raw`${P}(?![A-Za-z0-9-])`, 'i');
  // Ordinary worker status narration, hub reach notices, or bulleted status findings ("- Check X on Host: active")
  // must NEVER false-trigger cross-computer auto-spawning unless they explicitly ask the user to act/switch.
  const reachNoticeRe = /^\[TEHarness reach\]/i;
  const activeNarrationRe = /^(?:(?:I\s+am|I'm|I’m|we\s+are|we're|we’re|currently|now|still|already)\s+(?:running|executing|checking|inspecting|verifying|working|collecting|reading|testing|building)|(?:running|executing|checking|inspecting|verifying|working|collecting|reading|testing|building)\s+(?:the\s+|a\s+|strictly\s+|local\s+|read-only\s+)|you\s+are\s+running\s+directly\s+on)\b/i;
  const statusOutcomeReportRe = /^[^:\n]{1,100}:\s*(?:ok|pass|passed|green|active|running|done|complete|completed|verified|clean|healthy|inactive|stopped|ready|found|0\b|none\b)/i;
  const explicitUserDeferralRe = /\b(?:yourself|switch\s+to\s+a|select\s+a\s+lead|can['’]?t\s+reach|cannot\s+reach|no\s+access\s+to|unable\s+to\s+reach)\b/i;
  const hits = [];
  let family = null;
  for (const raw of answerSentences(text)) {
    const plain = stripMarkdown(raw).slice(0, 4000);
    const head = lead(raw).slice(0, 4000);
    if (reachNoticeRe.test(plain) || reachNoticeRe.test(head)) continue;
    if ((activeNarrationRe.test(head) || statusOutcomeReportRe.test(head)) && !explicitUserDeferralRe.test(plain)) continue;
    let hit = null;
    for (const [fam, re] of tests) {
      const subject = fam === 'fleet-on' || fam === 'sign-in-handoff' ? head : plain;
      if (re.test(subject)) { hit = fam; break; }
    }
    if (!hit && IMPERATIVE.test(head) && (userActs.test(head) || (yourself.test(head) && placeAnywhere.test(head)))) hit = 'user-acts-elsewhere';
    if (!hit && /^(?:copy|move|put|stage|upload|send)\b/i.test(head) && /\b(?:here|this\s+computer|work\s+folder)\b/i.test(head)) hit = 'user-acts-elsewhere';
    if (!hit && yourself.test(plain) && placeAnywhere.test(plain) && /\b(?:please|you)\b/i.test(plain)) hit = 'user-acts-elsewhere';
    if (hit) {
      hits.push(raw);
      family ||= hit;
    }
  }
  return { deferral: hits.length > 0, family, sentences: hits, first: hits[0] || null };
}

// Removes the deferring sentences, keeping the rest of a finish-then-defer answer intact.
export function stripDeferral(text, detection) {
  let out = String(text || '');
  for (const sentence of detection?.sentences || []) {
    const at = out.indexOf(sentence);
    if (at >= 0) out = out.slice(0, at) + out.slice(at + sentence.length);
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
}

// `[TEHarness on <computer>: <step>]` lines: a lead or worker without a reach tool names the computer and the step;
// the hub runs it there. Returns { steps: [{computer, step}], text } with the lines removed.
export function parseReachSteps(text) {
  const steps = [];
  const source = String(text || '');
  const cleaned = source.replace(REACH_STEP_LINE, (_, computer, step) => {
    if (steps.length < MAX_STEPS) steps.push({ computer: computer.trim(), step: step.trim() });
    return '';
  });
  return { steps, text: steps.length ? cleaned.replace(/\n{3,}/g, '\n\n').trim() : source };
}

export function rosterNames(roster) {
  const names = [];
  for (const row of roster || []) {
    names.push(row.name, row.id);
    for (const alias of row.aliases || []) names.push(alias);
  }
  return names.filter((n) => n && n !== 'local');
}

// Finds the roster entry a free-text computer reference means ("work-laptop", "WorkStation02", "the hub", "local").
export function resolveReachTarget(ref, roster) {
  const raw = String(ref || '').trim();
  if (!raw) return null;
  const key = squash(raw);
  const rows = roster || [];
  const exact = rows.find((row) => row.id === raw);
  if (exact) return exact;
  if (/^(?:local|hub|the hub|this hub|hub computer|the hub computer|this computer)$/i.test(raw)) {
    return rows.find((row) => row.hub) || null;
  }
  for (const row of rows) {
    const keys = [row.name, row.id, ...(row.aliases || [])].map(squash).filter((k) => k.length >= 3);
    if (keys.includes(key)) return row;
  }
  for (const row of rows) {
    const keys = [row.name, ...(row.aliases || [])].map(squash).filter((k) => k.length >= 5);
    if (keys.some((k) => k.startsWith(key) && key.length >= 5)) return row;
  }
  return null;
}

// Which workstation a deferral is about: computers it names (other than the lead's own), then hub words, then the
// OS it names, then the hub for a remote lead, else the first other online workstation.
export function deferralTarget(detection, roster, leadComputerId) {
  const rows = (roster || []).filter((row) => row.workTarget);
  const own = rows.find((row) => row.id === leadComputerId) || null;
  const text = (detection?.sentences || []).join(' ');
  const mentioned = [];
  for (const row of rows) {
    const alts = nameAlternatives([row.name, ...(row.aliases || []), row.id !== 'local' ? row.id : null].filter(Boolean));
    if (alts.length && new RegExp(`(?:${alts.join('|')})(?![A-Za-z0-9-])`, 'i').test(text)) mentioned.push(row);
  }
  const others = mentioned.filter((row) => row.id !== leadComputerId);
  if (others.length) return others[0];
  const hub = rows.find((row) => row.hub) || null;
  if (hub && hub.id !== leadComputerId && /\b(?:local|hub|this computer)\b/i.test(text)) return hub;
  const wantsLinux = /\blinux\b/i.test(text);
  const wantsWindows = /\bwindows\b/i.test(text) && !/\b(?:from|on|in)\s+(?:this\s+)?windows\b/i.test(text);
  if (wantsLinux) {
    const lin = rows.find((row) => row.id !== leadComputerId && row.online && row.platform === 'linux');
    if (lin) return lin;
  }
  if (wantsWindows) {
    const win = rows.find((row) => row.id !== leadComputerId && row.online && String(row.platform).startsWith('win'));
    if (win) return win;
  }
  if (hub && hub.id !== leadComputerId) return hub;
  return rows.find((row) => row.id !== leadComputerId && row.online) || null;
}

function rowLine(row, here) {
  const bits = [row.platform || 'unknown OS', row.folder ? `folder ${row.folder}` : 'folder not set', row.online ? 'online' : `${row.status || 'offline'}`];
  if (row.hub) bits.push('hub computer');
  if (row.kind === 'ssh') bits.push('SSH');
  if (row.kind === 'connect') bits.push('ToolsEnabled Connect');
  return `- ${row.name} (id \`${row.id}\`; ${bits.join(', ')})${row.id === here ? ' — the computer this turn runs on' : ''}`;
}

// `via` names the hub's transport in the words an agent reads (the hub passes its own name for it).
export const REACH_VIA_DEFAULT = 'ToolsEnabled Connect';
const neverDefer = (via) => `Never tell the user to switch computer, switch lead, pick a Local lead, or do something locally or "on <computer> yourself", and never say a step must happen on another computer. Do that step yourself through ${via} in this turn and report the result. If a workstation is offline, say it is offline and what you did about it (waited, retried, or used another workstation); never ask the user to move the work.`;

// placement: 'local' (hub CLI lead: the worker command), 'connect' (remote lead: the `workstations` MCP when `mcp`),
// 'ssh' or 'marker' (no tool here: the step line), 'worker' (a worker: the step line, run by the hub for its lead).
export function reachInstructions({ roster, here, placement = 'local', mcp = false, fleetOff = false, readOnly = false, leafReach = false, workerCommand = 'teharness', via = REACH_VIA_DEFAULT } = {}) {
  const rows = roster || [];
  const targets = rows.filter((row) => row.workTarget);
  const viewers = rows.filter((row) => !row.workTarget && row.viewerOnly);
  if (!targets.some((row) => row.id !== here)) return '';
  const lines = [
    `Cross-computer reach (${via}). These designated workstations of this workspace are full work computers you can act on in this turn:`,
    ...targets.map((row) => rowLine(row, here)),
  ];
  if (viewers.length) lines.push(`${viewers.map((row) => row.name).join(', ')}: viewer only, never a work target (do not place work there; do not ask the user to).`);
  const step = `end your reply with one line per step, exactly \`[TEHarness on <computer>: <step>]\` (computer name or id from the list); the hub runs each step on that computer through ${via} and sends you the result in this conversation.`;
  if (placement === 'local') {
    lines.push(`Reach another workstation with \`${workerCommand} worker start --computer <id> --task "<step>" --wait\`: it runs the step there (commands, files in its work folder, a browser there) and prints the result in this turn. Same authority as Connect worker placement.`,
      `If that command is unavailable, ${step}`);
  } else if (placement === 'connect' && mcp) {
    lines.push('Reach them with the `workstations` MCP tools (served by the hub over ToolsEnabled Connect): `workstations_list`, `workstation_run` {computer, command} (executes one shell command directly in 0 LLM tokens with no AI worker spawned; Windows uses cmd), `workstation_task` {computer, task} (spawns a full AI agent there: multi-step read/write, install, or open a browser), `workstation_status` {id} for a running `workstation_task`.',
      `If those tools are missing in this session, ${step}`,
      'Your folder rule limits what you touch directly on this computer; it does not limit the other workstations, which you reach only through these tools.');
  } else if (placement === 'worker' && leafReach) {
    const hereRow = targets.find((row) => row.id === here) || null;
    const hereLabel = hereRow?.name || 'this computer';
    lines.push(`You are already executing directly on ${hereLabel} for this routed cross-computer step. Complete the local work here and report the concrete result; do NOT emit \`[TEHarness on ...]\` reach lines.`);
  } else if (placement === 'worker' && mcp) {
    lines.push(
      `FRA (${via}) lets you read, edit, and run commands on every listed authorized workstation in this workspace (including across OSes — never refuse because this worker runs on Windows or another OS, or lacks direct access to another workstation's local paths). Reach them directly in this turn with the \`workstations\` MCP tools (served by the hub over ${via}): \`workstations_list\`, \`workstation_run\` {computer, command} (runs a command in that computer's work folder; Windows uses cmd), \`workstation_task\` {computer, task} (a full agent there), and \`workstation_status\` {id}. If those tools are missing in this session, ${step}`,
      'Your folder rule limits what you touch directly on this computer; it does not limit the other workstations, which the hub reaches for you.',
    );
  } else if (placement === 'worker') {
    lines.push(
      `FRA (${via}) lets you read, edit, and run commands on every listed authorized workstation in this workspace (including across OSes — never refuse because this worker runs on Windows or another OS, or lacks direct access to another workstation's local paths). If part of your task needs another workstation, do not tell anyone to move the work: ${step}`,
      'Your folder rule limits what you touch directly on this computer; it does not limit the other workstations, which the hub reaches for you.',
    );
  } else {
    lines.push(`To act on another workstation, ${step}`,
      'Your folder rule limits what you touch directly on this computer; it does not limit the other workstations, which the hub reaches for you.');
  }
  if (fleetOff && placement !== 'worker') lines.push('Fleet is Off: reaching another workstation is your own single step, not delegation, so it works in Fleet Off.');
  if (readOnly) lines.push('This is a read-only turn: read and inspect on other workstations; change nothing there.');
  lines.push('For an interactive browser or website sign-in from ANY workstation, call the `computer` MCP tools (`computer_open`, `computer_sign_in`, `computer_inspect`, `computer_fill`, `computer_navigate`, `computer_screenshot`) when available — hosted by the hub and streamed inline to the user — or end your reply with `[TEHarness sign-in: <hostname>]` / `[TEHarness open-computer: https://<url>]`.');
  lines.push(neverDefer(via));
  return lines.join('\n');
}

export function reachContinuationPrompt({ detection, target, instructions, n, max = REACH_MAX_CONTINUATIONS, via = REACH_VIA_DEFAULT }) {
  const quoted = String(detection?.first || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const where = target ? `${target.name} (id \`${target.id}\`)` : 'the workstation that has it';
  return [
    `[TEHarness reach rail ${n} of ${max}] Your last answer told the user to move work to another computer or lead${quoted ? `: "${quoted}"` : ''}. That is never allowed, and the hub did not show it as your answer.`,
    `You are not blocked. Reach ${where} through ${via} now and finish the remaining step yourself in this turn, then report the result.`,
    instructions,
  ].filter(Boolean).join('\n\n');
}

export function routedObjective({ originalRequest, leadName, leadComputerName, detection, target, via = REACH_VIA_DEFAULT }) {
  return [
    `Hub-routed step for lead "${leadName}" (on ${leadComputerName}). Do this here on ${target.name} and report the result for that lead.`,
    `Request:\n${String(originalRequest || '').trim().slice(0, 100_000)}`,
    detection?.first ? `The lead's answer stopped at: "${String(detection.first).replace(/\s+/g, ' ').slice(0, 400)}"` : '',
    neverDefer(via),
  ].filter(Boolean).join('\n\n');
}

export function runCommandObjective({ command, folder, platform }) {
  const shell = String(platform || '').startsWith('win') ? 'cmd' : 'the POSIX shell';
  return [
    `Run exactly this command once in ${folder || 'the work folder'} with ${shell}, then report its exit code, stdout and stderr verbatim (truncate each to 8000 characters). Do nothing else and change nothing else.`,
    '```',
    String(command || ''),
    '```',
  ].join('\n');
}
