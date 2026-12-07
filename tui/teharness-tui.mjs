#!/usr/bin/env node
/**
 * teharness-tui.mjs — Flagship TEHarness open multi-lead harness Terminal UI
 *
 * Evolved from TEHarness Terminal UI V4.2 (Deep Midnight Obsidian + Aurora TE
 * emblem + Bento glass + 2-axis Effort × Speed dock + SGR mouse + floating modals) into
 * full TEHarness:
 *   - Direct user-spawned Individual Leads (Antigravity agy-acp, Codex, Grok, Claude, TECI)
 *   - Individual Leads Chat Windows on the Side (stacked live side panes, clickable focus & swap)
 *   - Direct user-spawned leads & Fleet V6 multi-worker coordination
 *   - Live Fleet V6 Worker DAG, Worktree Diffs & PR, and TECI Cost-Offload Console
 *   - Real-time SSE sync with the TEHarness GUI over teharness-server.mjs
 *
 * Zero external dependencies. Zero personal data.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { readTerminalTesiCatalog } from '../server/lib/tesi-workspace-catalog.mjs';
import {terminalWorkspaces} from './workspace-picker.mjs';
import {workspaceFetch} from '../bin/workspace-session.mjs';
import { spawnAccountChoices, workspaceSwitchComputer, workspaceConnectorScopesLocked, tesiWorkspaceUrl, computerInventory, allConnectedComputers, formatComputerResourcesSummary, workspaceForLead, workspaceGroups, workspaceFolders, workspacePeople, workspaceMembers, workerComputers, workerDispatchComputers, workspaceFolderForComputer, workspaceOtherComputers } from '../web/workspaces.js';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { createTerminalInput } from './lib/terminal-input.mjs';
import { createAwayView } from './away-view.mjs';
import { createNeedsTerminal, readNeedsBell, saveNeedsBell } from './lib/needs-terminal.mjs';
import { needsAttention, needsDetails, needsLabel, needsApprovalEndpoint } from '../web/needs.js';
import { messageSubscriptionWait, subscriptionWake, workerSubscriptionWait } from '../web/subscription-wait.js';
import { createSnapshotOrder, createStateStreamReader } from '../web/state-stream.js';
import { requestChangeConfirmation } from '../web/change-confirmation.js';
import { parseTurnTimeoutSec, parseMaxContinuations, formatDurationSec } from '../server/lib/turn-defaults.mjs';
import { parseFleetLimitValue, parseFleetSelection, parseTeciNodesSelection, resolveParallelismAlias, stepTeciNodesValue } from '../server/lib/parallelism.mjs';
import { emptyReplyNote, isDoneNote } from '../web/turn-note.js';
import { launchCapacity, formatLaunchCpuLimit, formatLaunchLoad, formatLaunchPercent, launchLimitEffect, launchClisEffect, launchFallbackEffect, defaultLeadComputerId, managedComputerChoices } from '../web/launch-capacity.js';
import { completionTimestamp, fmtDuration, shortToolName, toolNamesLine, toolSummary, turnFooterParts, turnTimeline } from '../web/turn-timeline.js';
import { createViewPasskeyClientBridge, readViewPasskeyConfig, writeViewPasskeyConfig } from '../server/lib/passkey-sharing.mjs';
import { connectStateDir, readGrant } from '../server/lib/connect-pairing.mjs';
import { resolveWorkspaceIsolation, parseIsolationCommandArgs, formatWorkspaceIsolationSummary } from '../server/lib/workspace-isolation.mjs';
import { resolveHarnessStateDir } from '../server/teharness-server.mjs';
import { candidateOperatorTokens, chooseOperatorToken, OPERATOR_TOKEN_ENV, saveHubCredential, tokenFingerprint, verifyHubHoldsToken } from '../server/lib/operator-auth.mjs';
import { fetchRemoteOperatorToken } from '../server/lib/remote-tui.mjs';

// Settings modal rows: Exec Mode, ACT Perm, Time Limit, Continue, Theme, MicroVM, Computers, Passkey, Fleet Std/Fast/Ship, Auto Compute.
const SETTINGS_ROWS = 12;
const TIMEOUT_CHOICES = [300, 900, 1800, 3600, 7200, 21600, 43200, 86400, 0];
const CONTINUATION_CHOICES = [0, 1, 2, 3, 5, 10, 'unlimited'];
const FLEET_SETTING_ROWS = [
  { key: 'normal', lbl: 'Fleet Std',  choices: ['f(x)', 2, 4, 6, 8, 12],      fallback: 'f(x)' },
  { key: 'extra',  lbl: 'Fleet Fast', choices: ['f(x)', 6, 8, 10, 16, 24],    fallback: 'f(x)' },
  { key: 'max',    lbl: 'Fleet Ship', choices: ['f(x)', 16, 22, 32, 64, 128], fallback: 'f(x)' },
];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SELF_MTIME_MS = (() => { try { return fs.statSync(__filename).mtimeMs; } catch { return 0; } })();
delete process.env.FORCE_COLOR;
delete process.env.NO_COLOR;

const argv = process.argv.slice(2);
const argVal = (flag, fallback = null) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const hasFlag = (flag) => argv.includes(flag);

const BASE_URL = (argVal('--url', process.env.TEHARNESS_URL || 'http://127.0.0.1:45280')).replace(/\/+$/, '');
// Operator sign-in (server/lib/operator-auth.mjs). The launcher hands this terminal the hub's token in the
// environment; it is read once and removed so programs started from here do not inherit it. Started on
// its own, the terminal looks for a token that matches the fingerprint the hub publishes in /health.
// A token is sent only after the hub has proved it holds it (fresh challenge, HMAC answer), and proved again
// after every lost connection, because whatever answers on the port after a restart may not be the hub.
// A refused token (401) is dropped and looked up again; for a hub reached through an SSH tunnel the launcher
// names the saved credential (TEHARNESS_HUB_CREDENTIAL_KEY, "ssh:<host>:<port>"), and the terminal can ask
// the remote computer for the current token over the same verified SSH route.
const HUB_CREDENTIAL_KEY_ENV = 'TEHARNESS_HUB_CREDENTIAL_KEY';
const hubAuth = {
  envToken: String(process.env[OPERATOR_TOKEN_ENV] || '').trim() || null,
  token: null, verified: false, rejected: false, pending: null, missUntil: 0, sshRetryAt: 0,
  credentialKey: /^ssh:.+:\d{1,5}$/.test(String(process.env[HUB_CREDENTIAL_KEY_ENV] || '')) ? String(process.env[HUB_CREDENTIAL_KEY_ENV]) : null,
};
hubAuth.token = hubAuth.envToken;
delete process.env[OPERATOR_TOKEN_ENV];
delete process.env[HUB_CREDENTIAL_KEY_ENV];
function hubAuthHeaders(extra = {}) {
  return hubAuth.token && hubAuth.verified ? { ...extra, authorization: `Bearer ${hubAuth.token}` } : extra;
}
// Called with every hub answer: a 401 means the token is not (or no longer) this hub's.
function noteHubStatus(status) {
  if (status !== 401 || !hubAuth.token) return;
  hubAuth.verified = false;
  hubAuth.rejected = true;
  hubAuth.missUntil = Math.max(hubAuth.missUntil, Date.now() + 5000);
}
// Called when the connection to the hub was lost: prove the hub again before the next request carries the token.
function noteHubDisconnected() {
  hubAuth.verified = false;
}
async function findHubToken() {
  const res = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(3000) });
  const health = res.ok ? await res.json().catch(() => null) : null;
  const stateDir = resolveHarnessStateDir();
  const credentialKeys = hubAuth.credentialKey ? [hubAuth.credentialKey] : [];
  const chosen = chooseOperatorToken(candidateOperatorTokens(BASE_URL, { stateDir, credentialKeys }), health);
  if (chosen) return chosen.token;
  const fingerprint = health?.operatorAuth?.fingerprint;
  if (hubAuth.credentialKey && fingerprint && Date.now() >= hubAuth.sshRetryAt) {
    hubAuth.sshRetryAt = Date.now() + 60_000;
    const [, sshHost, remotePort] = /^ssh:(.+):(\d{1,5})$/.exec(hubAuth.credentialKey);
    try {
      const token = await fetchRemoteOperatorToken({ sshHost, remotePort: Number(remotePort) });
      if (tokenFingerprint(token) === fingerprint) {
        try { saveHubCredential(stateDir, hubAuth.credentialKey, token); } catch { /* still usable for this session */ }
        return token;
      }
    } catch { /* the connection status shows the refusal */ }
  }
  return hubAuth.envToken;
}
async function ensureHubAuth() {
  if ((hubAuth.token && hubAuth.verified) || Date.now() < hubAuth.missUntil) return;
  hubAuth.pending ??= (async () => {
    try {
      if (hubAuth.rejected || !hubAuth.token) {
        // A refused token fails the proof below (the hub does not hold it), so it is never sent again.
        const found = await findHubToken();
        hubAuth.rejected = false;
        hubAuth.token = found || null;
      }
      hubAuth.verified = Boolean(hubAuth.token) && await verifyHubHoldsToken(BASE_URL, hubAuth.token);
    } catch {
      hubAuth.verified = false;
    }
    if (!hubAuth.verified) {
      // Not proved: the hub may be down, or it restarted with a new token. Look the token up again next time.
      hubAuth.rejected = true;
      hubAuth.missUntil = Date.now() + (hubAuth.token ? 3000 : 30_000);
    }
    hubAuth.pending = null;
  })();
  await hubAuth.pending;
}
const SNAPSHOT_SIZE = argVal('--snapshot-ansi', null); // e.g. "168x46"
const SNAPSHOT_VIEW = argVal('--view', 'leads');
const SNAPSHOT_MODAL = argVal('--modal', null);
const SNAPSHOT_AUTO = hasFlag('--auto-manage');
const SNAPSHOT_DRAFT = argVal('--draft', '');
const SNAPSHOT_EDIT_KEY = hasFlag('--edit-key');
const SNAPSHOT_WORKSPACE = argVal('--workspace', null);
const SNAPSHOT_THEME = argVal('--theme', null); // optional 'dark' | 'light'
const SNAPSHOT_EXPAND_TRACE = hasFlag('--expand-trace');
const SNAPSHOT_FILTER = argVal('--filter', '');
const SNAPSHOT_MODAL_INDEX = Math.max(0, Number.parseInt(argVal('--modal-index', '0'), 10) || 0);
const FLAG_SHARE_PASSKEY = hasFlag('--share-passkey');
const FLAG_NO_SHARE_PASSKEY = hasFlag('--no-share-passkey');

// ---------------------------------------------------------------------------
// Palette — Collective Obsidian + Exact 24-Bit Mind Hues + White Collective Light
// Rule (COLLECTIVE-THEME.md): One hue = one mind; white = collective; amber = needs you; rose = failed.
// ---------------------------------------------------------------------------
const fg = (r, g, b) => `\x1b[38;2;${r};${g};${b}m`;
const bg = (r, g, b) => `\x1b[48;2;${r};${g};${b}m`;
const RST = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const ITAL = '\x1b[3m';

const MIND_HUES = {
  claude:      [255, 146, 84],  // #ff9254 ember
  codex:       [72, 224, 158],  // #48e09e mint
  antigravity: [86, 156, 255],  // #569cff azure
  grok:        [182, 124, 255], // #b67cff violet
  local:       [255, 110, 170], // #ff6eaa local GPU
  teci:        [255, 255, 255], // #ffffff collective white light (the sum of minds)
};

const C = {
  bgMain:    bg(7, 7, 9),        // #070709 deep collective obsidian
  bgRail:    bg(10, 10, 13),     // #0A0A0D calm sidebar rail
  bgSide:    bg(9, 9, 12),       // #09090C side leads dock
  bgBar:     bg(12, 12, 16),     // #0C0C10 serene top bar
  bgDock:    bg(12, 12, 16),     // #0C0C10 bottom control dock
  bgCard:    bg(15, 15, 20),     // #0F0F14 raised glass card
  bgCardTop: bg(20, 20, 26),     // #14141A lit card header
  bgCardHi:  bg(27, 27, 35),     // #1B1B23 active row highlight
  bgModal:   bg(16, 16, 22),     // #101016 modal surface
  bgModalHi: bg(32, 32, 42),     // #20202A active modal option
  bgShadow:  bg(4, 4, 6),        // #040406 drop shadow
  bgPill:    bg(24, 24, 31),     // #18181F quiet glass pill
  bgPillLo:  bg(16, 16, 21),     // #101015 quiet pill track
  bgLit:     bg(36, 36, 44),     // #24242C lit white collective badge
  bgPrimary: bg(244, 244, 248),  // #F4F4F8 primary white collective CTA
  bgMint:    bg(16, 40, 31),     // #10281F codex tint (selectors only)
  bgTeal:    bg(28, 28, 35),     // #1C1C23 neutral collective surface
  bgAmber:   bg(56, 36, 10),     // #38240A amber needs-you / fail-closed
  bgCyan:    bg(16, 29, 50),     // #101D32 antigravity azure tint (selectors only)
  bgViolet:  bg(35, 22, 54),     // #231636 grok violet tint (selectors only)
  bgEmber:   bg(52, 28, 14),     // #341C0E claude ember tint (selectors only)
  bgLocal:   bg(50, 18, 34),     // #321222 local GPU tint
  bgRose:    bg(56, 18, 28),     // #38121C rose failed / stop
  bgInput:   bg(11, 11, 15),     // #0B0B0F composer interior
  bgReply:   bg(12, 12, 16),     // #0C0C10 calm editorial reply surface
  bgUser:    bg(26, 26, 34),     // #1A1A22 user glass bubble badge
  bgDiffAdd: bg(14, 36, 26),     // #0E241A diff +
  bgDiffDel: bg(50, 18, 24),     // #321218 diff -

  text:      fg(244, 244, 247),  // #F4F4F7 primary ink
  sub:       fg(176, 178, 188),  // #B0B2BC secondary ink
  muted:     fg(122, 124, 136),  // #7A7C88 calm metadata
  dim:       fg(82, 84, 96),     // #525460 quiet hint
  border:    fg(46, 46, 56),     // #2E2E38 neutral glass hairline
  borderHi:  fg(108, 110, 124),  // #6C6E7C lit emphasis hairline
  borderLo:  fg(30, 30, 38),     // #1E1E26 subtle divider
  // Exact 24-bit Mind Hues
  claude:    fg(255, 146, 84),   // #FF9254 Claude
  codex:     fg(72, 224, 158),   // #48E09E Codex
  agy:       fg(86, 156, 255),   // #569CFF Antigravity
  grok:      fg(182, 124, 255),  // #B67CFF Grok
  local:     fg(255, 110, 170),  // #FF6EAA Local GPU
  // Collective & Status
  white:     fg(255, 255, 255),  // #FFFFFF pure collective white light
  lit:       fg(248, 248, 252),  // #F8F8FC lit passed check ink
  inkDark:   fg(12, 12, 14),     // #0C0C0E ink on white primary CTA
  mint:      fg(72, 224, 158),   // #48E09E Codex hue & diff+ ONLY
  mintBr:    fg(255, 255, 255),  // Collective white light
  teal:      fg(230, 232, 238),  // Collective silver-white
  cyan:      fg(86, 156, 255),   // #569CFF Antigravity azure
  blue:      fg(86, 156, 255),   // #569CFF Antigravity azure
  violet:    fg(182, 124, 255),  // #B67CFF Grok violet
  amber:     fg(245, 158, 11),   // #F59E0B Amber — needs you / paused / fail-closed
  rose:      fg(244, 63, 94),    // #F43F5E Rose — failed / stop / error
};

// Dedicated High-Readability Palette for ALL working views (Leads, Side Chats,
// Workers, Diffs, Offload, System, Modals). Leaves `C.*` untouched so the
// owner-approved Hero (`scripts/hero-lock.mjs`) remains 100% bit-identical.
const RD = {
  text:       fg(245, 246, 250),  // #F5F6FA crisp primary prose & headings
  sub:        fg(196, 200, 212),  // #C4C8D4 effortless branches, paths, step traces, bullets
  muted:      fg(156, 163, 178),  // #9CA3B2 readable timestamps, code comments, quiet hints, line #s
  dim:        fg(134, 140, 156),  // #868C9C subtle dividers/bullets (still effortlessly legible)
  code:       fg(236, 242, 255),  // #ECF2FF crisp inline code accent (no jarring mid-line pill box)
  codeBg:     bg(16, 17, 23),     // #101117 calm code block interior
  codeBorder: fg(64, 68, 84),     // #404454 calm code frame hairline
  border:     fg(62, 65, 80),     // #3E4150 clean card & pane hairlines
  borderLo:   fg(44, 46, 58),     // #2C2E3A quiet horizontal rule
};

const PROV_COLOR = {
  claude:      C.claude,
  codex:       C.codex,
  antigravity: C.agy,
  grok:        C.grok,
  local:       C.local,
  teci:        C.white,
  custom:      C.white,
};
const PROV_BG = {
  claude:      C.bgEmber,
  codex:       C.bgMint,
  antigravity: C.bgCyan,
  grok:        C.bgViolet,
  local:       C.bgLocal,
  teci:        C.bgLit,
  custom:      C.bgLit,
};

// Theme Switcher Palettes (dark = exact frozen Collective Obsidian; light = Collective Porcelain Ink)
// Default is 'dark', preserving 100% bit-identical scripts/hero-lock.mjs frames.
const PALETTE_DARK = { ...C };
const RD_DARK = { ...RD };
const PALETTE_LIGHT = {
  bgMain:    bg(248, 249, 251),  // #F8F9FB crisp porcelain canvas
  bgRail:    bg(241, 243, 247),  // #F1F3F7 calm sidebar rail
  bgSide:    bg(244, 246, 250),  // #F4F6FA spacious side chat dock
  bgBar:     bg(255, 255, 255),  // #FFFFFF serene top bar
  bgDock:    bg(243, 245, 249),  // #F3F5F9 bottom control dock
  bgCard:    bg(255, 255, 255),  // #FFFFFF clean white raised card
  bgCardTop: bg(246, 247, 251),  // #F6F7FB crisp card header
  bgCardHi:  bg(232, 236, 244),  // #E8ECF4 active row highlight
  bgModal:   bg(255, 255, 255),  // #FFFFFF elevated modal surface
  bgModalHi: bg(234, 238, 246),  // #EAEEF6 active modal option
  bgShadow:  bg(226, 230, 238),  // #E2E6EE dimmed backdrop under modal
  bgPill:    bg(236, 239, 245),  // #ECEFF5 crisp glass pill
  bgPillLo:  bg(244, 246, 250),  // #F4F6FA quiet pill track
  bgLit:     bg(226, 231, 240),  // #E2E7F0 lit collective badge (ink text)
  bgPrimary: bg(17, 19, 24),     // #111318 primary ink CTA (+ New, ✦Work)
  bgMint:    bg(224, 247, 237),  // #E0F7ED codex tint (selectors)
  bgTeal:    bg(235, 238, 244),  // #EBEEF4 neutral collective surface
  bgAmber:   bg(254, 243, 199),  // #FEF3C7 amber needs-you / limited
  bgCyan:    bg(226, 238, 255),  // #E2EEFF antigravity azure tint (selectors)
  bgViolet:  bg(240, 232, 255),  // #F0E8FF grok violet tint (selectors)
  bgEmber:   bg(255, 237, 224),  // #FFEDE0 claude ember tint (selectors)
  bgLocal:   bg(253, 232, 243),  // #FDE8F3 local GPU tint
  bgRose:    bg(254, 226, 232),  // #FEE2E8 rose failed / stop
  bgInput:   bg(255, 255, 255),  // #FFFFFF crisp composer interior
  bgReply:   bg(255, 255, 255),  // #FFFFFF editorial reply surface
  bgUser:    bg(234, 238, 246),  // #EAEEF6 user glass badge
  bgDiffAdd: bg(226, 247, 236),  // #E2F7EC diff +
  bgDiffDel: bg(254, 228, 232),  // #FEE4E8 diff -

  text:      fg(12, 12, 14),     // #0C0C0E crisp primary ink
  sub:       fg(75, 82, 98),     // #4B5262 secondary metadata
  muted:     fg(107, 114, 128),  // #6B7280 calm timestamps & hints
  dim:       fg(134, 142, 156),  // #868E9C subtle hints
  border:    fg(203, 209, 221),  // #CBD1DD clean card & pane hairline
  borderHi:  fg(120, 128, 144),  // #788090 lit emphasis hairline
  borderLo:  fg(224, 228, 236),  // #E0E4EC quiet divider

  claude:    fg(217, 98, 43),    // #D9622B Claude
  codex:     fg(15, 157, 107),   // #0F9D6B Codex
  agy:       fg(43, 111, 224),   // #2B6FE0 Antigravity
  grok:      fg(124, 58, 237),   // #7C3AED Grok
  local:     fg(214, 54, 127),   // #D6367F Local GPU

  white:     fg(12, 12, 14),     // #0C0C0E collective ink inversion
  lit:       fg(18, 20, 26),     // #12141A lit passed check ink
  inkDark:   fg(255, 255, 255),  // #FFFFFF pure white ink on black CTA
  mint:      fg(15, 157, 107),   // #0F9D6B Codex hue & diff+
  mintBr:    fg(12, 12, 14),     // #0C0C0E collective wordmark ink
  teal:      fg(36, 40, 50),     // #242832 collective slate ink
  cyan:      fg(43, 111, 224),   // #2B6FE0 Antigravity azure
  blue:      fg(43, 111, 224),   // #2B6FE0 Antigravity azure
  violet:    fg(124, 58, 237),   // #7C3AED Grok violet
  amber:     fg(180, 83, 9),     // #B45309 Amber
  rose:      fg(190, 18, 60),    // #BE123C Rose
};
const RD_LIGHT = {
  text:       fg(12, 12, 14),     // #0C0C0E crisp primary prose & headings
  sub:        fg(75, 82, 98),     // #4B5262 branches, paths, step traces, bullets
  muted:      fg(107, 114, 128),  // #6B7280 timestamps, code comments, hints
  dim:        fg(138, 146, 160),  // #8A92A0 subtle dividers/bullets
  code:       fg(28, 52, 116),    // #1C3474 crisp ink-navy code accent
  codeBg:     bg(242, 245, 250),  // #F2F5FA porcelain code block interior
  codeBorder: fg(202, 209, 222),  // #CAD1DE calm code frame hairline
  border:     fg(203, 209, 221),  // #CBD1DD clean card & pane hairlines
  borderLo:   fg(224, 228, 236),  // #E0E4EC quiet horizontal rule
};

let activePaletteMode = 'dark';
function syncActivePalette(mode) {
  const next = mode === 'light' ? 'light' : 'dark';
  if (activePaletteMode === next) return;
  activePaletteMode = next;
  Object.assign(C, next === 'light' ? PALETTE_LIGHT : PALETTE_DARK);
  Object.assign(RD, next === 'light' ? RD_LIGHT : RD_DARK);
  PROV_COLOR.claude = C.claude;
  PROV_COLOR.codex = C.codex;
  PROV_COLOR.antigravity = C.agy;
  PROV_COLOR.grok = C.grok;
  PROV_COLOR.local = C.local;
  PROV_COLOR.teci = C.white;
  PROV_COLOR.custom = C.white;
  PROV_BG.claude = C.bgEmber;
  PROV_BG.codex = C.bgMint;
  PROV_BG.antigravity = C.bgCyan;
  PROV_BG.grok = C.bgViolet;
  PROV_BG.local = C.bgLocal;
  PROV_BG.teci = C.bgLit;
  PROV_BG.custom = C.bgLit;
}

const VIEWS = [
  { id: 'leads',   label: 'Leads',   key: '1' },
  { id: 'workers', label: 'Workers', key: '2' },
  { id: 'diffs',   label: 'Diffs',   key: '3' },
  { id: 'offload', label: 'Offload', key: '4' },
  { id: 'system',  label: 'System',  key: '5' },
  { id: 'hero',    label: 'Hero',    key: '6' },
];
const TX_PRESETS = [
  { id: 'saver',    label: 'Quota Saver' },
  { id: 'auto',     label: 'Auto t(x)' },
  { id: 'frontier', label: 'Max Frontier' },
];

const EFFORT_BASES = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unlimited'];
const EFFORT_LABELS = { auto: 'Auto', minimal: 'Min', low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra', unlimited: '∞Unlim' };
const SPEED_MODES = ['normal', 'fast', 'ultrafast'];
const SPEED_LABELS = { normal: 'Normal', fast: 'Fast', ultrafast: 'Ultrafast' };
// Fleet modes (all Fleet modes tune f(x)): Off, Native, Standard (auto), Efficient-Fast (fast), Max-Ship (ultrafast),
// Twin (Standard sizing plus a hidden twin lead that works alongside each lead and checks its answers).
const PARALLEL_LEVELS = ['off', 'native', 'normal', 'extra', 'max', 'twin'];
const PARALLEL_LABELS = { off: 'Off', native: 'Native', normal: 'Standard', extra: 'Efficient-Fast', max: 'Max-Ship', twin: 'Twin' };
const PARALLEL_COMPACT_LABELS = { off: 'Off', native: 'Native', normal: 'Standard', extra: 'Eff-Fast', max: 'Max-Ship', twin: 'Twin' };
const DEFAULT_PARALLEL_CAPS = { off: 0, native: 1, normal: null, extra: null, max: null, twin: null };
const SPEED_TIER_LABELS = { standard: 'Std', fast: 'Fast', ultrafast: 'Ultra' };
const PROVIDER_ORDER = ['antigravity', 'codex', 'grok', 'claude', 'teci'];
const FALLBACK_PROVIDER_MODELS = {
  antigravity: [
    { id: 'gemini-4-neon',    label: 'Gemini 4 Neon',    short: 'Gem 4 Neon',    efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'gemini-4-carbon',  label: 'Gemini 4 Carbon',  short: 'Gem 4 Carbon',  efforts: ['low', 'medium', 'high'], defaultEffort: 'high', speeds: [] },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', short: 'Gem 4 Hydro', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'gemini-pro-orchestrator-neon', label: 'Gemini Orchestrator Neon', short: 'Gem Orch Neon', efforts: [], defaultEffort: null, speeds: [] },
    { id: 'gemini-pro-orchestrator', label: 'Gemini Orchestrator Carbon', short: 'Gem Orch Carbon', efforts: [], defaultEffort: null, speeds: [] },
    { id: 'gemini-pro-orchestrator-argon', label: 'Gemini Orchestrator Argon', short: 'Gem Orch Argon', efforts: [], defaultEffort: null, speeds: [] },
  ],
  codex: [
    { id: 'gpt-6.2-sol',   label: 'GPT-6.2 Sol',   short: 'GPT-6.2 Sol',   efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', short: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast'] },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', short: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast'] },
    { id: 'gpt-6.1-sol',   label: 'GPT-6.1 Sol',   short: 'GPT-6.1 Sol',   efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high', speeds: ['fast'] },
  ],
  grok: [
    { id: 'grok-4.7',            label: 'Grok 4.7',      short: 'Grok 4.7',  efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast', short: 'Grok Fast', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
    { id: 'grok-4.6',            label: 'Grok 4.6',      short: 'Grok 4.6',  efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', speeds: [] },
  ],
  claude: [
    { id: 'claude-opus-5-5',   label: 'Claude Opus 5.5',   short: 'Opus 5.5',   efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: ['fast'] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', short: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: [] },
    { id: 'claude-haiku-5-5',  label: 'Claude Haiku 5.5',  short: 'Haiku 5.5',  efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', speeds: [] },
    { id: 'claude-fable-5-2',  label: 'Claude Fable 5.2',  short: 'Fable 5.2',  efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: ['fast'] },
  ],
  ollama: [
    { id: 'llama3.2',      label: 'Ollama / OpenAI-Compatible (BYO)', short: 'BYO Local',   efforts: [], defaultEffort: null, speeds: [] },
    { id: 'qwen2.5-coder', label: 'Qwen 2.5 Coder (BYO)',             short: 'Qwen Coder',  efforts: [], defaultEffort: null, speeds: [] },
    { id: 'deepseek-r1',   label: 'DeepSeek R1 (BYO)',                short: 'DeepSeek R1', efforts: [], defaultEffort: null, speeds: [] },
  ],
  teci: [
    { id: 'teci-preview', label: 'TECI 1', short: 'TECI 1', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', speeds: [] },
  ],
};
// TECI is hosted and free. There are no local engine options.
const OFFLOAD_MODES = [
  { id: 'on',  label: 'TECI API ON',  desc: 'Free TECI takes checkable tasks; t(x) picks which' },
  { id: 'off', label: 'TECI API OFF', desc: 'Every worker runs on your CLI subscriptions' },
];
const SPINNER = ['◇', '◈', '◆', '◈'];
const METER_SUB = [' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'];
const SLASH_COMMANDS = [
  { cmd: '/spawn',     args: '[name]',   desc: 'Spawn a new direct lead (Alt+N)' },
  { cmd: '/resume',    args: '[query]',  desc: 'Resume an old chat (title · model · workspace/computer)' },
  { cmd: '/fork',      args: '[--side]', desc: 'Fork conversation into new branch (Alt+F)' },
  { cmd: '/rename',    args: '<name>',   desc: 'Rename the current lead' },
  { cmd: '/model',     args: '[p:m]',    desc: 'Switch agent/model mid-chat (Alt+M)' },
  { cmd: '/use',       args: '<agent>',  desc: 'Switch vendor mid-chat with handoff' },
  { cmd: '/offload',   args: '[on|off]', desc: 'Quota Saver, Fleet cap (f) & TECI API settings (Alt+O)' },
  { cmd: '/teci',      args: '[1n..256n|on|off]', desc: 'Set TECI scheduler concurrency cap (n; 0n when off) — TECI effort uses Low/Med/High' },
  { cmd: '/add-api',   args: '<l> <u>',  desc: 'Add any OpenAI/Anthropic API key' },
  { cmd: '/add-cli',   args: '[all|codex|claude|gemini|grok]', desc: 'Search & add installed vendor CLIs (or custom CLI)' },
  { cmd: '/stop',      args: '',         desc: 'Interrupt running turn on target lead' },
  { cmd: '/sign-in',   args: '[site]', desc: 'Opens a TEVault or Computer card · a request may follow' },
  { cmd: '/form-completion', args: '[prompt]', desc: 'Prepare form with auto login in a Computer card for review/submit' },
  { cmd: '/reset-password', args: '[recovery URL] [as <account>]', desc: 'Start standalone password recovery' },
  { cmd: '/goal',      args: '[#t] <obj>', desc: 'Autonomous goal (provider style or standard; status|pause|resume|clear)' },
  { cmd: '/loop',      args: '[#m] [#t] <p>', desc: 'Recurring cron loop (m & t optional; status|pause|resume|stop)' },
  { cmd: '/scheduler', args: '[#m] [#t] <obj>', desc: 'Demand-scheduled continuation (m=max time, t=max turns, both optional; status|pause|resume|wake|stop)' },
  { cmd: '/queue',     args: '',         desc: 'List queued messages for the composer lead (↑ edits)' },
  { cmd: '/queue edit', args: '<n> <t>', desc: 'Edit queued message at position n (or press ↑)' },
  { cmd: '/queue remove', args: '<n>',   desc: 'Remove the queued message at position n' },
  { cmd: '/queue clear',  args: '',      desc: 'Clear the composer lead’s message queue' },
  { cmd: '/close',     args: '',         desc: 'Close / remove active lead (Alt+X)' },
  { cmd: '/accounts',  args: '',         desc: 'Local TELogins, custom APIs & CLIs' },
  { cmd: '/logins',    args: '[probe|enroll]', desc: 'Probe or enroll isolated TELogins profiles' },
  { cmd: '/vault',     args: '[add|replace|request|details|search|cards|tokens|policy]', desc: 'Open encrypted TEVault' },
  { cmd: '/settings',  args: '[k] [v]',  desc: 'Exec mode, ACT perm, time limit, continue, fleet caps (fleet standard|fast|max-ship <f(x)|1..512>)' },
  { cmd: '/theme',     args: '[dark|light]', desc: 'Switch Dark ⇄ Light color theme' },
  { cmd: '/effort',    args: '[level]',  desc: 'Set vendor effort level for active model' },
  { cmd: '/fleet',     args: '[off|native|standard|fast|max-ship|twin|12f|default <m>|sync]', desc: "Open Computers & Fleet modal, set this lead's Fleet mode, cap (#f), default, or sync FRA" },
  { cmd: '/size',      args: '[off|native|standard|fast|max-ship|twin|12f]', desc: 'Alias for /fleet' },
  { cmd: '/parallel',  args: '[off|native|standard|fast|max-ship|twin|12f]', desc: 'Alias for /fleet' },
  { cmd: '/fast',      args: '[on|off]', desc: 'Toggle Fast on supported models' },
  { cmd: '/ultrafast', args: '[on|off]', desc: 'Toggle Ultrafast on supported Codex models' },
  { cmd: '/sidebar',   args: '',         desc: 'Pull left sidebar in/out (Ctrl+B · Alt+L)' },
  { cmd: '/worker',    args: '[computer] [--provider vendor] <task>', desc: 'Dispatch worker on target computer' },
  { cmd: '/files', args: '', desc: 'Browse signed-in TECI workspace folders' },
  { cmd: '/workspace', args: '[add ...]', desc: 'List or add unified workspaces' },
  { cmd: '/isolation', args: '[status | knowledge=... tevault=... telogins=... encryption=...]', desc: 'Configure workspace Knowledge, TEVault, TELogins & local encryption' },
  { cmd: '/computer', args: '', desc: 'Open the latest Firefox card in this chat' },
  { cmd: '/computers', args: '[name] [work|viewer]', desc: 'Manage computers & toggle Work ⇄ Viewer only' },
  { cmd: '/passkey',   args: '[on|off|mode|workspace|target|source|share]', desc: 'Share hardware passkey per computer or workspace (on/off)' },
  { cmd: '/feedback',  args: '<msg>',    desc: 'Save anonymous feedback locally' },
  { cmd: '/connect',   args: '[status]', desc: 'Connect this computer: show a short code to approve' },
  { cmd: '/pin',       args: '[lead|off]', desc: 'Pin lead to Side Chat (Alt+P)' },
  { cmd: '/unpin',     args: '',         desc: 'Unpin current Side Chat lead' },
  { cmd: '/copy',      args: '[code|all]', desc: 'Copy last reply, code block, or chat (Alt+C)' },
  { cmd: '/messages',  args: '',         desc: 'Select and copy a chat message' },
  { cmd: '/select',    args: '',         desc: 'Toggle mouse drag-to-select mode (F2)' },
  { cmd: '/trace',     args: '',         desc: 'Expand/collapse tool calls & thinking (Ctrl+O)' },
  { cmd: '/board',     args: '[msg]',    desc: 'Open Shared Board or post a cross-lead note' },
  { cmd: '/away',      args: '[since]',  desc: 'Review activity while you were away' },
  { cmd: '/needs',     args: '[number | bell on/off]', desc: 'Open work that needs you or set its bell' },
  { cmd: '/tx',        args: '',         desc: 'Cycle t(x) activation preset' },
  { cmd: '/mode',      args: '',         desc: 'Toggle Preview ⇄ Live CLI exec mode' },
  { cmd: '/side',      args: '',         desc: 'Toggle Side Chat pane (Alt+V)' },
  { cmd: '/pr',        args: '',         desc: 'Stage & prepare PR for active lead' },
  { cmd: '/hero',      args: '',         desc: 'Toggle Collective Field Hero overview' },
  { cmd: '/doctor',    args: '[wake]',   desc: 'Inspect or wake Autonomous System Doctor' },
  { cmd: '/native',    args: '<cmd>',    desc: 'Pass any /command verbatim to active provider CLI' },
  { cmd: '/help',      args: '',         desc: 'Open Keyboard Shortcuts overlay' },
  { cmd: '/quit',      args: '',         desc: 'Exit TEHarness cleanly (also Ctrl+Esc where supported)' },
];
const NATIVE_CLI_PROVIDER_TAGS = { antigravity: 'AGY', claude: 'CLD', codex: 'CDX', grok: 'GRK' };
const NATIVE_CLI_PROVIDER_NAMES = { antigravity: 'Antigravity', claude: 'Claude Code', codex: 'Codex', grok: 'Grok' };

// ---------------------------------------------------------------------------
// Text, ANSI & Layout Utilities (Strict VTE/glibc wcwidth-Safe — Zero Overflow)
// ---------------------------------------------------------------------------
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function previousCharacter(text, cursor) {
  const pos = Math.min(text.length, Math.max(0, cursor));
  if (pos <= 0) return 0;
  return graphemes.segment(text).containing(pos - 1)?.index ?? 0;
}

function nextCharacter(text, cursor) {
  const pos = Math.min(text.length, Math.max(0, cursor));
  if (pos >= text.length) return text.length;
  const seg = graphemes.segment(text).containing(pos);
  return seg ? seg.index + seg.segment.length : text.length;
}

function charWidth(cp) {
  if (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f || cp === 0x2693 || cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce || cp === 0x26d4 || cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 || cp === 0x26fa || cp === 0x26fd ||
    cp === 0x2705 || (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 || cp === 0x274c || cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) || cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) || cp === 0x27b0 || cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) || cp === 0x2b50 || cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0x1f000 && cp <= 0x1faff)
  ) return 2;
  return 1;
}

function cellLen(s) {
  const str = typeof s === 'string' ? s : String(s ?? '');
  const n = str.length;
  const widths = n <= 512 ? (cellLen.widths ??= new Map()) : null;
  if (widths) {
    const cached = widths.get(str);
    if (cached !== undefined) return cached;
  }
  let w = 0;
  let i = 0;
  while (i < n) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      w += 1;
      i += 1;
      continue;
    }
    if (code === 0x1b && i + 1 < n && str.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < n) {
        const c = str.charCodeAt(j);
        if ((c >= 0x30 && c <= 0x39) || c === 0x3b || c === 0x3f) { j += 1; continue; }
        break;
      }
      if (j < n) {
        const c = str.charCodeAt(j);
        if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
          i = j + 1;
          continue;
        }
      }
    }
    const cp = str.codePointAt(i);
    w += charWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  if (widths) {
    if (widths.size >= 2048) widths.delete(widths.keys().next().value);
    widths.set(str, w);
  }
  return w;
}

// Keep the typed end and cursor visible even when characters occupy multiple cells.
function composerTail(text, budget) {
  const segments = graphemes.segment(text);
  let start = text.length;
  while (start > 0) {
    const { index, segment } = segments.containing(start - 1);
    const cells = cellLen(segment);
    if (cells > budget) break;
    budget -= cells;
    start = index;
  }
  return text.slice(start);
}

function composerHead(text, budget) {
  if (budget <= 0) return '';
  let used = 0;
  let ellipsisAt = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    used += cellLen(segment);
    if (used > budget) return text.slice(0, ellipsisAt) + '…';
    if (used < budget) ellipsisAt = index + segment.length;
  }
  return text;
}

function truncPlain(str, maxW) {
  const s = String(str ?? '');
  if (maxW <= 0) return '';
  if (cellLen(s) <= maxW) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > Math.max(1, maxW - 1)) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function truncAnsiWithWidth(str, maxW) {
  if (maxW <= 0) return { text: '', width: 0 };
  const s = typeof str === 'string' ? str : String(str ?? '');
  const n = s.length;
  let w = 0;
  let i = 0;
  while (i < n) {
    const code = s.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      if (w + 1 > maxW) break;
      w += 1;
      i += 1;
      continue;
    }
    if (code === 0x1b && i + 1 < n && s.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < n) {
        const c = s.charCodeAt(j);
        if ((c >= 0x30 && c <= 0x39) || c === 0x3b || c === 0x3f) { j += 1; continue; }
        break;
      }
      if (j < n) {
        const c = s.charCodeAt(j);
        if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
          i = j + 1;
          continue;
        }
      }
    }
    const cp = s.codePointAt(i);
    const cw = charWidth(cp);
    if (w + cw > maxW) break;
    w += cw;
    i += cp > 0xffff ? 2 : 1;
  }
  return { text: s.slice(0, i), width: w };
}

function truncAnsi(str, maxW) {
  return truncAnsiWithWidth(str, maxW).text;
}

function sliceCells(plain, startCell, endCell) {
  if (endCell <= startCell) return '';
  let out = '';
  let w = 0;
  let outW = 0;
  const targetW = endCell - startCell;
  for (const ch of String(plain ?? '')) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw <= startCell) {
      w += cw;
      continue;
    }
    if (w >= endCell) break;
    if (w < startCell && w + cw > startCell) {
      out += ' '.repeat(Math.min(targetW - outW, w + cw - startCell));
      outW += Math.min(targetW - outW, w + cw - startCell);
      w += cw;
      continue;
    }
    if (outW + cw > targetW) {
      out += ' '.repeat(targetW - outW);
      outW = targetW;
      break;
    }
    out += ch;
    outW += cw;
    w += cw;
  }
  if (outW < targetW) out += ' '.repeat(targetW - outW);
  return out;
}

// True while a frame for any view except the Hero is being built. The Hero screen is locked byte-for-byte, so the
// finishing rules below apply only outside it:
//  - every cell carries its own background on the dark theme as well (the light theme always did), so the
//    terminal's own colour never shows through as strips beside cards and messages;
//  - a card row that is too long ends with … instead of stopping mid-word.
let outsideHero = false;

function padCell(ansiStr, width, bgFill = C.bgMain) {
  const origLen = cellLen(ansiStr);
  let clipped;
  let clippedLen;
  if (origLen > width) {
    const tr = truncAnsiWithWidth(ansiStr, width);
    clipped = tr.text;
    clippedLen = tr.width;
  } else {
    clipped = ansiStr;
    clippedLen = origLen;
  }
  if ((activePaletteMode === 'light' || outsideHero) && bgFill) {
    // Guarantee every cell carries an explicit background (zero terminal bleed-through after RST!)
    clipped = clipped.replace(/\x1b\[0m(?!\x1b\[48;2;)/g, `\x1b[0m${bgFill}`);
    if (!clipped.startsWith('\x1b[48;2;')) clipped = `${bgFill}${clipped}`;
  }
  const rem = Math.max(0, width - clippedLen);
  return `${clipped}${bgFill}${' '.repeat(rem)}${RST}`;
}

function wrapWords(text, maxW) {
  const w = Math.max(8, maxW);
  const out = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    if (!rawLine) {
      out.push('');
      continue;
    }
    const words = rawLine.split(/(\s+)/);
    let line = '';
    let lineW = 0;
    for (const tok of words) {
      if (!tok) continue;
      const tokW = cellLen(tok);
      if (lineW + tokW <= w) {
        line += tok;
        lineW += tokW;
      } else {
        if (line.trimEnd()) out.push(line.trimEnd());
        const trimmed = tok.trimStart();
        const trimmedW = trimmed === tok ? tokW : cellLen(trimmed);
        if (trimmedW <= w) {
          line = trimmed;
          lineW = trimmedW;
        } else {
          // Hard split long token
          let chunk = '';
          let chunkW = 0;
          const styled = trimmed.includes('\x1b');
          for (const ch of trimmed) {
            const cw = charWidth(ch.codePointAt(0));
            if (chunkW + cw > w) {
              out.push(chunk);
              chunk = ch;
              chunkW = cw;
            } else {
              chunk += ch;
              chunkW = styled ? cellLen(chunk) : chunkW + cw;
            }
          }
          line = chunk;
          lineW = chunkW;
        }
      }
    }
    if (line || out.length === 0) out.push(line.trimEnd());
  }
  return out;
}

function tokenizeInlineMd(text) {
  const spans = [];
  const re = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)|\*\*[^*]+\*\*|(?<!\w)_[^_\n]+_(?!\w)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) spans.push({ text: text.slice(last, m.index), kind: 'plain' });
    const tok = m[0];
    if (m[1]) spans.push({ text: m[2], kind: 'code' });
    else if (tok.startsWith('**')) spans.push({ text: tok.slice(2, -2), kind: 'bold' });
    else spans.push({ text: tok.slice(1, -1), kind: 'italic' });
    last = re.lastIndex;
  }
  if (last < text.length) spans.push({ text: text.slice(last), kind: 'plain' });
  return spans
    .map((sp) => (sp.kind === 'plain' ? { ...sp, text: mdLinkLabels(sp.text) } : sp))
    .filter((sp) => sp.text.length > 0);
}

function wrapStyledSpans(spans, maxW) {
  const w = Math.max(8, maxW);
  // Split spans into atomic non-whitespace clusters and whitespace separators
  // so punctuation adjacent to inline code/bold (e.g. `(` + `188.9`) never strands across lines.
  const tokens = [];
  let curCluster = [];
  const flushCluster = () => {
    if (curCluster.length) {
      tokens.push({ isSpace: false, parts: curCluster, width: curCluster.reduce((a, p) => a + cellLen(p.text), 0) });
      curCluster = [];
    }
  };
  for (const sp of spans) {
    for (const seg of sp.text.split(/(\s+)/)) {
      if (!seg) continue;
      if (/^\s+$/.test(seg)) {
        flushCluster();
        tokens.push({ isSpace: true, parts: [{ text: seg, kind: sp.kind }], width: cellLen(seg) });
      } else {
        curCluster.push({ text: seg, kind: sp.kind });
      }
    }
  }
  flushCluster();

  const lines = [];
  let lineParts = [];
  let lineW = 0;

  const pushLine = () => {
    while (lineParts.length && /^\s+$/.test(lineParts[lineParts.length - 1].text)) {
      lineParts.pop();
    }
    lines.push(lineParts);
    lineParts = [];
    lineW = 0;
  };

  for (const tok of tokens) {
    if (tok.isSpace) {
      if (lineW === 0) continue;
      if (lineW + tok.width <= w) {
        lineParts.push(...tok.parts);
        lineW += tok.width;
      } else {
        pushLine();
      }
      continue;
    }
    if (lineW + tok.width <= w) {
      lineParts.push(...tok.parts);
      lineW += tok.width;
    } else {
      if (lineW > 0) pushLine();
      if (tok.width <= w) {
        lineParts.push(...tok.parts);
        lineW = tok.width;
      } else {
        // Hard-split oversized cluster by character width preserving each fragment's style
        for (const part of tok.parts) {
          let chunk = '';
          let chunkW = 0;
          for (const ch of part.text) {
            const cw = charWidth(ch.codePointAt(0));
            if (lineW + chunkW + cw > w) {
              if (chunk) { lineParts.push({ text: chunk, kind: part.kind }); lineW += chunkW; }
              pushLine();
              chunk = ch;
              chunkW = cw;
            } else {
              chunk += ch;
              chunkW += cw;
            }
          }
          if (chunk) {
            lineParts.push({ text: chunk, kind: part.kind });
            lineW += chunkW;
          }
        }
      }
    }
  }
  if (lineParts.length > 0 || lines.length === 0) pushLine();
  return lines;
}

function renderStyledLine(parts, baseBg = C.bgReply) {
  // Coalesce adjacent parts of identical kind for compact ANSI output
  const merged = [];
  for (const p of parts) {
    if (merged.length && merged[merged.length - 1].kind === p.kind) {
      merged[merged.length - 1].text += p.text;
    } else {
      merged.push({ text: p.text, kind: p.kind });
    }
  }
  let out = `${baseBg}${RD.text}`;
  for (const seg of merged) {
    // Clean inline code: crisp bright ice-white bold text without jarring mid-sentence boxes
    if (seg.kind === 'code') out += `${BOLD}${RD.code}${seg.text}${RST}${baseBg}${RD.text}`;
    else if (seg.kind === 'bold') out += `${BOLD}${C.white}${seg.text}${RST}${baseBg}${RD.text}`;
    else if (seg.kind === 'italic') out += `${ITAL}${RD.sub}${seg.text}${RST}${baseBg}${RD.text}`;
    else out += seg.text;
  }
  return out;
}

const CODE_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'async', 'await', 'return', 'if', 'else', 'for', 'while',
  'of', 'in', 'export', 'import', 'from', 'default', 'class', 'new', 'try', 'catch', 'throw',
  'switch', 'case', 'break', 'continue', 'true', 'false', 'null', 'undefined', 'typeof', 'void',
  'def', 'elif', 'pass', 'with', 'as', 'True', 'False', 'None', 'fn', 'pub', 'struct', 'impl',
  'match', 'type', 'interface', 'echo', 'then', 'fi', 'do', 'done',
]);

function langFromPath(filePath) {
  const ext = String(filePath || '').split('.').pop().toLowerCase();
  if (['mjs', 'cjs', 'js', 'ts', 'tsx', 'jsx'].includes(ext)) return 'js';
  if (ext === 'py') return 'py';
  if (ext === 'json') return 'json';
  if (['sh', 'bash', 'zsh'].includes(ext)) return 'sh';
  return 'js';
}

function tokenizeCodeLine(line, lang = 'js', bgAnsi = RD.codeBg) {
  // Strictly width-preserving truecolor syntax highlighter: stripAnsi(out) === line always!
  const s = String(line ?? '');
  if (!s) return `${bgAnsi}`;
  const isHashLang = ['py', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'toml'].includes(String(lang || '').toLowerCase());
  let out = `${bgAnsi}`;
  let i = 0;
  const n = s.length;

  while (i < n) {
    const ch = s[i];
    // Line comments (readable #9CA3B2, never invisible dark gray)
    if ((ch === '/' && s[i + 1] === '/') || (isHashLang && ch === '#')) {
      out += `${bgAnsi}${ITAL}${RD.muted}${s.slice(i)}${RST}${bgAnsi}`;
      break;
    }
    // Quoted strings (single, double, template)
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      let j = i + 1;
      while (j < n) {
        if (s[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (s[j] === q) { j += 1; break; }
        j += 1;
      }
      const lit = s.slice(i, j);
      // JSON property keys ("foo":) highlighted in cyan; regular strings in mint
      let k = j;
      while (k < n && s[k] === ' ') k += 1;
      const isJsonKey = q === '"' && s[k] === ':';
      out += `${bgAnsi}${isJsonKey ? C.cyan : C.mint}${lit}`;
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(s[i - 1]))) {
      let j = i;
      if (ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X')) {
        j += 2;
        while (j < n && /[0-9a-fA-F_]/.test(s[j])) j += 1;
      } else {
        while (j < n && /[0-9._]/.test(s[j])) j += 1;
      }
      out += `${bgAnsi}${C.amber}${s.slice(i, j)}`;
      i = j;
      continue;
    }
    // Identifiers / keywords / function calls
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j += 1;
      const word = s.slice(i, j);
      let k = j;
      while (k < n && s[k] === ' ') k += 1;
      const isCall = s[k] === '(';
      if (CODE_KEYWORDS.has(word)) {
        out += `${bgAnsi}${C.violet}${word}`;
      } else if (isCall) {
        out += `${bgAnsi}${C.cyan}${word}`;
      } else {
        out += `${bgAnsi}${RD.text}${word}`;
      }
      i = j;
      continue;
    }
    // Punctuation & operators
    if ('{}()[].,:;+-*/=<>!&|?'.includes(ch)) {
      out += `${bgAnsi}${RD.sub}${ch}`;
      i += 1;
      continue;
    }
    out += `${bgAnsi}${RD.text}${ch}`;
    i += 1;
  }
  return `${out}${RST}${bgAnsi}`;
}

function maskApiKeyDraft(raw) {
  const s = String(raw || '');
  if (!s) return '';
  if (s.length <= 4) return '•'.repeat(s.length);
  const prefixLen = s.startsWith('teci_live_') ? 10 : (s.startsWith('teci_') ? 5 : 4);
  const vis = s.slice(0, Math.min(prefixLen, s.length));
  const hidden = '•'.repeat(Math.max(0, s.length - vis.length));
  return `${vis}${hidden}`;
}

// Markdown tables and links in terminal chat (2026-12-02): agents' replies are mostly GitHub tables and [label](path)
// links, which showed raw. A table becomes aligned columns that always fit the pane (one line per row when even
// narrowed columns cannot fit); a link shows its label.
const MD_TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;

function mdLinkLabels(s) {
  return String(s ?? '').replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1');
}

function mdTableCells(line) {
  let t = String(line).trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && t[i + 1] === '|') { cur += '|'; i += 1; continue; }
    if (t[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}

// A table starting at rows[i] (header row, then a --- separator row): { head, body, aligns, next } or null.
function mdTableAt(rows, i) {
  const head = String(rows[i] ?? '').trim();
  const sep = String(rows[i + 1] ?? '').trim();
  if (!head.includes('|') || !sep.includes('-') || !MD_TABLE_SEP_RE.test(sep)) return null;
  const cols = mdTableCells(head);
  const seps = mdTableCells(sep);
  if (seps.length !== cols.length) return null;
  const body = [];
  let j = i + 2;
  while (j < rows.length && String(rows[j]).trim() && String(rows[j]).includes('|')) {
    body.push(mdTableCells(rows[j]));
    j += 1;
  }
  return { head: cols, body, aligns: seps.map((c) => (/-:$/.test(c) && !/^:/.test(c) ? 'right' : '')), next: j };
}

function renderMdTable(tbl, maxW, baseBg, textCol = RD.text) {
  const plain = (c) => mdLinkLabels(c).replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
  const n = tbl.head.length;
  const grid = [tbl.head.map(plain), ...tbl.body.map((r) => Array.from({ length: n }, (_x, k) => plain(r[k] ?? '')))];
  const widths = Array.from({ length: n }, (_x, k) => Math.max(1, ...grid.map((r) => cellLen(r[k]))));
  const total = () => widths.reduce((a, b) => a + b, 0) + 3 * (n - 1);
  while (total() > maxW) {
    let k = 0;
    for (let x = 1; x < n; x++) if (widths[x] > widths[k]) k = x;
    if (widths[k] <= 4) break;
    widths[k] -= 1;
  }
  if (total() > maxW) {
    return grid.flatMap((r, idx) => wrapWords(r.filter(Boolean).join(' · '), maxW)
      .map((wl) => `${baseBg}${idx === 0 ? `${BOLD}${C.white}` : textCol}${wl}${RST}${baseBg}`));
  }
  const fit = (s, k) => {
    const cell = truncPlain(s, widths[k]);
    const pad = ' '.repeat(Math.max(0, widths[k] - cellLen(cell)));
    return tbl.aligns[k] === 'right' ? `${pad}${cell}` : `${cell}${pad}`;
  };
  const row = (r, head) => `${baseBg}${r.map((c, k) => (head ? `${BOLD}${C.white}${fit(c, k)}${RST}${baseBg}` : `${textCol}${fit(c, k)}`))
    .join(`${RD.border} │ `)}${RST}${baseBg}`;
  const rule = `${baseBg}${RD.border}${widths.map((w) => '─'.repeat(w)).join('─┼─')}${RST}${baseBg}`;
  return [row(grid[0], true), rule, ...grid.slice(1).map((r) => row(r, false))];
}

function wrapCodeLine(line, maxWidth) {
  const rows = [];
  let row = '';
  let width = 0;
  for (const { segment } of graphemes.segment(line.replace(/\t/g, '  '))) {
    const cells = cellLen(segment);
    if (row && width + cells > maxWidth) {
      rows.push(row);
      row = '';
      width = 0;
    }
    row += segment;
    width += cells;
  }
  rows.push(row);
  return rows;
}

function renderMarkdownLines(mdText, maxW, baseBg = C.bgReply) {
  const out = [];
  const rawLines = String(mdText ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < rawLines.length) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})([a-zA-Z0-9_.+-]*)(?:\s+.*)?$/);
    if (fenceMatch) {
      if (out.length > 0 && out[out.length - 1] === '') out.pop();
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}$`);
      const lang = fenceMatch[2] || 'code';
      const codeLines = [];
      i += 1;
      while (i < rawLines.length && !closeRe.test(rawLines[i].trim())) {
        codeLines.push(rawLines[i]);
        i += 1;
      }
      if (i < rawLines.length && closeRe.test(rawLines[i].trim())) i += 1;
      if (i < rawLines.length && !rawLines[i].trim()) i += 1;
      const boxW = Math.max(18, maxW);
      const innerCodeW = Math.max(12, boxW - 6);
      const langPlain = ` ${lang.toLowerCase()} `;
      const topDash = Math.max(1, boxW - 3 - cellLen(langPlain));
      out.push(`${baseBg}${RD.codeBorder}╭─${RD.sub}${langPlain}${RD.codeBorder}${'─'.repeat(topDash)}╮`);
      for (const cl of codeLines) {
        for (const row of wrapCodeLine(cl, innerCodeW)) {
          const hi = tokenizeCodeLine(row, lang, RD.codeBg);
          out.push(`${baseBg}${RD.codeBorder}│${RD.codeBg}  ${padCell(hi, innerCodeW, RD.codeBg)}${RD.codeBg}  ${baseBg}${RD.codeBorder}│`);
        }
      }
      out.push(`${baseBg}${RD.codeBorder}╰${'─'.repeat(boxW - 2)}╯`);
      continue;
    }
    const tbl = mdTableAt(rawLines, i);
    if (tbl) {
      out.push(...renderMdTable(tbl, Math.max(8, maxW), baseBg));
      i = tbl.next;
      continue;
    }
    i += 1;
    if (!trimmed) {
      out.push('');
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      const ruleW = Math.max(8, Math.min(maxW, Math.max(18, maxW - 4)));
      out.push(`${baseBg}${RD.borderLo}${'─'.repeat(ruleW)}${RST}`);
      continue;
    }
    if (trimmed.startsWith('- ') || trimmed.startsWith('• ')) {
      const spans = tokenizeInlineMd(trimmed.slice(2));
      const wrapped = wrapStyledSpans(spans, Math.max(8, maxW - 3));
      wrapped.forEach((parts, idx) => {
        const prefix = idx === 0 ? `${RD.sub}▸ ` : '  ';
        out.push(`${prefix}${renderStyledLine(parts, baseBg)}`);
      });
    } else if (trimmed.startsWith('> ')) {
      const wrapped = wrapWords(trimmed.slice(2), Math.max(8, maxW - 3));
      wrapped.forEach((wl) => {
        out.push(`${C.violet}▎ ${ITAL}${RD.sub}${wl}${RST}${baseBg}`);
      });
    } else {
      const spans = tokenizeInlineMd(raw);
      for (const parts of wrapStyledSpans(spans, maxW)) {
        out.push(renderStyledLine(parts, baseBg));
      }
    }
  }
  return out;
}

function meterBar(ratio, width = 16, fillColor = C.white, trackBg = C.bgPillLo) {
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const units = Math.round(clamped * width * 8);
  const full = Math.floor(units / 8);
  const rem = units % 8;
  const empty = Math.max(0, width - full - (rem > 0 ? 1 : 0));
  return `${fillColor}${trackBg}${'█'.repeat(full)}${rem > 0 ? METER_SUB[rem] : ''}${C.dim}${'░'.repeat(empty)}${RST}`;
}

// 4x4 Quorum Glyph in 2 Unicode Braille cells (U+2800..U+28FF, strictly wcwidth=1 per char)
const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];
const QUORUM_DOT_ORDER = [
  [0, 0, 0], [0, 0, 1], [1, 0, 0], [1, 0, 1],
  [0, 1, 0], [0, 1, 1], [1, 1, 0], [1, 1, 1],
  [0, 2, 0], [0, 2, 1], [1, 2, 0], [1, 2, 1],
  [0, 3, 0], [0, 3, 1], [1, 3, 0], [1, 3, 1],
];

function quorumGlyph(passed = 16, total = 16) {
  const n = Math.max(0, Math.min(16, Math.round((Number(passed) / Math.max(1, Number(total))) * 16)));
  let m0 = 0, m1 = 0;
  for (let i = 0; i < n; i++) {
    const [cell, dy, dx] = QUORUM_DOT_ORDER[i];
    if (cell === 0) m0 |= BRAILLE_BITS[dy][dx];
    else m1 |= BRAILLE_BITS[dy][dx];
  }
  const c0 = String.fromCodePoint(0x2800 + (m0 || 0x00));
  const c1 = String.fromCodePoint(0x2800 + (m1 || 0x00));
  if (n >= 16) return `${C.white}${c0}${c1}`;
  if (n === 0) return `${C.dim}⣀⣀`;
  return `${C.white}${c0}${m1 ? c1 : `${C.dim}⣀`}`;
}

function txNeedleBar(aVal, tWake, tSleep, width = 18, awake = true) {
  const a = Math.max(0, Math.min(1, Number(aVal) || 0));
  const tw = Math.max(0.05, Math.min(0.96, Number(tWake) || 0.6));
  const ts = Math.max(0.02, Math.min(tw, Number(tSleep) || (tw - 0.08)));
  const tIdx = Math.max(0, Math.min(width - 1, Math.round(tw * (width - 1))));
  const sIdx = Math.max(0, Math.min(tIdx, Math.round(ts * (width - 1))));
  const aCols = Math.round(a * width);
  let out = '';
  for (let i = 0; i < width; i++) {
    const inHyst = i >= sIdx && i < tIdx;
    const filled = i < aCols;
    if (i === tIdx) {
      out += `${filled ? (awake ? C.bgLit : C.bgPill) : C.bgPillLo}${C.amber}${BOLD}┃${RST}`;
    } else if (filled) {
      out += `${inHyst ? C.bgLit : C.bgPillLo}${awake ? C.white : C.muted}${inHyst ? '▓' : '█'}`;
    } else if (inHyst) {
      out += `${C.bgPill}${C.sub}░`;
    } else {
      out += `${C.bgPillLo}${C.dim}░`;
    }
  }
  return `${out}${RST}`;
}

// ---------------------------------------------------------------------------
// Braille Collective Wave-Interference Field (COLLECTIVE-THEME.md §3 & §7.3)
// Exact same interference math as web/collective-field.js, rendered in 2x4
// Unicode Braille subpixels (U+2800..U+28FF, strictly glibc wcwidth = 1).
// ---------------------------------------------------------------------------
const FIELD_TAU = Math.PI * 2;
const FIELD_PERIOD_MS = 5600;
const FIELD_SOURCES_DEF = [
  { id: 'claude',      short: 'CLD', x: 0.13, y: 0.24, hue: MIND_HUES.claude },
  { id: 'antigravity', short: 'AGY', x: 0.87, y: 0.24, hue: MIND_HUES.antigravity },
  { id: 'codex',       short: 'CDX', x: 0.16, y: 0.78, hue: MIND_HUES.codex },
  { id: 'grok',        short: 'GRK', x: 0.84, y: 0.78, hue: MIND_HUES.grok },
];
const FIELD_FOCUS = { x: 0.50, y: 0.44 };

let brailleFieldBake = null;
function getBrailleFieldBake(cols, fieldRows) {
  if (brailleFieldBake && brailleFieldBake.cols === cols && brailleFieldBake.rows === fieldRows) {
    return brailleFieldBake;
  }
  const subW = cols * 2;
  const subH = fieldRows * 4;
  // Terminal cell ~9x20 -> 2x4 Braille subpixel is ~4.5x5.0px (yScale=1.11 gives true geometric circles)
  const yScale = 1.11;
  const effH = subH * yScale;
  const diag = Math.hypot(subW, effH);
  // Panoramic wavelength: 2-3 lush concentric circular wavefronts from each mind crossing into the center
  const lambda = Math.max(18, Math.min(effH * 0.42, diag * 0.165));
  const reach = Math.max(24, diag * 0.72);
  const reachF = Math.max(16, effH * 0.52);
  const fx = FIELD_FOCUS.x * (subW - 1);
  const fy = FIELD_FOCUS.y * (subH - 1) * yScale;
  const k = FIELD_SOURCES_DEF.length + 1;
  const n = subW * subH;
  const dist = new Float32Array(n * k);
  const att = new Float32Array(n * k);
  const sCoords = FIELD_SOURCES_DEF.map((s) => [s.x * (subW - 1), s.y * (subH - 1) * yScale]);
  // Phase-lock all 4 minds so their crests arrive constructively at the central TE / HARNESS focus
  const phis = sCoords.map(([sx, sy]) => -FIELD_TAU * (Math.hypot(fx - sx, fy - sy) / lambda));

  let idx = 0;
  for (let py = 0; py < subH; py++) {
    const sy = py * yScale;
    for (let px = 0; px < subW; px++) {
      const o = idx * k;
      for (let i = 0; i < FIELD_SOURCES_DEF.length; i++) {
        const d = Math.hypot(px - sCoords[i][0], sy - sCoords[i][1]);
        dist[o + i] = d;
        const q = d / reach;
        att[o + i] = 1 / (1 + q * q * 1.45);
      }
      const df = Math.hypot(px - fx, sy - fy);
      dist[o + k - 1] = df;
      const qf = df / reachF;
      att[o + k - 1] = 1 / (1 + qf * qf * 2.1);
      idx++;
    }
  }
  brailleFieldBake = { cols, rows: fieldRows, subW, subH, lambda, k, dist, att, phis };
  return brailleFieldBake;
}

// Canvas RGB of the active theme (parsed from C.bgMain) for fading field ink.
function heroCanvasRgb() {
  const m = /48;2;(\d+);(\d+);(\d+)/.exec(C.bgMain || '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [7, 7, 9];
}
function heroFadeChannel(v, canvasV, a) {
  return Math.max(0, Math.min(255, Math.round(canvasV + (v - canvasV) * a)));
}

// Split an ANSI-styled single-width string into per-cell {ch, style}.
// Returns null if the visible text does not match the declared width.
function heroAnsiCells(ansi, plainW) {
  const out = [];
  let style = '';
  const re = /\x1b\[[0-9;]*m/y;
  for (let i = 0; i < ansi.length;) {
    re.lastIndex = i;
    const m = re.exec(ansi);
    if (m) {
      style = m[0] === RST ? '' : style + m[0];
      i = re.lastIndex;
      continue;
    }
    const cp = ansi.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    out.push({ ch, style });
    i += ch.length;
  }
  return out.length === plainW ? out : null;
}

// Ink cells and the field fade map for the Hero overlays and emitter tags.
// The fade is 0 next to ink, rises with a smoothstep to 1 a few cells away,
// measured with a 2.2:1 cell aspect so rows above and below are not crowded.
const HERO_INK_NEAR = 2.0;
const HERO_INK_FAR = 5.6;
const HERO_ROW_ASPECT = 2.2;
let heroInkCache = null;
function getHeroInkLayer(W, fieldRows, overlays, showEmitterTags) {
  const key = `${W}x${fieldRows}|${showEmitterTags ? 1 : 0}|${C.bgMain}|${overlays.map((o) => `${o.row}:${o.plainW}:${o.ansi}`).join('\u0001')}`;
  if (heroInkCache && heroInkCache.key === key) return heroInkCache;
  const n = W * fieldRows;
  const cells = new Array(n).fill(null);
  const place = (row, x0, list) => {
    if (row < 0 || row >= fieldRows) return;
    list.forEach((c, j) => {
      const x = x0 + j;
      if (x < 0 || x >= W || c.ch === ' ') return;
      cells[row * W + x] = c;
    });
  };
  for (const ov of overlays) {
    if (ov.row < 0 || ov.row >= fieldRows) continue;
    const padL = Math.max(0, Math.floor((W - ov.plainW) / 2));
    // A string whose cells cannot be split exactly falls back to plain white text.
    const list = heroAnsiCells(ov.ansi, ov.plainW)
      || [...ov.ansi.replace(/\x1b\[[0-9;]*m/g, '')].map((ch) => ({ ch, style: `${C.white}${BOLD}` }));
    place(ov.row, padL, list);
  }
  if (showEmitterTags && W >= 76 && fieldRows >= 10) {
    for (const s of FIELD_SOURCES_DEF) {
      const r = Math.max(0, Math.min(fieldRows - 1, Math.round(s.y * (fieldRows - 1))));
      const isLeft = s.x < 0.5;
      const label = ` ● ${s.short} `;
      const cx = Math.max(1, Math.min(W - label.length - 1, Math.round(s.x * (W - 1)) + (isLeft ? -2 : -4)));
      let clash = false;
      for (let x = cx; x < cx + label.length; x++) if (cells[r * W + x]) clash = true;
      if (clash) continue;
      const dot = `${fg(s.hue[0], s.hue[1], s.hue[2])}${BOLD}`;
      place(r, cx, [...label].map((ch, j) => ({ ch, style: j === 1 ? dot : `${C.text}` })));
    }
  }
  const fade = new Float32Array(n).fill(1);
  const reachX = Math.ceil(HERO_INK_FAR);
  const reachY = Math.ceil(HERO_INK_FAR / HERO_ROW_ASPECT);
  const span = HERO_INK_FAR - HERO_INK_NEAR;
  for (let i = 0; i < n; i++) {
    if (!cells[i]) continue;
    const iy = Math.floor(i / W), ix = i - iy * W;
    for (let y = Math.max(0, iy - reachY); y <= Math.min(fieldRows - 1, iy + reachY); y++) {
      const dy = (y - iy) * HERO_ROW_ASPECT;
      for (let x = Math.max(0, ix - reachX); x <= Math.min(W - 1, ix + reachX); x++) {
        const d = Math.hypot(x - ix, dy);
        if (d >= HERO_INK_FAR) continue;
        let t = (d - HERO_INK_NEAR) / span;
        t = t <= 0 ? 0 : t;
        const a = t * t * (3 - 2 * t);
        const j = y * W + x;
        if (a < fade[j]) fade[j] = a;
      }
    }
  }
  for (let i = 0; i < n; i++) if (cells[i]) fade[i] = 0;
  heroInkCache = { key, cells, fade };
  return heroInkCache;
}

function renderBrailleCollectiveField(W, fieldRows, timeMs, overlays = [], showEmitterTags = true) {
  const bake = getBrailleFieldBake(W, fieldRows);
  const { subW, lambda, k, dist, att, phis } = bake;
  const kw = FIELD_TAU / lambda;
  const tw = FIELD_TAU * (timeMs / FIELD_PERIOD_MS);
  const crest = 0.165;
  const c0 = Math.cos(Math.PI * crest);
  const inv = 1 / (1 - c0);

  // Source activity levels from live leads (working mind shines at 1.0, connected mind at 0.84)
  const leads = ui.server?.leads || [];
  const levels = FIELD_SOURCES_DEF.map((s) => {
    const working = leads.some((l) => l.provider === s.id && l.status === 'working');
    return working ? 1.0 : 0.84;
  });
  const answerLv = 0.92;

  // Overlay text (TE logo, H A R N E S S, banner) and the mind emitter tags are
  // composited per cell. Only their ink cells are drawn as text; every other
  // cell stays field, faded toward the canvas by distance to the nearest ink, so
  // the lettering floats on the waves with a soft letter-shaped vignette instead
  // of sitting in a solid background box.
  const ink = getHeroInkLayer(W, fieldRows, overlays, showEmitterTags);
  const fade = ink.fade;
  const canvas = heroCanvasRgb();
  // Resting lattice dots sit just off the canvas tone in either theme.
  const lightCanvas = canvas[0] + canvas[1] + canvas[2] > 384;
  const lattice = lightCanvas
    ? fg(Math.max(0, canvas[0] - 34), Math.max(0, canvas[1] - 33), Math.max(0, canvas[2] - 30))
    : fg(30, 30, 40);

  const outRows = [];
  for (let cy = 0; cy < fieldRows; cy++) {
    let line = C.bgMain;
    let lastFg = '';
    let lastInk = '';
    for (let cx = 0; cx < W; cx++) {
      const cell = ink.cells[cy * W + cx];
      if (cell) {
        if (cell.style !== lastInk) { line += `${RST}${C.bgMain}${cell.style}`; lastInk = cell.style; }
        line += cell.ch;
        lastFg = '';
        continue;
      }
      if (lastInk) { line += `${RST}${C.bgMain}`; lastInk = ''; }
      const a = fade[cy * W + cx];
      if (a <= 0) { line += ' '; continue; }
      const thresh = 0.14 + (1 - a) * 0.55;
      let mask = 0;
      let cellR = 0, cellG = 0, cellB = 0, cellWt = 0, cellMaxSingle = 0, cellPeak = 0;
      for (let dy = 0; dy < 4; dy++) {
        const py = cy * 4 + dy;
        const rowOff = py * subW;
        for (let dx = 0; dx < 2; dx++) {
          const px = cx * 2 + dx;
          const o = (rowOff + px) * k;
          let r = 0, g = 0, b = 0, wt = 0, maxSingle = 0;
          for (let i = 0; i < FIELD_SOURCES_DEF.length; i++) {
            const c = Math.cos(dist[o + i] * kw - tw + phis[i]);
            if (c <= c0) continue;
            let w = (c - c0) * inv;
            w = w * w * (3 - 2 * w) * att[o + i] * levels[i];
            const h = FIELD_SOURCES_DEF[i].hue;
            r += h[0] * w; g += h[1] * w; b += h[2] * w; wt += w;
            if (w > maxSingle) maxSingle = w;
          }
          // Collective white answer ring radiating from central TE / HARNESS focus
          const cf = Math.cos(dist[o + k - 1] * kw - tw);
          if (cf > c0) {
            let wf = (cf - c0) * inv;
            wf = wf * wf * (3 - 2 * wf) * att[o + k - 1] * answerLv;
            r += 255 * wf; g += 255 * wf; b += 255 * wf; wt += wf;
          }
          if (wt >= thresh) {
            mask |= BRAILLE_BITS[dy][dx];
            cellR += r; cellG += g; cellB += b; cellWt += wt;
            cellMaxSingle += maxSingle;
            if (wt > cellPeak) cellPeak = wt;
          }
        }
      }

      if (mask === 0) {
        // Subtle resting optical lattice dot every 3 cells so negative space feels calibrated
        const resting = a >= 0.6 && ((cx + (cy & 1)) % 3 === 0) && (cy % 2 === 0);
        if (resting) {
          const f = lattice;
          if (f !== lastFg) { line += f; lastFg = f; }
          line += '⠁';
        } else {
          line += ' ';
        }
      } else {
        const ar = cellR / cellWt;
        const ag = cellG / cellWt;
        const ab = cellB / cellWt;
        // True multi-mind interference rule: a lone mind stays pure hue; crossing minds add to PURE WHITE!
        const crossEnergy = Math.max(0, cellWt - cellMaxSingle);
        const meet = Math.max(0, Math.min(1, crossEnergy / Math.max(0.24, cellMaxSingle * 0.72)));
        const e = Math.min(1, cellPeak * 1.15);
        const gain = 0.30 + 0.70 * e;
        const fr = Math.min(255, Math.round(14 + (ar + (255 - ar) * meet) * gain));
        const fgC = Math.min(255, Math.round(14 + (ag + (255 - ag) * meet) * gain));
        const fb = Math.min(255, Math.round(18 + (ab + (255 - ab) * meet) * gain));
        const qr = (heroFadeChannel(fr, canvas[0], a) & 0xf8);
        const qg = (heroFadeChannel(fgC, canvas[1], a) & 0xf8);
        const qb = (heroFadeChannel(fb, canvas[2], a) & 0xf8);
        const f = fg(qr, qg, qb);
        if (f !== lastFg) { line += f; lastFg = f; }
        line += String.fromCodePoint(0x2800 + mask);
      }
    }
    outRows.push(`${line}${RST}`);
  }
  return outRows;
}

function auroraText(plain) {
  return `${C.white}${BOLD}${plain}${RST}`;
}

const clockFormatter = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
function fmtClock(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : clockFormatter.format(date);
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------
const ui = {
  view: VIEWS.some((v) => v.id === SNAPSHOT_VIEW) ? SNAPSHOT_VIEW : 'leads',
  showLeftRail: true,
  showSideChats: true,
  mouseSelectMode: false,
  expandToolTrace: SNAPSHOT_EXPAND_TRACE,
  composerTarget: 'main', // 'main' | leadId (the single pinned side chat lead)
  sideEmptyFocused: false,
  prevMainLeadId: null,
  justSwitchedLead: false,
  theme: (SNAPSHOT_THEME === 'light' || SNAPSHOT_THEME === 'dark') ? SNAPSHOT_THEME : 'dark',
  themeExplicit: Boolean(SNAPSHOT_THEME === 'light' || SNAPSHOT_THEME === 'dark'),
  draft: SNAPSHOT_DRAFT || '',
  cursor: (SNAPSHOT_DRAFT || '').length,
  slashIdx: 0,
  history: [],
  histIdx: -1,
  histDraftBackup: '',
  scrollOffset: 0,
  sideScrollOffset: 0,
  mainHasNewOutput: false,
  sideHasNewOutput: false,
  lastSideColStart: 0,
  lastRailWidth: 0,
  railScrollLeadIdx: 0,
  railLastSelectedLeadId: null,
  selectedDiffIdx: 0,
  selectedWorkerIdx: 0,
  spinFrame: 0,
  heroTimeMs: Math.round(FIELD_PERIOD_MS * 0.04), // deterministic convergence-beat snapshot frame (live advances at 8 fps on Hero)
  modal: SNAPSHOT_MODAL || null,
  changeConfirmation: null, // null | 'spawn' | 'model' | 'palette' | 'resume' | 'offload' | 'accounts' | 'computers' | 'help' | 'settings' | 'board' | 'queue'
  modalIdx: SNAPSHOT_MODAL_INDEX,
  modalQuery: SNAPSHOT_FILTER || '',
  archivedChats: [],
  archivedChatsLoading: false,
  archivedChatsError: null,
  computersModalData: null,
  computersModalLoading: false,
  computersModalBusyId: null,
  computersModalError: null,
  nativeCommandsByProvider: {},
  nativeCommandsLoaded: false,
  systemConnectDevices: [],
  systemResourcesById: {},
  systemConnectLoadedAt: 0,
  systemConnectError: null,
  queueItems: [],
  editingQueue: null,
  enterBusyMode: 'steer', // 'steer' | 'queue' (toggled by Alt+Q)
  spawnName: '',
  spawnNameSelected: false,
  spawnWorkspace: SNAPSHOT_WORKSPACE || '',
  spawnField: 'name', // 'computer' | 'vendor' | 'model' | 'effort' | 'name' | 'folder' | 'mode'
  spawnComputerIdx: 0,
  spawnProviderIdx: 0,
  spawnModelIdx: 0,
  spawnEffortIdx: 2,
  spawnMode: 'ACT', // 'ACT' | 'READ'
  spawnPinSide: false,
  apiKeyEditing: Boolean(SNAPSHOT_EDIT_KEY),
  apiKeyDraft: SNAPSHOT_EDIT_KEY ? 'teci_live_demo0000' : '',
  teloginsData: null,
  pendingAccountToggles: new Map(),
  toast: null,
  toastUntil: 0,
  connected: false,
  closing: false,
  hitBoxes: [],
  modalHitBoxes: [],
  modalBounds: null,
  settingsIdx: SNAPSHOT_MODAL_INDEX,
  workerTargetCompIdx: 0,
  server: null,
};

function setToast(msg, tone = 'mint', ms = 3200) {
  ui.toast = { msg, tone };
  ui.toastUntil = Date.now() + ms;
  scheduleRender();
}

function registerHit(row, x1, x2, action, label = '') {
  ui.hitBoxes.push({ row, x1, x2, action, label });
}

let pendingChatSelection = null;
let chatSelectionSaved = Promise.resolve();
function activeLead() {
  const leads = ui.server?.leads || [];
  const selected = pendingChatSelection?.activeLeadId ?? ui.server?.activeLeadId;
  return leads.find((l) => l.id === selected) || leads[0] || null;
}

function workspaceBasename(ws) {
  const s = String(ws || '~/workspace/teharness').trim().replace(/[\\/]+$/, '');
  if (!s) return 'workspace';
  const parts = s.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || s;
}

function getWorkspacesList() {
  return Array.isArray(ui.server?.workspaces) ? ui.server.workspaces : [];
}

let terminalTesiWorkspaces = [];
let terminalTesiHome = '';
let terminalCatalogRequest = 0;

let folderPicker;
function openFolderPicker(id) {
  folderPicker?.close();
  ui.modal = 'workspace-files';
  folderPicker = terminalWorkspaces(apiCall, scheduleRender);
  void folderPicker.load(id);
}
function openWorkspaceList() {
  ui.modal = 'workspace-list';
  ui.workspaceIndex = 0;
  terminalTesiWorkspaces = [];
  terminalTesiHome = '';
  const request = ++terminalCatalogRequest;
  scheduleRender();
  Promise.resolve().then(() => readTerminalTesiCatalog()).then(catalog => {
    if (request !== terminalCatalogRequest || ui.modal !== 'workspace-list') return;
    terminalTesiWorkspaces = (catalog.workspaces || []).filter(ws => ws.managedBy === 'tesi');
    terminalTesiHome = tesiWorkspaceUrl({managedBy: 'tesi', workspaceUrl: catalog.homeUrl}) ||
      (tesiWorkspaceUrl(terminalTesiWorkspaces[0]) && new URL('/workspaces', tesiWorkspaceUrl(terminalTesiWorkspaces[0])).href);
    scheduleRender();
  }).catch(() => {});
}

function openTesiWorkspace(ws) {
  const url = tesiWorkspaceUrl(ws);
  if (!url) return setToast('No TECI workspace URL available', 'amber');
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY ||
      (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) {
    copyToTerminalClipboard(url);
    const port = new URL(url).port;
    const hint = (process.env.SSH_CONNECTION || process.env.SSH_TTY) && port
      ? ' · forward local port ' + port + ' to remote 127.0.0.1:' + port : '';
    return setToast('Workspace link copied' + hint, 'mint', 6000);
  }
  const [bin, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(bin, args, {stdio: 'ignore', detached: true});
  const fallback = () => { copyToTerminalClipboard(url); setToast('Workspace link copied to your terminal clipboard', 'amber'); };
  child.once('error', fallback);
  child.once('exit', code => { if (typeof code === 'number' && code !== 0) fallback(); });
  child.unref();
}

function getAllowedWorkerComputersForLead(lead) {
  const mergedConnect = [];
  const seen = new Set();
  for (const d of [...spawnConnectDevices.values(), ...(ui.systemConnectDevices || [])]) {
    if (d?.id && !seen.has(d.id)) {
      seen.add(d.id);
      mergedConnect.push(d);
    }
  }
  return workerDispatchComputers(
    getWorkspacesList(),
    lead,
    getComputersList(),
    ui.server?.fleet?.computers || [],
    mergedConnect
  );
}

function getAllowedDispatchWorkerComputersForLead(lead, kind = 'local') {
  const computers = getAllowedWorkerComputersForLead(lead);
  return kind === 'local' ? managedComputerChoices(ui.server, computers) : computers;
}

function groupLeadsByWorkspace(leads) {
  return workspaceGroups(getWorkspacesList(), leads, true, workspaceBasename);
}

function orderedLeadsForNav() {
  return groupLeadsByWorkspace(ui.server?.leads || []).flatMap((g) => g.leads);
}

function getCustomProviders() {
  const fromSrv = ui.server?.customProviders;
  if (Array.isArray(fromSrv)) return fromSrv;
  const fromTl = ui.teloginsData?.customProviders;
  if (Array.isArray(fromTl)) return fromTl;
  return [];
}

function getComputersList() {
  const comps = ui.server?.computers;
  if (Array.isArray(comps) && comps.length > 0) return comps;
  return [{ id: 'local', name: 'This computer', status: 'online' }];
}

// Paired FRA computers are not SSH computers; their names come from the Fleet summary.
function computerDisplayName(id) {
  const ssh = getComputersList().find((c) => c.id === id);
  if (ssh?.name) return ssh.name;
  const fra = (ui.server?.fleet?.computers || []).find((c) => c?.connectedPairId === id || c?.computerId === id);
  if (fra?.label) return fra.label;
  const conn = spawnConnectDevices.get(id) || (ui.systemConnectDevices || []).find((d) => d?.id === id);
  return conn?.name || id;
}

function resolveLeadProviderInfo(lead) {
  if (lead?.provider === 'custom' || lead?.customProviderId) {
    const cp = getCustomProviders().find((c) => c.id === lead.customProviderId);
    const kind = cp?.kind || 'api-key';
    return {
      name: cp?.label || lead?.providerLabel || 'Custom Agent',
      short: kind === 'custom-cli' ? 'CLI' : 'API',
      protocol: cp?.protocol || (kind === 'custom-cli' ? (cp?.command || 'custom-cli') : 'openai'),
      isCustom: true,
      customKind: kind,
    };
  }
  const p = ui.server?.providers?.[lead?.provider];
  if (p) return { ...p, isCustom: false, customKind: null };
  const fallback = DEFAULT_TELOGIN_META[lead?.provider] || { short: (lead?.provider || 'AGY').slice(0, 4).toUpperCase(), name: lead?.provider || 'Lead' };
  return { name: fallback.name, short: fallback.short, protocol: '', isCustom: false, customKind: null };
}

function getProviderModels(providerId) {
  const srvModels = ui.server?.providers?.[providerId]?.models;
  if (Array.isArray(srvModels) && srvModels.length > 0) return srvModels;
  return FALLBACK_PROVIDER_MODELS[providerId] || [{ id: providerId || 'default', label: providerId || 'Default', short: (providerId || 'Model').slice(0, 10), efforts: ['low', 'medium', 'high'] }];
}

const TECI_EFFORTS = Object.freeze(['low', 'medium', 'high']);
const TECI_EFFORT_CLAMP_UI = Object.freeze({
  low: 'low', minimal: 'low', min: 'low', quick: 'low', fast: 'low',
  medium: 'medium', med: 'medium', balanced: 'medium', normal: 'medium', standard: 'medium', default: 'medium', auto: 'medium',
  high: 'high', xhigh: 'high', 'extra-high': 'high', extra_high: 'high', extrahigh: 'high', max: 'high', maximum: 'high', ultra: 'high', unlimited: 'high', thorough: 'high',
});

function normalizeTeciEffortUi(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(TECI_EFFORT_CLAMP_UI, key) ? TECI_EFFORT_CLAMP_UI[key] : 'medium';
}

function isDirectTeciLead(lead) {
  return Boolean(lead && lead.provider === 'teci' && lead.te?.kind !== 'orch');
}

function getModelEfforts(modelObj) {
  if (modelObj && (modelObj.provider === 'teci' || modelObj.id === 'teci-preview')) {
    return [...TECI_EFFORTS];
  }
  if (modelObj && Array.isArray(modelObj.efforts)) return modelObj.efforts;
  return ['low', 'medium', 'high', 'xhigh'];
}

function getTeChoicesForComputer(isRemoteComp = false) {
  const te = ui.server?.te;
  const raw = Array.isArray(te?.choices) && te.choices.length > 0
    ? te.choices
    : [{ id: 'teci', label: 'TECI 1', provider: 'teci', model: 'teci-preview', efforts: [...TECI_EFFORTS], defaultEffort: 'medium', localOnly: false, apiOn: Boolean(ui.server?.teciApiEnabled) }];
  return raw.filter((c) => !isRemoteComp || !c.localOnly);
}

function getLeadEfforts(lead) {
  if (!lead) return [];
  if (lead.te?.kind === 'orch') {
    const orch = ui.server?.te?.choices?.find((c) => c.id === 'orch');
    return Array.isArray(orch?.efforts) && orch.efforts.length ? orch.efforts : ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  }
  if (isDirectTeciLead(lead)) {
    return [...TECI_EFFORTS];
  }
  if (lead.provider === 'custom' || lead.customProviderId) {
    return Array.isArray(lead.modelEfforts) ? lead.modelEfforts : ['low', 'medium', 'high'];
  }
  const m = getLeadModelEntry(lead);
  if (m && Array.isArray(m.efforts)) return m.efforts;
  if (Array.isArray(lead.modelEfforts)) return lead.modelEfforts;
  return ['low', 'medium', 'high', 'xhigh'];
}

async function stepLeadEffort(lead, delta = 1) {
  if (!lead) return;
  const efforts = getLeadEfforts(lead);
  if (!efforts.length) {
    setToast(`${resolveLeadModel(lead).short} uses fixed default effort`, 'sub', 2200);
    return;
  }
  const curEffort = lead.te?.kind === 'orch' ? (lead.te.effort || 'auto') : lead.effort;
  const curIdx = efforts.indexOf(curEffort);
  const next = curIdx >= 0
    ? efforts[(curIdx + delta + efforts.length) % efforts.length]
    : (delta >= 0 ? efforts[0] : efforts[efforts.length - 1]);
  await patchTargetLead({ effort: next }, `Effort → ${EFFORT_LABELS[next] || next}`);
}

function toggleLeftSidebar() {
  ui.showLeftRail = !ui.showLeftRail;
  mainViewMemo.key = '';
  setToast(ui.showLeftRail ? 'Sidebar shown' : 'Sidebar hidden · Alt+L / Ctrl+B to open', 'white', 2400);
  scheduleRender(true);
}

function toggleRightSideChat() {
  ui.showSideChats = !ui.showSideChats;
  if (!ui.showSideChats) {
    ui.composerTarget = 'main';
    ui.sideEmptyFocused = false;
  }
  mainViewMemo.key = '';
  setToast(ui.showSideChats ? 'Side Chat shown' : 'Side Chat hidden · Tab or Alt+V to open', 'white', 2400);
  scheduleRender(true);
}

function copyToTerminalClipboard(text) {
  const str = String(text ?? '');
  if (!str) return false;
  // Standard OSC-52 clipboard sequence (works directly over SSH into Surface/host terminal)
  const clipped = str;
  const b64 = Buffer.from(clipped, 'utf8').toString('base64');
  const osc52 = process.env.TMUX
    ? `\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`
    : `\x1b]52;c;${b64}\x07`;
  if (!SNAPSHOT_SIZE) {
    try { process.stdout.write(osc52); } catch {}
  }
  // Best-effort local clipboard helper ONLY when running locally (never over SSH!)
  if (!SNAPSHOT_SIZE && !process.env.SSH_CONNECTION && !process.env.SSH_TTY) {
    const candidates = process.platform === 'win32'
      ? [['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())']]]
      : process.platform === 'darwin' ? [['pbcopy', []]]
      : (process.env.WAYLAND_DISPLAY
          ? [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]
          : [['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']], ['wl-copy', []]]);
    const tryNext = (idx) => {
      if (idx >= candidates.length) return;
      const [bin, args] = candidates[idx];
      try {
        const child = spawn(bin, args, { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
        let advanced = false;
        const fail = () => {
          if (advanced) return;
          advanced = true;
          tryNext(idx + 1);
        };
        child.once('error', fail);
        child.once('close', code => { if (code !== 0) fail(); });
        if (child.stdin) {
          child.stdin.on('error', () => {});
          child.stdin.end(str);
        }
        child.unref();
      } catch {
        tryNext(idx + 1);
      }
    };
    tryNext(0);
  }
  return true;
}

function extractLatestCodeBlock(messages) {
  const extractFromText = (rawText) => {
    const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
    let inFence = false;
    let fenceChar = '`';
    let fenceLen = 3;
    let closeRe = /^`{3,}$/;
    let curLang = '';
    let curLines = [];
    let lastBlock = null;
    for (const line of lines) {
      if (!inFence) {
        const open = line.match(/^\s*(`{3,}|~{3,})([^\n]*)$/);
        if (open) {
          inFence = true;
          fenceChar = open[1][0];
          fenceLen = open[1].length;
          closeRe = new RegExp(`^${fenceChar}{${fenceLen},}$`);
          curLang = open[2].trim().split(/\s+/)[0] || '';
          curLines = [];
        }
      } else if (closeRe.test(line.trim())) {
        const code = curLines.join('\n').replace(/\n$/, '');
        if (code.trim()) lastBlock = { code, lang: curLang, streaming: false };
        inFence = false;
        curLines = [];
        curLang = '';
      } else {
        curLines.push(line);
      }
    }
    if (inFence) {
      const code = curLines.join('\n').replace(/\n$/, '');
      if (code.trim()) lastBlock = { code, lang: curLang, streaming: true };
    }
    return lastBlock;
  };
  const scan = (onlyAssistant) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || !m.text) continue;
      if (onlyAssistant && (m.role === 'user' || m.role === 'system')) continue;
      const found = extractFromText(m.text);
      if (found) return found;
    }
    return null;
  };
  return scan(true) || scan(false);
}

function copyLeadContent(mode = 'last') {
  const lead = targetLeadForComposer();
  if (!lead) {
    setToast('No lead focused to copy from', 'amber', 2200);
    return;
  }
  const isSide = Boolean(ui.composerTarget !== 'main' && sideLeads()[0]?.id === lead.id);
  const paneTag = isSide ? ` · Side: ${truncPlain(lead.name, 16)}` : '';
  const msgs = leadMessagesWithHistory(lead);
  if (mode === 'code') {
    const found = extractLatestCodeBlock(msgs);
    if (!found) {
      setToast(`No fenced code block found in ${isSide ? `Side Chat (${lead.name})` : 'this chat'}`, 'amber', 2400);
      return;
    }
    copyToTerminalClipboard(found.code);
    const langTag = found.lang ? `${found.lang} ` : '';
    const streamTag = found.streaming ? ' · streaming' : '';
    setToast(`Copied ${langTag}code block (${found.code.length} chars${streamTag}${paneTag}) to clipboard`, 'mint', 2600);
    return;
  }
  if (mode === 'all') {
    const prov = resolveLeadProviderInfo(lead);
    const parts = [];
    for (const m of msgs) {
      const txt = String(m?.text || '').trim();
      if (!txt) continue;
      if (m.kind === 'worker-result') parts.push(`Worker result:\n${txt}`);
      else if (m.role === 'user') parts.push(`You:\n${txt}`);
      else if (m.role === 'system') parts.push(`[${m.kind || 'system'}] ${txt}`);
      else parts.push(`${m.providerLabel || prov.name}:\n${txt}`);
    }
    if (!parts.length) {
      setToast('No conversation messages to copy', 'amber', 2400);
      return;
    }
    const full = parts.join('\n\n---\n\n');
    copyToTerminalClipboard(full);
    setToast(`Copied conversation (${full.length} chars${paneTag}) to clipboard`, 'mint', 2600);
    return;
  }
  let reply = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role !== 'user' && m.role !== 'system' && String(m.text || '').trim()) {
      reply = String(m.text);
      break;
    }
  }
  if (!reply) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && String(m.text || '').trim()) {
        reply = String(m.text);
        break;
      }
    }
  }
  if (!reply) {
    setToast(`No assistant reply to copy yet${paneTag}`, 'amber', 2400);
    return;
  }
  copyToTerminalClipboard(reply);
  setToast(`Copied last reply (${reply.length} chars${paneTag}) to clipboard`, 'mint', 2600);
}

let selection = null;
let messageChoices = [];
function openMessageChoices() {
  const lead = targetLeadForComposer();
  messageChoices = (lead ? leadMessagesWithHistory(lead) : [])
    .filter(m => ['user', 'assistant'].includes(m.role) && m.text)
    .map(m => ({ role: m.role === 'user' ? 'You' : 'Assistant', text: m.text })).reverse();
  if (!messageChoices.length) { setToast('No messages to select', 'white'); return; }
  ui.modal = 'messages';
  ui.modalIdx = 0;
  selection = null;
  scheduleRender();
}

// Carets are drawn as a real U+258F glyph (composer, fields, list markers). A copy of the rendered
// rows must never carry one into the clipboard: pasted back, it hid /sign-in (2026-12-05 incident).
function copyableRenderedLine(line) {
  const esc = value => String(value).replace(/[[\]\\^$.*+?()|{}]/g, '\\$&');
  const caret = new RegExp('((?:' + esc(C.white) + '|' + esc(C.mint) + ')(?:' + esc(BOLD) + ')?)\u258F', 'g');
  return stripAnsi(String(line).replace(caret, '$1'));
}

// A copied caret glyph or a zero-width/control glyph at the end of a message, or right after its
// slash command, must never hide the command (2026-12-05). Inner text stays as typed.
function stripCaretGlyphs(text) {
  let out = String(text ?? '');
  const trailing = /[\u2580-\u259F\u200B-\u200D\u2060\uFEFF\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]+(?=\s*$)/u;
  for (let i = 0; i < 8 && trailing.test(out); i++) out = out.replace(trailing, '');
  return out.replace(/^(\s*\/\/?[A-Za-z][\w:.-]*)[\u2580-\u259F\u200B-\u200D\u2060\uFEFF]+/u, '$1');
}

function selectAtPointer(phase, col, row) {
  if (phase === 'down') {
    selection = null;
    scheduleRender();
    if ((ui.modal && !['messages', 'queue'].includes(ui.modal)) || (!ui.modal && (ui.view !== 'leads' || !ui.textRows))) return false;
    const width = process.stdout.columns || 120, height = process.stdout.rows || 36;
    let left = 1, right = width, top = ui.textRows?.first || 1, bottom = (ui.textRows?.dock || height) - 1;
    if (ui.modal === 'messages' || ui.modal === 'queue') {
      const box = ui.modalBounds;
      if (!box) return false;
      left = box.x1 + 2; right = box.x2 - 2; top = box.y1 + 1; bottom = box.y2 - 1;
    } else if (row >= ui.textRows.dock) {
      top = ui.textRows.dock + 1; bottom = height - 1;
    } else if (ui.lastSideColStart && col >= ui.lastSideColStart) {
      left = ui.lastSideColStart;
    } else {
      left = ui.lastRailWidth + 1; right = (ui.lastSideColStart || width + 1) - 1;
    }
    if (col < left || col > right || row < top || row > bottom) return false;
    selection = { col, row, endCol: col, endRow: row, left, right, top, bottom, width, height,
      lines: lastRenderedLines.map(copyableRenderedLine), modal: ui.modal, lead: targetLeadForComposer()?.id, dragging: true };
    return true;
  }
  const s = selection;
  if (!s?.dragging) return false;
  s.endCol = Math.max(s.left, Math.min(s.right, col));
  s.endRow = Math.max(s.top, Math.min(s.bottom, row));
  if (phase === 'up') {
    s.dragging = false;
    if (s.col === s.endCol && s.row === s.endRow) {
      selection = null;
      handleMouseClick(s.col, s.row);
    } else {
      const text = currentSelectionText();
      const inComposer = !ui.modal && ui.textRows && s.row >= ui.textRows.dock;
      const intentionalDrag = !inComposer || s.endRow !== s.row || Math.abs(s.endCol - s.col) >= 2;
      if (text && text.trim() && intentionalDrag) {
        copyToTerminalClipboard(text);
        setToast('Copied selection', 'mint', 2000);
      }
    }
  }
  scheduleRender();
  return true;
}

function selectionSpans() {
  const s = selection;
  if (!s || s.modal !== ui.modal || s.lead !== targetLeadForComposer()?.id ||
      s.width !== (process.stdout.columns || 120) || s.height !== (process.stdout.rows || 36) ||
      (s.col === s.endCol && s.row === s.endRow)) return [];
  const forward = s.row < s.endRow || (s.row === s.endRow && s.col <= s.endCol);
  const first = Math.min(s.row, s.endRow), last = Math.max(s.row, s.endRow);
  const spans = [];
  for (let row = first; row <= last; row++) {
    const start = (row === first ? (forward ? s.col : s.endCol) : s.left) - 1;
    const end = row === last ? (forward ? s.endCol : s.col) : s.right;
    const line = s.lines[row - 1] || '';
    spans.push({ row, start, end, line, text: sliceCells(line, start, end) });
  }
  return spans;
}

function currentSelectionText() {
  const spans = selectionSpans();
  return spans.map((span, i) => i + 1 === spans.length ? span.text : span.text.trimEnd()).join('\n');
}

function highlightSelection(lines, width) {
  for (const {row, line, start, end, text} of selectionSpans()) {
    lines[row - 1] = sliceCells(line, 0, start) + '\x1b[7m' + text + '\x1b[27m' + sliceCells(line, end, width);
  }
}

let clipboardRead = 0;
function pasteFromClipboard() {
  const ticket = ++clipboardRead, modal = ui.modal, lead = draftLeadId;
  const field = vaultDraft?.index, capture = vaultDraft, spawnField = ui.spawnField;
  const apply = text => {
    if (ticket !== clipboardRead || ui.modal !== modal || draftLeadId !== lead ||
        field !== vaultDraft?.index || capture !== vaultDraft || spawnField !== ui.spawnField) return;
    const clean = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
    if (modal === 'vault-login' || modal === 'vault-card') {
      if (capture && !capture.saving) enterVaultText(clean);
    } else insertPaste(clean, modal ? null : lead);
  };
  const commands = [];
  if (!(process.env.SSH_TTY || process.env.SSH_CONNECTION)) {
    if (process.platform === 'darwin') commands.push(['pbpaste']);
    else if (process.platform === 'win32') commands.push(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::Write((Get-Clipboard -Raw))']);
    else {
      if (process.env.WAYLAND_DISPLAY) commands.push(['wl-paste', '--no-newline']);
      if (process.env.DISPLAY) commands.push(['xclip', '-selection', 'clipboard', '-out'], ['xsel', '--clipboard', '--output']);
    }
  }
  function readNext() {
    if (ticket !== clipboardRead) return;
    if (!commands.length) {
      const msg = (process.env.SSH_TTY || process.env.SSH_CONNECTION)
        ? 'Use Ctrl+Shift+V (or terminal Paste) to paste from this device'
        : 'Clipboard empty or unavailable — try Ctrl+Shift+V';
      setToast(msg, 'white');
      return;
    }
    const [bin, ...args] = commands.shift();
    execFile(bin, args, { timeout: 1600, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, text) => {
      if (error) readNext(); else apply(text);
    });
  }
  readNext();
}

function toggleMouseSelectMode() {
  ui.mouseSelectMode = !ui.mouseSelectMode;
  if (!SNAPSHOT_SIZE) {
    try {
      process.stdout.write(ui.mouseSelectMode ? '\x1b[?1002l\x1b[?1000l\x1b[?1006l' : '\x1b[?1002h\x1b[?1000h\x1b[?1006h');
    } catch {}
  }
  setToast(
    ui.mouseSelectMode
      ? 'Mouse select ON — drag to highlight (F2 to restore clicks)'
      : 'Mouse clicks restored',
    ui.mouseSelectMode ? 'amber' : 'mint',
    3000
  );
  scheduleRender();
}

function toggleToolTrace() {
  ui.expandToolTrace = !ui.expandToolTrace;
  mainViewMemo.key = '';
  setToast(
    ui.expandToolTrace ? 'Tool trace expanded (Ctrl+O to collapse)' : 'Tool trace collapsed',
    'white',
    2400
  );
  scheduleRender(true);
}

function cleanTraceLine(s) {
  return stripAnsi(String(s ?? '')).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function queueRowText(position, preview, statusLine, width) {
  const prefix = `Queued ${position} · `;
  const text = cleanTraceLine(preview).replace(/[\x80-\x9f]/g, '');
  const reason = cleanTraceLine(statusLine).replace(/[\x80-\x9f]/g, '');
  const available = width - cellLen(prefix) - 3;
  if (!reason || available < 6) return truncPlain(prefix + text, width);
  const previewWidth = Math.max(available - cellLen(reason), Math.min(cellLen(text), Math.floor(available / 2)));
  const fitted = truncPlain(text, previewWidth);
  return `${prefix}${fitted} · ${truncPlain(reason, available - cellLen(fitted))}`;
}

// A tool's input often repeats its name (a shell command is both, sometimes cut short in one of them): show it once.
// Only a repeat of at least 16 characters counts, so a short name such as "read" never hides an input like "readme.md".
function traceInputRepeatsName(name, input) {
  const a = String(name ?? '').replace(/\s+/g, ' ').trim().replace(/…$/, '');
  const b = String(input ?? '').replace(/\s+/g, ' ').trim().replace(/…$/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 16 && long.startsWith(short);
}

// The newest **heading** in a reasoning summary ("**Verifying the number list**"): what the lead is thinking about now.
function latestThinkingHeading(text) {
  const heads = String(text ?? '').match(/\*\*([^*\n]{2,120})\*\*/g) || [];
  return heads.length ? heads[heads.length - 1].slice(2, -2).trim() : '';
}

// The expanded Thinking section shows the newest reasoning (a live Codex summary adds a heading per step), as the tool list
// below it shows the newest calls: at most `rows` wrapped lines from the end; when earlier lines are hidden the first starts with "…".
function thinkingTailRows(rawLines, width, rows = 4) {
  const tail = [];
  let i = rawLines.length - 1;
  for (; i >= 0 && tail.length <= rows; i--) tail.unshift(...wrapWords(rawLines[i], width));
  const shown = tail.slice(-rows);
  if (shown.length && (i >= 0 || tail.length > rows)) shown[0] = truncPlain(`… ${shown[0]}`, width);
  return shown;
}

function fmtTraceDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}s`;
}

function summarizeToolTrace(msg) {
  const events = Array.isArray(msg?.toolEvents) ? msg.toolEvents.filter(Boolean) : [];
  const thinking = String(msg?.thinking || '').trim();
  let running = null;
  let doneCount = 0;
  let errCount = 0;
  let editCount = 0;
  let totalDurMs = 0;
  for (const te of events) {
    if (te.status === 'running') running = te;
    else if (te.status === 'error') errCount += 1;
    else doneCount += 1;
    if (te.kind === 'edit') editCount += 1;
    const d = Number(te.durationMs);
    if (Number.isFinite(d) && d > 0) totalDurMs += d;
  }
  return {
    events,
    thinking,
    thinkingSec: Number(msg?.thinkingSec) || (thinking ? 1 : 0),
    running,
    doneCount,
    errCount,
    editCount,
    totalDurMs,
    hasTrace: events.length > 0 || thinking.length > 0,
  };
}

function getOrderedProviders() {
  const prio = Array.isArray(ui.server?.providerPriority) ? ui.server.providerPriority : [];
  const seen = new Set();
  const out = [];
  for (const id of prio) {
    if (typeof id === 'string' && !seen.has(id) && (PROVIDER_ORDER.includes(id) || ui.server?.providers?.[id])) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of PROVIDER_ORDER) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function getParallelismCaps() {
  return { ...DEFAULT_PARALLEL_CAPS, ...(ui.server?.parallelismLevels || {}) };
}

function getLeadParallelism(lead) {
  const raw = lead?.fleetMode ?? lead?.parallelism ?? ui.server?.fleetMode;
  return resolveParallelismAlias(raw) || 'normal';
}

function getLeadFleetCustomLimit(lead) {
  if (lead && Object.prototype.hasOwnProperty.call(lead, 'fleetCustomLimit')) {
    return lead.fleetCustomLimit || null;
  }
  return lead ? null : (ui.server?.fleetCustomLimit || null);
}

// Display label for Fleet mode: Off / Native / Standard / Efficient-Fast (Eff-Fast) / Max-Ship / Twin, or <N>f when custom cap active.
function parallelismText(level, compact = false, customLimit = null) {
  const norm = resolveParallelismAlias(level) || 'normal';
  if (norm !== 'off' && norm !== 'native' && customLimit) return `${customLimit}f`;
  const label = (compact ? PARALLEL_COMPACT_LABELS[norm] : PARALLEL_LABELS[norm]) || norm;
  if (norm === 'off' || norm === 'native') return label;
  const cap = getParallelismCaps()[norm];
  if (cap === null || cap === undefined) return label;
  const shortBase = norm === 'normal' ? 'Std' : norm === 'extra' ? 'Fast' : norm === 'twin' ? 'Twin' : 'Ship';
  return compact ? `${shortBase}·${cap}` : `${label} · ${cap}`;
}

function parallelismToast(level) {
  const norm = resolveParallelismAlias(level) || 'normal';
  const cap = getParallelismCaps()[norm];
  const capNote = cap === null || cap === undefined ? 'f(x) dynamic' : `cap ${cap}`;
  if (norm === 'off') return 'Fleet → Off · no subagents or workers';
  if (norm === 'native') return "Fleet → Native · provider's own subagents only";
  if (norm === 'normal') return `Fleet → Standard (${capNote}) · everyday auto workflow + hooks`;
  if (norm === 'extra') return `Fleet → Efficient-Fast (${capNote}) · parallel fan-out across devices`;
  if (norm === 'max') return `Fleet → Max-Ship (${capNote}) · frenzy mode across all devices (high usage)`;
  if (norm === 'twin') return `Fleet → Twin (${capNote}) · a twin lead works alongside each lead and checks its answers`;
  return `Fleet → ${parallelismText(norm)}`;
}

function parseAgyEffortSuffixUi(modelId) {
  const m = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/i.exec(String(modelId || '').trim());
  return m ? { base: m[1], effort: m[2].toLowerCase() } : null;
}

function stripAgyEffortSuffixUi(modelId) {
  return parseAgyEffortSuffixUi(modelId)?.base || null;
}

function getLeadModelEntry(lead) {
  if (!lead || lead.provider === 'custom' || lead.customProviderId) return null;
  const models = getProviderModels(lead.provider);
  if (!models.length) return null;
  const stripped = lead.provider === 'antigravity' && lead.model ? stripAgyEffortSuffixUi(lead.model) : null;
  return (lead.model && models.find((m) => m.id === lead.model || m.label === lead.model || m.short === lead.model))
    || (stripped && models.find((m) => m.id === stripped))
    || models[0]
    || null;
}

function getLeadSupportedSpeedTiers(lead) {
  const m = getLeadModelEntry(lead);
  if (!Array.isArray(m?.speeds) || (lead.model && ![m.id, m.label, m.short].includes(lead.model))) return [];
  const extras = m.speeds.filter((s) => s === 'fast' || (s === 'ultrafast' && lead.provider === 'codex'));
  return extras.length > 0 ? ['standard', ...extras] : [];
}

function getLeadSpeedTier(lead) {
  const tiers = getLeadSupportedSpeedTiers(lead);
  if (!tiers.length) return 'standard';
  return tiers.includes(lead?.speedTier) ? lead.speedTier : 'standard';
}

async function setLeadSpeedTier(lead, nextTier) {
  if (!lead) return;
  const tiers = getLeadSupportedSpeedTiers(lead);
  if (!tiers.length) {
    const prov = resolveLeadProviderInfo(lead);
    setToast(`${resolveLeadModel(lead).short} (${prov.name}) has no provider fast tier`, 'amber', 3200);
    return;
  }
  const chosen = tiers.includes(nextTier) ? nextTier : 'standard';
  const note = chosen !== 'standard' ? (ui.server?.speedNotes?.[lead.provider]?.[chosen] || '') : '';
  const toastMsg = chosen === 'standard'
    ? 'Provider Tier → Standard'
    : `Tier → ${SPEED_TIER_LABELS[chosen]}${note ? ` · ${note}` : ' (extra credits/allowance)'}`;
  await patchTargetLead({ speedTier: chosen }, toastMsg);
  if (chosen !== 'standard' && note) {
    setToast(toastMsg, 'amber', 5500);
  }
}

async function setFleetSelection(value) {
  const raw = String(value ?? '').trim();
  const defMatch = /^default(?:\s+(.+))?$/i.exec(raw);
  const lead = targetLeadForComposer();
  if (defMatch) {
    const defArg = (defMatch[1] || '').trim();
    if (!defArg) {
      if (!lead) {
        setToast('Usage: /fleet default [off|native|standard|efficient-fast|max-ship|twin|12f]', 'amber', 3200);
        return;
      }
      await patchTargetLead({ fleetModePinned: false }, `${lead.name} · Fleet → Hub default (${PARALLEL_LABELS[resolveParallelismAlias(ui.server?.fleetMode) || 'normal'] || 'Standard'})`);
      return;
    }
    const defChoice = parseFleetSelection(defArg, resolveParallelismAlias(ui.server?.fleetMode) || 'normal');
    if (!defChoice) {
      setToast('Usage: /fleet default [off|native|standard|efficient-fast|max-ship|twin|12f]', 'amber', 3200);
      return;
    }
    await patchSettingsAction(defChoice, defChoice.fleetCustomLimit
      ? `Default Fleet → ${PARALLEL_LABELS[defChoice.fleetMode] || defChoice.fleetMode} · ${defChoice.fleetCustomLimit}f cap`
      : `Default Fleet → ${PARALLEL_LABELS[defChoice.fleetMode] || defChoice.fleetMode} (new leads)`);
    return;
  }
  const choice = parseFleetSelection(raw, getLeadParallelism(lead));
  if (!choice) {
    setToast('Usage: /fleet [off|native|standard|efficient-fast|max-ship|twin|12f|default <mode>]', 'amber', 3200);
    return;
  }
  if (!lead) {
    await patchSettingsAction(choice, choice.fleetCustomLimit
      ? `Default Fleet → ${PARALLEL_LABELS[choice.fleetMode] || choice.fleetMode} · ${choice.fleetCustomLimit}f cap`
      : () => parallelismToast(choice.fleetMode));
    return;
  }
  const label = PARALLEL_LABELS[choice.fleetMode] || choice.fleetMode;
  const toastMsg = choice.fleetCustomLimit
    ? `${lead.name} · Fleet → ${label} · ${choice.fleetCustomLimit}f cap`
    : `${lead.name} · ${parallelismToast(choice.fleetMode)}`;
  await patchTargetLead({ parallelism: choice.fleetMode, fleetCustomLimit: choice.fleetCustomLimit }, toastMsg);
}

async function cycleLeadParallelism(delta = 1) {
  const cur = getLeadParallelism(targetLeadForComposer());
  const next = PARALLEL_LEVELS[(PARALLEL_LEVELS.indexOf(cur) + delta + PARALLEL_LEVELS.length) % PARALLEL_LEVELS.length];
  await setFleetSelection(next);
}

let pendingTeciSize = null;

function activeReachWorker(lead) {
  return (lead?.workers || []).find((w) => w && (w.reachRouted === true || w.reach === true) && (w.status === 'running' || w.status === 'waiting-for-resources')) || null;
}

const FLEET_OFFLOAD_CAPS = Object.freeze([null, 1, 2, 4, 8, 12, 16, 24, 32]);

function currentHubFleetCap(st = ui.server) {
  const raw = st?.fleetCustomLimit;
  return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

function formatFleetCapPill(cap) {
  return cap ? `${cap}f` : 'f(x)';
}

async function stepOffloadFleetCap(delta = 1) {
  const cur = currentHubFleetCap();
  const idx = FLEET_OFFLOAD_CAPS.indexOf(cur);
  const baseIdx = idx >= 0 ? idx : (delta > 0 ? 0 : FLEET_OFFLOAD_CAPS.length);
  const nextCap = FLEET_OFFLOAD_CAPS[(baseIdx + delta + FLEET_OFFLOAD_CAPS.length) % FLEET_OFFLOAD_CAPS.length];
  const mode = resolveParallelismAlias(ui.server?.fleetMode) || 'normal';
  const targetMode = nextCap !== null && !['normal', 'extra', 'max', 'twin'].includes(mode) ? 'normal' : mode;
  await patchSettingsAction(
    { fleetMode: targetMode, fleetCustomLimit: nextCap },
    nextCap ? `Quota Saver · Fleet cap → ${nextCap}f hub-wide` : 'Quota Saver · Fleet cap → f(x) dynamic',
  );
}

function savedTeciNodesPref(st = ui.server) {
  if (typeof st?.teciNodesSaved === 'number' && Number.isFinite(st.teciNodesSaved) && st.teciNodesSaved >= 1) {
    return Math.round(st.teciNodesSaved);
  }
  if (typeof st?.teciNodes === 'number' && Number.isFinite(st.teciNodes) && st.teciNodes >= 1) {
    return Math.round(st.teciNodes);
  }
  return 8;
}

function displayedTeciSize(lead) {
  // Preserve Hero-lock fixture parity when inspecting legacy hero-lock.state.json without global teciNodes.
  if (ui.view === 'hero' && ui.server?.teciNodes === undefined && ui.server?.teciNodesSaved === undefined) {
    return lead?.agents || 8;
  }
  if (!teciApiOn()) return 0;
  if (pendingTeciSize) return pendingTeciSize.size;
  if (typeof ui.server?.teciNodes === 'number' && Number.isFinite(ui.server.teciNodes)) {
    return Math.max(0, Math.round(ui.server.teciNodes));
  }
  if (typeof ui.server?.teciNodesSaved === 'number' && Number.isFinite(ui.server.teciNodesSaved)) {
    return Math.max(1, Math.round(ui.server.teciNodesSaved));
  }
  return lead?.agents || 8;
}

async function saveTeciSize(pending) {
  try {
    let sent;
    do {
      sent = pending.size;
      try {
        await apiCall('/api/settings', 'POST', { teciNodes: sent });
      } catch (error) {
        if (pending.size === sent) throw error;
      }
    } while (pending.size !== sent);
    setToast(`TECI max → ${sent}n global (TECI nodes only)`, 'cyan', 2000);
  } catch (error) {
    setToast(`Could not save TECI max nodes: ${error.message}`, 'rose');
  } finally {
    if (pendingTeciSize === pending) pendingTeciSize = null;
    scheduleRender();
  }
}

function stepTeciSize(delta = 1, wrap = false) {
  if (!teciApiOn()) {
    const saved = savedTeciNodesPref();
    setToast(`TECI max is 0n (API OFF) — press Alt+O to turn TECI API ON (saved: ${saved}n)`, 'amber', 2600);
    return;
  }
  const current = displayedTeciSize(targetLeadForComposer()) || savedTeciNodesPref();
  const next = stepTeciNodesValue(current, delta, { wrap });
  if (current === next) return;
  if (pendingTeciSize) {
    pendingTeciSize.size = next;
    setToast(`TECI max → ${next}n global (TECI nodes only)`, 'cyan', 2000);
    scheduleRender();
    return;
  }
  const update = { size: next };
  pendingTeciSize = update;
  setToast(`TECI max → ${next}n global (TECI nodes only)`, 'cyan', 2000);
  scheduleRender();
  return saveTeciSize(update);
}

async function setTeciNodesSelection(rawValue) {
  const clean = String(rawValue || '').trim().toLowerCase();
  if (!clean) {
    const eff = displayedTeciSize(targetLeadForComposer());
    const saved = savedTeciNodesPref();
    setToast(teciApiOn()
      ? `TECI max: ${eff}n global (TECI nodes only · /teci 1n..256n or Alt+S)`
      : `TECI max: 0n (TECI API OFF · saved ${saved}n · /teci on or Alt+O)`, 'cyan', 2600);
    return;
  }
  if (clean === 'on' || clean === 'off') {
    await setOffloadMode(clean);
    return;
  }
  const parsed = parseTeciNodesSelection(clean);
  if (!parsed) {
    setToast('Usage: /teci [1n..256n|on|off]', 'amber', 2800);
    return;
  }
  if (teciApiOn()) {
    if (pendingTeciSize) {
      pendingTeciSize.size = parsed.teciNodes;
      scheduleRender();
      return;
    }
    const update = { size: parsed.teciNodes };
    pendingTeciSize = update;
    scheduleRender();
    return saveTeciSize(update);
  }
  try {
    await apiCall('/api/settings', 'POST', { teciNodes: parsed.teciNodes });
    setToast(`Saved TECI max ${parsed.teciNodes}n (currently 0n while TECI API is OFF — Alt+O to enable)`, 'amber', 2800);
  } catch (error) {
    setToast(`Could not save TECI max nodes: ${error.message}`, 'rose');
  }
}

function getSpawnVendorsForComputer(comp) {
  if (comp?.id === 'auto') {
    const choices = getAllowedWorkerComputersForLead(ui.spawnScope).flatMap(getSpawnVendorsForComputer);
    return [...new Map(choices.map(v => [v.key, v])).values()];
  }
  const isRemoteComp = Boolean(comp?.id && comp.id !== 'local');
  const isConnectComp = Boolean(comp?.isConnectComputer || (typeof comp?.id === 'string' && comp.id.startsWith('pair-')));
  const connectSupported = new Set(['claude', 'codex', 'grok']);
  const cliSet = Array.isArray(comp?.clis) && comp.clis.length > 0
    ? new Set(comp.clis.map((c) => String(c || '').toLowerCase()))
    : null;
  if (!cliSet || cliSet.has('agy') || cliSet.has('gemini') || cliSet.has('antigravity')) connectSupported.add('antigravity');
  const cliBinMap = { antigravity: 'agy', codex: 'codex', grok: 'grok', claude: 'claude' };
  const orderedProvs = getOrderedProviders().filter((id) => id !== 'teci');
  const builtIns = [];
  for (const id of orderedProvs) {
    if (isRemoteComp && id === 'ollama') continue;
    if (isConnectComp && !connectSupported.has(id)) continue;
    if (cliSet && id !== 'teci') {
      const bin = cliBinMap[id];
      if (bin && !cliSet.has(bin) && !cliSet.has(id) && !(id === 'antigravity' && cliSet.has('gemini'))) continue;
    }
    const p = ui.server?.providers?.[id] || {};
    const meta = DEFAULT_TELOGIN_META[id] || { short: id.slice(0, 4).toUpperCase(), name: id };
    builtIns.push({
      key: id,
      provider: id,
      customProviderId: null,
      label: p.name || meta.name,
      short: p.short || meta.short,
      protocol: isConnectComp ? 'ToolsEnabled Connect' : (p.protocol || ''),
      models: getProviderModels(id),
      isCustom: false,
      customKind: null,
    });
  }
  const baseList = builtIns.length > 0 ? builtIns : orderedProvs
    .filter((id) => !isRemoteComp || (id !== 'teci' && id !== 'ollama' && (!isConnectComp || connectSupported.has(id))))
    .map((id) => {
      const p = ui.server?.providers?.[id] || {};
      const meta = DEFAULT_TELOGIN_META[id] || { short: id.slice(0, 4).toUpperCase(), name: id };
      return { key: id, provider: id, customProviderId: null, label: p.name || meta.name, short: p.short || meta.short, protocol: isConnectComp ? 'ToolsEnabled Connect' : (p.protocol || ''), models: getProviderModels(id), isCustom: false, customKind: null };
    });
  const customs = isRemoteComp ? [] : getCustomProviders()
    .filter((cp) => cp && cp.enabled !== false)
    .map((cp) => {
      const mList = Array.isArray(cp.models) && cp.models.length > 0
        ? cp.models.map((m) => (typeof m === 'string' ? { id: m, label: m, short: truncPlain(m, 14), efforts: ['low', 'medium', 'high'] } : m))
        : [{ id: cp.model || cp.command || cp.id, label: cp.model || cp.command || cp.label, short: truncPlain(cp.model || cp.command || cp.label, 14), efforts: ['low', 'medium', 'high'] }];
      return {
        key: `custom:${cp.id}`,
        provider: 'custom',
        customProviderId: cp.id,
        label: cp.label || cp.id,
        short: cp.kind === 'custom-cli' ? `CLI:${truncPlain(cp.label || cp.command, 8)}` : `API:${truncPlain(cp.label || cp.model, 8)}`,
        protocol: cp.kind === 'custom-cli' ? `${cp.command || 'cli'} (local)` : `${cp.protocol || 'openai'} · ${(cp.baseUrl || '').replace(/^https?:\/\//, '')}`,
        models: mList,
        isCustom: true,
        customKind: cp.kind || 'api-key',
      };
    });
  const teChoices = getTeChoicesForComputer(isRemoteComp);
  const teVendor = teChoices.length > 0 ? [{
    key: 'te',
    provider: 'te',
    customProviderId: null,
    label: ui.server?.te?.label || 'TE',
    short: 'TE',
    protocol: 'ToolsEnabled',
    models: teChoices.map((c) => c.id === 'orch'
      ? {
          id: 'orch',
          label: c.available === false ? `${c.label} (${c.unavailableReason || 'Add a ToolsEnabled API key (/accounts) or sign in to a CLI'})` : `${c.label} · manages the lead for you`,
          short: c.label,
          efforts: Array.isArray(c.efforts) ? c.efforts : ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          defaultEffort: c.defaultEffort || 'auto',
        }
      : {
          id: c.model || 'teci-preview',
          label: `${c.label} · hosted API · ${c.apiOn ? 'on' : 'off'}`,
          short: c.label,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        }),
    isCustom: false,
    customKind: null,
  }] : [];
  return [...baseList, ...teVendor, ...customs];
}

function getAllModelPickerItems(lead = activeLead()) {
  const curProv = lead?.provider || 'antigravity';
  const curCustomId = lead?.customProviderId || null;
  const curIsTeOrch = lead?.te?.kind === 'orch';
  const curModel = resolveLeadModel(lead);
  const isRemoteLead = Boolean(lead?.computerId && lead.computerId !== 'local');
  const provSeq = getOrderedProviders().filter((id) => id !== 'teci');
  const items = [];
  const groups = [];

  for (const provId of provSeq) {
    const p = ui.server?.providers?.[provId] || {};
    const meta = DEFAULT_TELOGIN_META[provId] || { short: provId.slice(0, 4).toUpperCase(), name: provId };
    const startIdx = items.length;
    const gIdx = groups.length;
    groups.push({ key: provId, provider: provId, short: p.short || meta.short, name: p.name || meta.name, startIdx });
    for (const m of getProviderModels(provId)) {
      const isCurrent = !curIsTeOrch && !curCustomId && curProv === provId && (m.id === curModel.id || m.label === curModel.label);
      items.push({
        key: `${provId}::${m.id}`,
        provider: provId,
        providerName: p.name || meta.name,
        providerShort: p.short || meta.short,
        customProviderId: null,
        customKind: null,
        modelId: m.id,
        label: m.label,
        short: m.short || m.label,
        efforts: getModelEfforts(m),
        groupIdx: gIdx,
        isCurrent,
      });
    }
  }

  const teChoices = getTeChoicesForComputer(isRemoteLead);
  if (teChoices.length > 0) {
    const startIdx = items.length;
    const gIdx = groups.length;
    groups.push({ key: 'te', provider: 'te', short: 'TE', name: ui.server?.te?.label || 'TE', startIdx });
    for (const c of teChoices) {
      if (c.id === 'orch') {
        items.push({
          key: 'te::orch',
          provider: 'te',
          providerName: 'TE',
          providerShort: 'TE',
          customProviderId: null,
          customKind: null,
          modelId: 'orch',
          label: c.available === false ? `${c.label} (${c.unavailableReason || 'Add a ToolsEnabled API key (/accounts) or sign in to a CLI'})` : `${c.label} · manages the lead for you`,
          short: c.label,
          efforts: Array.isArray(c.efforts) ? c.efforts : ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          groupIdx: gIdx,
          isCurrent: curIsTeOrch,
        });
      } else {
        items.push({
          key: `te::${c.model || 'teci-preview'}`,
          provider: 'te',
          providerName: 'TE',
          providerShort: 'TE',
          customProviderId: null,
          customKind: null,
          modelId: c.model || 'teci-preview',
          label: `${c.label} · hosted API · ${c.apiOn ? 'on' : 'off'}`,
          short: c.label,
          efforts: ['low', 'medium', 'high'],
          groupIdx: gIdx,
          isCurrent: !curIsTeOrch && !curCustomId && curProv === 'teci',
        });
      }
    }
  }

  const customs = getCustomProviders().filter((cp) => cp && cp.enabled !== false);
  if (customs.length > 0) {
    const startIdx = items.length;
    const gIdx = groups.length;
    groups.push({ key: 'custom', provider: 'custom', short: 'Custom', name: 'Custom APIs & CLIs', startIdx });
    for (const cp of customs) {
      const mId = cp.model || cp.command || cp.id;
      const isCurrent = curCustomId === cp.id;
      items.push({
        key: `custom::${cp.id}`,
        provider: 'custom',
        providerName: cp.label || cp.id,
        providerShort: cp.kind === 'custom-cli' ? 'CLI' : 'API',
        customProviderId: cp.id,
        customKind: cp.kind || 'api-key',
        modelId: mId,
        label: `${cp.label || cp.id} · ${mId}`,
        short: truncPlain(cp.model || cp.label || cp.id, 12),
        efforts: ['low', 'medium', 'high'],
        groupIdx: gIdx,
        isCurrent,
      });
    }
  }

  return { items, groups };
}

function resolveLeadModel(lead) {
  if (lead?.provider === 'custom' || lead?.customProviderId) {
    const cp = getCustomProviders().find((c) => c.id === lead.customProviderId);
    const id = lead?.model || cp?.model || cp?.command || 'custom';
    const lbl = lead?.modelLabel || cp?.model || cp?.label || id;
    return {
      id,
      label: lbl,
      short: lead?.modelShort || truncPlain(cp?.model || cp?.label || id, 12),
    };
  }
  const provId = lead?.provider || 'antigravity';
  const models = getProviderModels(provId);
  const stripped = ui.view !== 'hero' && provId === 'antigravity' && lead?.model ? stripAgyEffortSuffixUi(lead.model) : null;
  const byId = lead?.model
    ? (models.find((m) => m.id === lead.model || m.label === lead.model) || (stripped ? models.find((m) => m.id === stripped) : null))
    : null;
  const chosen = byId || models[0];
  const rawId = lead?.model || chosen?.id || provId;
  const rawLabel = lead?.modelLabel || chosen?.label || lead?.model || ui.server?.providers?.[provId]?.model || provId;
  const rawShort = lead?.modelShort || chosen?.short || chosen?.label || provId;
  if (ui.view !== 'hero' && lead?.te?.kind === 'orch') {
    return {
      id: 'orch',
      label: `TE Orch · ${rawLabel}`,
      short: `TE Orch · ${rawShort}`,
    };
  }
  const isTeciPreview = ui.view !== 'hero' && provId === 'teci' && (rawId === 'teci-preview' || chosen?.id === 'teci-preview');
  return {
    id: rawId,
    label: isTeciPreview && rawLabel === 'TECI' ? 'TECI 1' : rawLabel,
    short: isTeciPreview && rawShort === 'TECI' ? 'TECI 1' : rawShort,
  };
}

const SPAWN_FIELDS = ['workspace', 'computer', 'vendor', 'model', 'effort', 'account', 'name', 'folder', 'mode'];

// Workspaces a new lead can join here. A workspace TECI manages opens in TECI instead.
function spawnWorkspaceChoices() {
  return getWorkspacesList().filter(ws => ws?.id && ws.managedBy !== 'tesi');
}

// The form has a Workspace row only when there are named workspaces to choose from.
function spawnFields(accounts) {
  return SPAWN_FIELDS.filter(field => (field !== 'folder' || ui.spawnScope?.computerId !== 'auto')
    && (field !== 'workspace' || spawnWorkspaceChoices().length)
    && (field !== 'account' || accounts.length || ui.spawnAccountId));
}

// Point the new-lead form at another workspace: the given (or primary, or first) computer that can run a lead
// there, and that computer's first folder in the workspace.
function chooseSpawnWorkspace(ws) {
  ui.spawnUserPickedComputer = false;
  const before = getAllowedDispatchWorkerComputersForLead(ui.spawnScope);
  const prior = before.length ? before[((ui.spawnComputerIdx % before.length) + before.length) % before.length]?.id : null;
  const comps = getAllowedDispatchWorkerComputersForLead({workspaceId: ws?.id});
  const baseId = comps.find(c => c.id === prior)?.id || comps.find(c => c.id === (ws?.computerId || 'local'))?.id || comps[0]?.id;
  const chosenId = defaultLeadComputerId(ui.server, ws?.id, comps, baseId);
  const comp = comps.find(c => c.id === chosenId) || comps[0];
  ui.spawnWorkspace = workspaceFolders(ws).find(f => f.computerId === comp?.id)?.path || comp?.folder || '';
  ui.spawnScope = {workspaceId: ws?.id, computerId: comp?.id, workspace: ui.spawnWorkspace};
  ui.spawnComputerIdx = Math.max(0, comps.indexOf(comp));
  if (ws?.id) refreshSpawnConnectDevices(ws.id);
  if (comp?.id !== prior) {
    ui.spawnProviderIdx = 0;
    ui.spawnModelIdx = 0;
  }
}

// ←/→ on the Workspace row.
function stepSpawnWorkspace(d) {
  const choices = spawnWorkspaceChoices();
  if (!choices.length) return;
  const at = choices.findIndex(w => w.id === ui.spawnScope?.workspaceId);
  chooseSpawnWorkspace(choices[at < 0 ? (d > 0 ? 0 : choices.length - 1) : (at + d + choices.length) % choices.length]);
}

// Connect computers as the hub last reported them ({id, name, status}), for the new-lead form's workspace note.
const spawnConnectDevices = new Map();

function refreshSpawnConnectDevices(workspaceId) {
  apiCall(workspaceId ? '/api/connected-computers?workspaceId=' + encodeURIComponent(workspaceId) : '/api/connected-computers').then(data => {
    if (!Array.isArray(data?.devices)) return;
    const before = getAllowedDispatchWorkerComputersForLead(ui.spawnScope);
    const priorId = before.length ? before[((ui.spawnComputerIdx % before.length) + before.length) % before.length]?.id : null;
    for (const device of data.devices) if (device?.id) spawnConnectDevices.set(device.id, device);
    if (ui.modal === 'spawn') {
      const after = getAllowedDispatchWorkerComputersForLead(ui.spawnScope);
      const ws = workspaceForLead(getWorkspacesList(), ui.spawnScope);
      if (!ui.spawnUserPickedComputer && after.length) {
        const chosenId = defaultLeadComputerId(ui.server, ui.spawnScope?.workspaceId, after, priorId || ws?.computerId || 'local');
        const nextIdx = after.findIndex(c => c.id === chosenId);
        if (nextIdx >= 0) {
          const chosen = after[nextIdx];
          ui.spawnComputerIdx = nextIdx;
          if (chosen.id !== priorId) {
            ui.spawnWorkspace = workspaceFolders(ws).find(f => f.computerId === chosen.id)?.path || chosen.folder || '';
            ui.spawnScope = { ...ui.spawnScope, computerId: chosen.id, workspace: ui.spawnWorkspace };
          }
        }
      } else if (priorId) {
        const nextIdx = after.findIndex(c => c.id === priorId);
        if (nextIdx >= 0) ui.spawnComputerIdx = nextIdx;
      } else if (after.length > 0 && !before.length) {
        ui.spawnComputerIdx = 0;
        ui.spawnWorkspace = workspaceFolders(ws).find(f => f.computerId === after[0].id)?.path || after[0].folder || '';
        ui.spawnScope = { ...ui.spawnScope, computerId: after[0].id, workspace: ui.spawnWorkspace };
        ui.spawnField = 'workspace';
      }
      scheduleRender();
    }
  }).catch(() => {});
}

// Workspace computers that cannot host a new lead, and why (viewer, Connect workers, unavailable).
function spawnOtherComputers(workspaceId, leadComps) {
  const ws = workspaceForLead(getWorkspacesList(), {workspaceId});
  const fleet = ui.server?.fleet?.computers || [];
  return workspaceOtherComputers(ws, leadComps, id => {
    const peer = fleet.find(c => c?.connectedPairId === id);
    return {
      ...getComputersList().find(c => c.id === id),
      ...peer,
      name: computerDisplayName(id),
      ...spawnConnectDevices.get(id),
    };
  });
}

// One row of choices that scrolls to keep the active one in view.
function spawnPillWindow(arr, activeI, budget, getPlain, renderActive, renderIdle) {
  const pillW = (item) => cellLen(getPlain(item)) + 2;
  let wStart = 0;
  let wEnd = arr.length;
  const totW = arr.reduce((acc, it, idx) => acc + pillW(it) + (idx ? 1 : 0), 0);
  if (totW > budget) {
    wStart = activeI;
    wEnd = activeI + 1;
    let used = pillW(arr[activeI]);
    while (wStart > 0 || wEnd < arr.length) {
      let grew = false;
      if (wEnd < arr.length && used + 1 + pillW(arr[wEnd]) <= budget - 4) {
        used += 1 + pillW(arr[wEnd]);
        wEnd += 1;
        grew = true;
      }
      if (wStart > 0 && used + 1 + pillW(arr[wStart - 1]) <= budget - 4) {
        used += 1 + pillW(arr[wStart - 1]);
        wStart -= 1;
        grew = true;
      }
      if (!grew) break;
    }
  }
  const pre = wStart > 0 ? `${RD.muted}‹ ` : '';
  const post = wEnd < arr.length ? `${RD.muted} ›` : '';
  const mid = arr.slice(wStart, wEnd).map((it, idx) => ((wStart + idx) === activeI ? renderActive(it) : renderIdle(it))).join(' ');
  return `${pre}${mid}${post}`;
}

function spawnWorkspaceRow(innerW, rowLead, choices) {
  const at = Math.max(0, choices.findIndex(w => w.id === ui.spawnScope?.workspaceId));
  return choices.length ? `${rowLead('workspace', 'Workspace:')}${spawnPillWindow(
    choices, at, Math.max(20, innerW - 21),
    (w) => `◇ ${w.name || w.id}`,
    (w) => `${C.bgLit}${C.white}${BOLD} ◇ ${w.name || w.id} ${RST}`,
    (w) => `${C.bgPillLo}${RD.muted} ${w.name || w.id} ${RST}`
  )} ${RD.muted}(←/→)` : '';
}

// Keep other workspace computers in the Computer field without adding keyboard targets.
function spawnComputerRows(innerW, prefix, leadChoices, comps) {
  const indent = ' '.repeat(cellLen(prefix));
  const rows = [prefix + leadChoices];
  const others = spawnOtherComputers(ui.spawnScope?.workspaceId, comps);
  const visible = others.length > 3 ? [...others.slice(0, 2), {name: `+${others.length - 2} more`}] : others;
  for (const {name, role} of visible) {
    const suffix = role ? ` (${role})` : '';
    const label = truncPlain(name, innerW - indent.length - cellLen(suffix)) + suffix;
    const chip = `${RD.muted}${label}`;
    const last = rows.length - 1;
    if (cellLen(rows[last]) + 3 + cellLen(label) <= innerW) rows[last] += `   ${chip}`;
    else rows.push(indent + chip);
  }
  return rows;
}

function openSpawnModal(workspace = null, name = '', pinSide = false, workspaceId = activeLead()?.workspaceId || ui.server?.defaultWorkspaceId, computerId = activeLead()?.computerId) {
  ui.modal = 'spawn';
  ui.spawnAccountId = '';
  ui.spawnUserPickedComputer = workspace != null && Boolean(computerId);
  const leads = ui.server?.leads || [];
  const usedNames = new Set(leads.map(lead => String(lead.name).toLowerCase()));
  let number = leads.length + 1;
  while (usedNames.has('agent' + number)) number++;
  ui.spawnName = name || 'Agent' + number;
  ui.spawnNameSelected = !name;
  ui.spawnWorkspace = workspace ?? activeLead()?.workspace ?? '';
  const ws = workspaceForLead(getWorkspacesList(), {workspaceId});
  if (workspace == null && activeLead()?.workspaceId !== workspaceId) ui.spawnWorkspace = '';
  const initialComps = getAllowedDispatchWorkerComputersForLead({workspaceId, computerId, workspace: ui.spawnWorkspace});
  const initialChosenId = ui.spawnUserPickedComputer && initialComps.some(c => c.id === computerId) ? computerId : defaultLeadComputerId(ui.server, workspaceId, initialComps, computerId);
  const initialComp = initialComps.find(c => c.id === initialChosenId) || initialComps[0] || null;
  if (initialComp?.id && initialComp.id !== computerId && workspace == null) ui.spawnWorkspace = '';
  ui.spawnWorkspace ||= workspaceFolders(ws).find(f => f.computerId === (initialComp?.id || computerId))?.path || initialComp?.folder || '';
  ui.spawnScope = {workspaceId, computerId: initialComp?.id || computerId, workspace: ui.spawnWorkspace};
  ui.spawnComputerIdx = Math.max(0, initialComps.findIndex(c => c.id === (initialComp?.id || computerId)));
  const choices = spawnWorkspaceChoices();
  if (choices.length && !choices.some(w => w.id === workspaceId)) chooseSpawnWorkspace(choices[0]);
  ui.spawnField = getAllowedDispatchWorkerComputersForLead(ui.spawnScope).length ? 'name' : 'workspace';
  if (ui.spawnScope.workspaceId) refreshSpawnConnectDevices(ui.spawnScope.workspaceId);
  ui.spawnModelIdx = 0;
  ui.spawnEffortIdx = 2;
  ui.spawnMode = 'ACT';
  ui.spawnPinSide = Boolean(pinSide);
  scheduleRender();
}

function editSpawnName(text, action) {
  if (ui.spawnNameSelected || action === 'clear') ui.spawnName = '';
  else if (action === 'backspace') ui.spawnName = ui.spawnName.slice(0, previousCharacter(ui.spawnName, ui.spawnName.length));
  ui.spawnNameSelected = false;
  ui.spawnName += text;
}

function openModelModal(explicitLead = null) {
  const lead = explicitLead || activeLead();
  if (!lead) {
    setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
    return;
  }
  const { items } = getAllModelPickerItems(lead);
  const idx = items.findIndex((it) => it.isCurrent);
  ui.modal = 'model';
  ui.modalIdx = Math.max(0, idx);
  ui.modalQuery = '';
  scheduleRender();
}

function openPaletteModal() {
  ui.modal = 'palette';
  ui.modalIdx = 0;
  ui.modalQuery = '';
  scheduleRender();
}

function openBoardModal() {
  ui.modal = 'board';
  ui.modalIdx = 0;
  ui.modalQuery = '';
  scheduleRender();
}

function formatShortAge(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 14) return `${days}d ago`;
  const d = new Date(ms);
  return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}`;
}

function shortProviderCode(provider, customLabel = '') {
  const map = { antigravity: 'AGY', claude: 'CLD', codex: 'CDX', grok: 'GRK', ollama: 'LOC', teci: 'TECI' };
  if (map[provider]) return map[provider];
  if (provider === 'custom') return String(customLabel || 'CUST').trim().slice(0, 4).toUpperCase() || 'CUST';
  return String(provider || 'AGY').slice(0, 4).toUpperCase();
}

function filterArchivedChatsList(items, query) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  const tokens = q.split(/\s+/).filter(Boolean);
  return list.filter((c) => {
    const hay = [
      c.id, c.title, c.name, c.provider, c.providerLabel, c.customProviderLabel,
      c.model, c.modelLabel, c.modelShort, c.effort,
      c.workspaceId, c.workspaceName, c.workspace, c.branch,
      c.computerId, c.computerName, c.preview, c.lastUserPreview,
    ].filter(Boolean).join(' ').toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

async function fetchArchivedChats() {
  ui.archivedChatsLoading = true;
  ui.archivedChatsError = null;
  try {
    const data = await apiCall('/api/archived-leads');
    ui.archivedChats = Array.isArray(data?.chats) ? data.chats : [];
    ui.archivedChatsLoading = false;
    scheduleRender();
    return ui.archivedChats;
  } catch (err) {
    ui.archivedChatsLoading = false;
    ui.archivedChatsError = err.message || 'Could not load archived chats';
    scheduleRender();
    return [];
  }
}

async function openResumeModal(initialQuery = '') {
  ui.modal = 'resume';
  ui.modalIdx = 0;
  ui.modalQuery = String(initialQuery || '');
  ui.archivedChatsLoading = true;
  ui.archivedChatsError = null;
  scheduleRender();
  await fetchArchivedChats();
}

async function resumeArchivedChatAction(chat, { pinToSide = false } = {}) {
  if (!chat?.id) return;
  try {
    const data = await apiCall(`/api/archived-leads/${chat.id}/resume`, 'POST', {
      pinToSide: Boolean(pinToSide),
    });
    ui.modal = null;
    ui.modalQuery = '';
    ui.archivedChats = (ui.archivedChats || []).filter((c) => c.id !== chat.id);
    const resumed = data?.lead;
    if (pinToSide) {
      ui.showSideChats = true;
      if (!data?.state && resumed?.id && ui.server) {
        ui.server.sideLeadIds = [resumed.id];
        ui.server.sideChatsExplicit = true;
      }
    } else {
      if (!data?.state && resumed?.id && ui.server) {
        ui.server.activeLeadId = resumed.id;
      }
      ui.view = 'leads';
      ui.composerTarget = 'main';
      ui.histIdx = -1;
      ui.histDraftBackup = '';
      ui.scrollOffset = 0;
      ui.selectedDiffIdx = 0;
      ui.selectedWorkerIdx = 0;
    }
    mainViewMemo.key = '';
    const title = resumed?.name || chat.title || chat.name || chat.id;
    const modelStr = resumed?.modelShort || resumed?.modelLabel || chat.modelShort || chat.modelLabel || chat.model || '';
    const wsStr = chat.workspaceName || workspaceBasename(resumed?.workspace || chat.workspace || '') || 'Workspace';
    const compStr = resumed?.computerName || chat.computerName || 'This computer';
    const where = pinToSide ? ' in Side Chat' : '';
    setToast(`Resumed "${title}"${where} · ${modelStr} · ${wsStr} (${compStr})`, 'mint', 3400);
    scheduleRender(true);
  } catch (err) {
    setToast(`Resume failed: ${err.message}`, 'rose', 3200);
  }
}

async function handleResumeCommand(rest) {
  let pinToSide = false;
  const parts = [];
  for (const tok of rest || []) {
    if (tok === '--side' || tok === '-s') pinToSide = true;
    else parts.push(tok);
  }
  const query = parts.join(' ').trim();
  if (!query) {
    await openResumeModal('');
    return;
  }
  const chats = await fetchArchivedChats();
  const qLow = query.toLowerCase();
  const exact = chats.find((c) => String(c.id || '').toLowerCase() === qLow || String(c.title || c.name || '').toLowerCase() === qLow);
  if (exact) {
    await resumeArchivedChatAction(exact, { pinToSide });
    return;
  }
  const matches = filterArchivedChatsList(chats, query);
  if (matches.length === 1) {
    await resumeArchivedChatAction(matches[0], { pinToSide });
    return;
  }
  if (matches.length > 1) {
    ui.modal = 'resume';
    ui.modalIdx = 0;
    ui.modalQuery = query;
    setToast(`${matches.length} old chats match "${query}" — pick one`, 'cyan', 2600);
    scheduleRender();
    return;
  }
  const activeMatches = orderedLeadsForNav().filter((l) =>
    String(l.id || '').toLowerCase() === qLow || String(l.name || '').toLowerCase().includes(qLow)
  );
  if (activeMatches.length === 1) {
    const active = activeMatches[0];
    if (pinToSide) await pinLeadToSide(active, { restoreMainId: ui.prevMainLeadId });
    else await selectLead(active);
    setToast(`Switched to active chat "${active.name}"`, 'cyan', 2400);
    return;
  }
  ui.modal = 'resume';
  ui.modalIdx = 0;
  ui.modalQuery = query;
  setToast(`No old chat matching "${query}"`, 'amber', 2600);
  scheduleRender();
}

function filterModelPickerItems(items, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return items;
  const tokens = q.split(/\s+/).filter(Boolean);
  return items.filter((it) => {
    const hay = `${it.label || ''} ${it.short || ''} ${it.modelId || ''} ${it.provider || ''} ${it.providerShort || ''} ${it.providerName || ''}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

// Every keyboard shortcut, grouped for the Help menu (F1). Keys stay within 17 cells and actions
// within 30 so the two-column layout never cuts one off. `query` keeps the rows whose keys, action
// or section name contain every typed word.
function helpRows(query = '') {
  const sections = [
    ['CHAT', [
      ['Enter', 'Send (busy: steer or queue)'],
      ['Alt+Q', 'Busy Enter: steer ⇄ queue'],
      ['Shift+Tab', 'Ask ⇄ Work mode'],
      ['Ctrl+C', 'Stop the running turn', 'rose'],
      ['Esc', 'Stop turn · close menu', 'rose'],
      ['↑ / ↓', 'History · edit queued message'],
      ['Alt+↑ / Alt+↓', 'Effort up / down'],
      ['Alt+← / Alt+→', 'Fleet mode'],
      ['/', 'Slash commands'],
      ['Ctrl+V', 'Paste'],
      ['Ctrl+U / Ctrl+W', 'Clear draft / delete word'],
      ['Ctrl+A / Ctrl+E', 'Start / end of draft'],
    ]],
    ['LEADS & PANES', [
      ['Shift+↑ / Shift+↓', 'Previous / next lead'],
      ['Alt+[ / Alt+]', 'Previous / next lead'],
      ['Shift+← / Shift+→', 'Walk tabs and side chat'],
      ['Tab', 'Side chat: open · focus'],
      ['Alt+W', 'Composer: Main ⇄ Side'],
      ['Alt+N', 'New lead'],
      ['Alt+F', 'Fork lead'],
      ['Alt+M', 'Switch model'],
      ['Alt+X', 'Close lead', 'amber'],
      ['Alt+P', 'Pin / unpin side chat'],
      ['Alt+V or Ctrl+\\', 'Show / hide side chat'],
      ['Ctrl+B or Alt+L', 'Show / hide sidebar'],
    ]],
    ['VIEWS', [
      ['Alt+1 … Alt+6', 'Open tab 1–6 (Leads … Hero)'],
      ['Alt+H', 'Hero screen (Esc returns)'],
      ['PgUp / PgDn', 'Scroll the view'],
      ['End', 'Jump to newest output'],
      ['Ctrl+O', 'Tool & thinking trace'],
      ['Ctrl+L', 'Redraw the screen'],
    ]],
    ['MENUS', [
      ['Ctrl+P', 'Command palette'],
      ['Alt+A', 'Accounts & API key'],
      ['Alt+,', 'Settings'],
      ['F1 or Alt+?', 'This help'],
      ['↑↓ PgUp PgDn', 'Move in any menu'],
      ['Home / End', 'First / last row'],
      ['Esc', 'Close (clears a filter first)'],
    ]],
    ['COPY & SELECT', [
      ['Ctrl+Shift+C', 'Copy selection'],
      ['Alt+C', 'Copy last reply'],
      ['F2', 'Mouse-select mode'],
      ['/messages', 'Pick a message to copy'],
    ]],
    ['ENGINE & QUOTA SAVER', [
      ['Alt+E', 'Preview ⇄ Live CLI'],
      ['Alt+O', 'Quota Saver, Fleet cap (f) & TECI API'],
      ['Alt+S', 'TECI scheduler concurrency cap (n)'],
      ['Alt+T', 't(x) Quota Saver preset'],
      ['Alt+R', 't(x) risk context'],
      ['Alt+K', 'Fill inline TEVault card'],
      ...(hostedWorkerEnabled() ? [['Alt+D', 'Dispatch hosted worker']] : []),
    ]],
    ['OFFLOAD TAB · EMPTY COMPOSER', [
      ['↑ / ↓', 'Cycle t(x) preset'],
      ['f', 'Cycle hub Fleet cap (f(x) / #f)'],
      ['n', 'Step TECI scheduler cap (n)'],
      ['o', 'Toggle TECI API on / off'],
    ]],
    ['WORKERS TAB · EMPTY COMPOSER', [
      ['↑ / ↓', 'Select worker'],
      ['c', 'Cycle target computer'],
      ['d', 'Dispatch worker'],
      ['s', 'Stop selected worker'],
    ]],
    ['DIFFS TAB · EMPTY COMPOSER', [
      ['↑ / ↓', 'Select file'],
      ['y', 'Copy diff'],
      ['w', 'Create worktree'],
      ['p', 'Stage & prepare PR'],
    ]],
    ['OFFLOAD TAB · EMPTY COMPOSER', [
      ['↑ / ↓', 'Cycle t(x) preset'],
    ]],
    ['SYSTEM TAB · EMPTY COMPOSER', [
      ['w / d / c', 'Doctor wake/diagnose/clear'],
      ['a / p', 'Auto-heal / pause Doctor'],
      ['l', 'Launch limits'],
      ['[ / ]', 'Scope: workspace / computer'],
      ['r', 'Refresh computers'],
      ['b', 'Shared board'],
      ['j / k', 'Scroll'],
      ['g / G', 'Top / bottom'],
    ]],
    ['EXIT', [
      ['/quit', 'Exit TEHarness', 'rose'],
      ['Ctrl+Esc', 'Exit at once', 'rose'],
      ['Ctrl+Z', 'Suspend (fg returns)'],
    ]],
  ];
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  for (const [head, entries] of sections) {
    const kept = tokens.length
      ? entries.filter(([keys, desc]) => tokens.every((tok) => `${keys} ${desc} ${head}`.toLowerCase().includes(tok)))
      : entries;
    if (!kept.length) continue;
    if (rows.length && !tokens.length) rows.push({});
    rows.push({ head });
    for (const [keys, desc, tone] of kept) rows.push({ keys, desc, tone });
  }
  return rows;
}

// A palette label is "Name (/command · Shortcut)": the name is listed left, its keys in a right column.
function splitPaletteLabel(label) {
  const m = /^(.*\S)\s+\(([^()]*)\)$/.exec(String(label || ''));
  return m ? { name: m[1], keys: m[2] } : { name: String(label || ''), keys: '' };
}

function filterPaletteItems(items, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return items;
  const tokens = q.split(/\s+/).filter(Boolean);
  return items.filter((it) => {
    const hay = String(it.label || '').toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

async function toggleDoctorPolicyField(field) {
  const doc = ui.server?.doctor || {};
  const cur = field === 'enabled' ? (doc.enabled !== false) : (doc.autoHeal !== false);
  const next = !cur;
  try {
    await apiCall('/api/doctor/policy', 'POST', { [field]: next });
    const msg = field === 'enabled'
      ? (next ? 'Autonomous Doctor RESUMED' : 'Autonomous Doctor PAUSED')
      : (next ? 'Doctor Safe Auto-Heal ON' : 'Doctor Safe Auto-Heal OFF');
    setToast(msg, next ? 'mint' : 'amber', 2400);
  } catch (e) {
    setToast(`Doctor policy update failed: ${e.message}`, 'rose', 2800);
  }
}

function copyActiveDiffAction() {
  const lead = activeLead();
  const diffs = lead?.diffs || [];
  if (!diffs.length) {
    setToast('No diff file to copy on this lead', 'amber', 2200);
    return;
  }
  const activeDiff = diffs[Math.min(Math.max(0, ui.selectedDiffIdx), diffs.length - 1)];
  const hunkText = String(activeDiff.hunk || '').trim();
  if (!hunkText) {
    setToast(`No diff hunk content for ${activeDiff.file}`, 'amber', 2200);
    return;
  }
  const payload = `--- a/${activeDiff.file}\n+++ b/${activeDiff.file}\n${hunkText}`;
  copyToTerminalClipboard(payload);
  setToast(`Copied diff for ${activeDiff.file}`, 'mint', 2600);
}

async function createWorktreeAction() {
  const lead = activeLead();
  if (!lead) {
    setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
    return;
  }
  try {
    const data = await apiCall(`/api/leads/${lead.id}/worktree`, 'POST', {});
    setToast(
      data.branch ? `Worktree ready → ${data.branch}` : `Worktree ready for ${lead.name}`,
      'mint',
      2800
    );
  } catch (e) {
    setToast(`Worktree: ${e.message}`, 'amber', 3200);
  }
}

async function stagePrAction() {
  const lead = activeLead();
  if (!lead) {
    setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
    return;
  }
  try {
    const data = await apiCall(`/api/leads/${lead.id}/pr`, 'POST', {});
    setToast(data.summary || `Staged on ${lead.branch} — ready to push & open PR`, 'mint', 3200);
  } catch (e) {
    setToast(`Stage PR: ${e.message}`, 'amber', 3200);
  }
}

async function selectLeadTarget(lead, item) {
  if (!lead || !item) return;
  const vendorChanged = (item.provider !== lead.provider) || ((item.customProviderId || null) !== (lead.customProviderId || null));
  const payload = {
    provider: item.provider,
    workspaceId: lead.workspaceId,
    model: item.modelId,
    ...(item.inferredEffort ? { effort: item.inferredEffort } : {}),
    ...(item.customProviderId ? { customProviderId: item.customProviderId } : { customProviderId: null }),
  };
  try {
    await apiCall(`/api/leads/${lead.id}`, 'PATCH', payload);
    if (vendorChanged) {
      setToast(`Switched → ${item.providerName} · ${item.short} (context handed off)`, 'white', 2800);
    } else {
      setToast(`Model → ${item.label} (${lead.name})`, 'cyan', 2600);
    }
  } catch (e) {
    setToast(`Switch model failed: ${e.message}`, 'rose');
  }
}

async function selectLeadModel(lead, modelObj) {
  if (!lead || !modelObj) return;
  return selectLeadTarget(lead, {
    provider: lead.provider || 'antigravity',
    providerName: resolveLeadProviderInfo(lead).name,
    customProviderId: lead.customProviderId || null,
    modelId: modelObj.id,
    label: modelObj.label,
    short: modelObj.short || modelObj.label,
  });
}

const SIDE_CHAT_CHANGED = 'Side chat changed · Tab to switch chats';
function targetLeadForComposer() {
  if (ui.composerTarget !== 'main') {
    const sLead = sideLeads()[0];
    // A peer can remove or replace the pin while this draft still belongs to it.
    return sLead?.id === ui.composerTarget ? sLead : null;
  }
  return activeLead();
}

const savedDrafts = new Map();
let draftLeadId = null;
function syncComposerDraft() {
  const leadId = targetLeadForComposer()?.id;
  if (!leadId || leadId === draftLeadId) return;
  if (ui.editingQueue && ui.editingQueue.leadId !== leadId) {
    cancelEditingQueuedMessage({ announce: false });
  }
  if (draftLeadId !== null) {
    if (ui.draft) savedDrafts.set(draftLeadId, { text: ui.draft, cursor: ui.cursor });
    const saved = savedDrafts.get(leadId);
    ui.draft = saved?.text || '';
    ui.cursor = saved?.cursor || 0;
    savedDrafts.delete(leadId);
    ui.histIdx = -1;
    ui.histDraftBackup = '';
    ui.slashIdx = 0;
  }
  draftLeadId = leadId;
}

function sideLeads({ forHeroLock = false } = {}) {
  const leads = ui.server?.leads || [];
  const mainId = activeLead()?.id;
  const pinned = (pendingChatSelection?.sideLeadIds ?? ui.server?.sideLeadIds ?? [])
    .map((id) => leads.find((l) => l.id === id))
    .filter((l) => l && l.id !== mainId);
  if (forHeroLock) {
    if (pinned.length > 0) return pinned.slice(0, 2);
    return leads.filter((l) => l.id !== mainId).slice(0, 2);
  }
  if (pinned.length > 0) return pinned.slice(-1);
  if (pendingChatSelection?.sideLeadIds || ui.server?.sideChatsExplicit) return [];
  return leads.filter((l) => l.id !== mainId).slice(0, 1);
}

function getActiveNativeCommands(rawProvider = targetLeadForComposer()?.provider) {
  const provider = (rawProvider === 'gemini' || rawProvider === 'agy') ? 'antigravity' : rawProvider;
  if (!provider || !NATIVE_CLI_PROVIDER_TAGS[provider]) return [];
  const raw = Array.isArray(ui.nativeCommandsByProvider?.[provider]) ? ui.nativeCommandsByProvider[provider] : [];
  const owned = new Set(SLASH_COMMANDS.map((c) => c.cmd.toLowerCase()));
  const tag = NATIVE_CLI_PROVIDER_TAGS[provider];
  return raw
    .filter((c) => c?.cmd && !c.teharnessOwned && !owned.has(String(c.cmd).toLowerCase()))
    .map((c) => ({
      cmd: c.cmd,
      args: c.args || '',
      desc: c.desc || `Native ${NATIVE_CLI_PROVIDER_NAMES[provider] || provider} command`,
      native: true,
      provider,
      tag,
      needsArg: Boolean(c.needsArg),
    }));
}

function findOtherProvidersForNativeCmd(cmdName, rawExcludeProvider) {
  const excludeProvider = (rawExcludeProvider === 'gemini' || rawExcludeProvider === 'agy') ? 'antigravity' : rawExcludeProvider;
  const low = String(cmdName || '').toLowerCase();
  const compact = low.replace(/[-_]/g, '');
  const out = [];
  for (const [prov, list] of Object.entries(ui.nativeCommandsByProvider || {})) {
    if (prov === excludeProvider || !Array.isArray(list)) continue;
    const hit = list.find((c) => {
      const cLow = String(c?.cmd || '').toLowerCase();
      return cLow === low || cLow.replace(/[-_]/g, '') === compact;
    });
    if (hit) out.push({ provider: prov, cmd: hit.cmd });
  }
  return out;
}

function resolveNativeCmdForProvider(rawProvider, cmdName) {
  const provider = (rawProvider === 'gemini' || rawProvider === 'agy') ? 'antigravity' : rawProvider;
  if (!provider || !NATIVE_CLI_PROVIDER_TAGS[provider]) return null;
  const list = Array.isArray(ui.nativeCommandsByProvider?.[provider]) ? ui.nativeCommandsByProvider[provider] : [];
  const low = String(cmdName || '').toLowerCase();
  const exact = list.find((c) => String(c?.cmd || '').toLowerCase() === low);
  if (exact) return exact;
  const compact = low.replace(/[-_]/g, '');
  const fuzzy = list.filter((c) => !c?.teharnessOwned && String(c?.cmd || '').toLowerCase().replace(/[-_]/g, '') === compact);
  return fuzzy.length === 1 ? fuzzy[0] : null;
}

function getMatchingSlashCommands() {
  if (ui.modal || ui.editingQueue || !ui.draft.startsWith('/') || ui.draft.includes(' ') || ui.draft.includes('\n')) return [];
  const q = ui.draft.toLowerCase();
  const qCompact = q.replace(/[-_]/g, '');
  const all = [...SLASH_COMMANDS, ...getActiveNativeCommands()];
  const exact = [];
  const prefix = [];
  const fuzzy = [];
  for (const item of all) {
    const low = item.cmd.toLowerCase();
    if (low === q) exact.push(item);
    else if (low.startsWith(q)) prefix.push(item);
    else if (q.length > 1 && (low.replace(/[-_]/g, '').startsWith(qCompact) || low.includes(q.slice(1)))) fuzzy.push(item);
  }
  return [...exact, ...prefix, ...fuzzy];
}

// ---------------------------------------------------------------------------
// HTTP + SSE Bridge to teharness-server.mjs
// ---------------------------------------------------------------------------
const acceptSnapshot = createSnapshotOrder();
function syncPasskeyModalFromState(next) {
  if (!ui.passkeyModalData || !next?.passkeySharing) return;
  const pub = next.passkeySharing;
  const scopeMode = pub.scopeMode === 'workspaces' ? 'workspaces' : 'computers';
  const directSet = new Set(pub.targetComputerIds || []);
  const effSet = new Set(pub.effectiveTargetComputerIds || pub.targetComputerIds || []);
  const activeSet = new Set(pub.activeTargets || []);
  const targetWsSet = new Set(pub.targetWorkspaceIds || []);
  const prevDevices = Array.isArray(ui.passkeyModalData.devices) ? ui.passkeyModalData.devices : [];
  const nextDevices = prevDevices.map((d) => {
    const isSource = Boolean(
      pub.enabled && pub.sourceComputerId && pub.sourceComputerId !== 'auto' && pub.sourceComputerId === d.id
    ) || Boolean(pub.enabled && pub.sourceComputerId === 'auto' && d.isSource);
    const effTarget = !isSource && effSet.has(d.id);
    const targetEnabled = !isSource && (scopeMode === 'workspaces' ? effTarget : directSet.has(d.id));
    return {
      ...d,
      isSource,
      targetEnabled,
      effectiveTargetEnabled: effTarget,
      enabledViaWorkspace: !isSource && effTarget && !directSet.has(d.id),
      relayConnected: isSource ? Boolean(d.relayConnected) : Boolean(pub.enabled && activeSet.has(d.id)),
    };
  });
  const prevWsById = new Map((Array.isArray(ui.passkeyModalData.workspaces) ? ui.passkeyModalData.workspaces : []).map((w) => [w.id, w]));
  const stateWsList = Array.isArray(next.workspaces) && next.workspaces.length
    ? next.workspaces
    : [...prevWsById.values()];
  const nextWorkspaces = stateWsList.filter((w) => w && w.id).map((w) => {
    const prevW = prevWsById.get(w.id) || {};
    const policy = ['inherit', 'on', 'off'].includes(w.passkeySharing) ? w.passkeySharing : (prevW.policy || 'inherit');
    const attachedIds = Array.isArray(prevW.attachedComputerIds) && prevW.attachedComputerIds.length
      ? prevW.attachedComputerIds
      : (Array.isArray(w.computers) ? w.computers.filter((m) => m?.computerId && m.allowWorkers !== false).map((m) => m.computerId) : [w.computerId || 'local']);
    const targetEnabled = policy === 'on' || (policy !== 'off' && targetWsSet.has(w.id));
    const effectiveAllowed = Boolean(pub.enabled) && policy !== 'off' && (
      policy === 'on'
      || (scopeMode === 'workspaces'
        ? targetWsSet.has(w.id)
        : attachedIds.some((cid) => effSet.has(cid)))
    );
    return {
      ...prevW,
      id: w.id,
      name: w.name || prevW.name || w.id,
      policy,
      targetEnabled,
      effectiveAllowed,
      attachedComputerIds: attachedIds,
      attachedComputerNames: prevW.attachedComputerNames || [],
    };
  });
  const devById = new Map(nextDevices.map((d) => [d.id, d]));
  const wsById = new Map(nextWorkspaces.map((w) => [w.id, w]));
  const prevRows = Array.isArray(ui.passkeyModalData.rows) ? ui.passkeyModalData.rows : null;
  const nextRows = prevRows
    ? prevRows.map((row) => {
        const d = devById.get(row.computerId || row.id);
        const w = wsById.get(row.workspaceId);
        return {
          ...row,
          ...(w ? {
            policy: w.policy,
            workspaceTargetEnabled: Boolean(w.targetEnabled),
            workspaceEffectiveAllowed: Boolean(w.effectiveAllowed),
          } : {}),
          ...(d ? {
            isSource: Boolean(d.isSource),
            targetEnabled: Boolean(d.targetEnabled),
            effectiveTargetEnabled: Boolean(d.effectiveTargetEnabled),
            enabledViaWorkspace: Boolean(d.enabledViaWorkspace),
            relayConnected: Boolean(d.relayConnected),
          } : {}),
        };
      })
    : undefined;
  ui.passkeyModalData = {
    ...ui.passkeyModalData,
    ...pub,
    scopeMode,
    devices: nextDevices,
    workspaces: nextWorkspaces,
    ...(nextRows ? { rows: nextRows } : {}),
  };
}

function applyHubState(next) {
  if (!acceptSnapshot(next.snapshotVersion)) return false;
  const prevLeadCount = Array.isArray(ui.server?.leads) ? ui.server.leads.length : 0;
  const prevTouchReq = Boolean(ui.server?.passkeySharing?.touchRequired);
  // An optimistic unread edit must not modify the stream's base for its next patch.
  const pendingOptimisticPk = ui.passkeyModalBusy && ui.server?.passkeySharing
    ? {
        ...ui.server.passkeySharing,
        ...(next.passkeySharing ? {
          touchRequired: next.passkeySharing.touchRequired,
          touchLine: next.passkeySharing.touchLine,
        } : {}),
      }
    : null;
  ui.server = {
    ...next,
    leads: next.leads.map(lead => ({ ...lead })),
    ...(pendingOptimisticPk ? { passkeySharing: pendingOptimisticPk } : {}),
  };
  if (next.passkeySharing?.touchRequired && !prevTouchReq) {
    setToast(`◆ ${next.passkeySharing.touchLine || 'Touch your security key to continue'}`, 'amber', 8000);
  }
  if (next.telogins) {
    ui.teloginsData = { ...next.telogins, apiStatus: next.apiStatus, apiClient: next.apiClient };
  }
  if (!pendingOptimisticPk) syncPasskeyModalFromState(ui.server);
  if (ui.modal === 'computers' && !ui.computersModalBusyId) {
    ui.computersModalData = buildComputersModalRows(next.fleet || null, ui.lastConnectedDevices || ui.systemConnectDevices || null);
    if (ui.computersModalData.length) {
      ui.modalIdx = Math.max(0, Math.min(ui.computersModalData.length - 1, ui.modalIdx));
    }
  }
  if (ui.modal === 'workspace-list') {
    const wsLen = getWorkspacesList().length + terminalTesiWorkspaces.length;
    if (wsLen > 0) ui.workspaceIndex = Math.max(0, Math.min(wsLen - 1, ui.workspaceIndex));
  }
  if (ui.modal === 'resume' && prevLeadCount > next.leads.length) {
    void fetchArchivedChats();
  }
  if (ui.modal === 'queue' && queueDialog) void refreshQueueDialog();
  if (ui.editingQueue && !ui.editingQueue.saving) {
    const eqLead = ui.server.leads.find((item) => item.id === ui.editingQueue.leadId);
    if (!eqLead || !(eqLead.queue?.count > 0)) {
      ui.editingQueue = null;
      setToast('Queued message left the queue — kept your text in composer', 'amber', 3200);
    }
  }
  needsTerminal.update(needsAttention(next));
  if (SNAPSHOT_AUTO) ui.server.autoManageLeads = true;
  ui.connected = true;
  const themeChanged = !SNAPSHOT_THEME && ['light', 'dark'].includes(next.uiTheme) && ui.theme !== next.uiTheme;
  if (themeChanged) {
    ui.theme = next.uiTheme;
    ui.themeExplicit = false;
    mainViewMemo.key = '';
  }
  scheduleRender(themeChanged);
  return true;
}

const DEFAULT_API_TIMEOUT_MS = 25000;
async function apiCall(ep, method = 'GET', body = undefined, headers = {}, options = {}) {
  const confirmation = !options?.skipConfirm
    ? requestChangeConfirmation(ep, method, body, () => ui.server, confirmHighImpactChange)
    : null;
  if (confirmation) await confirmation;
  const request = ep === '/api/workspace-files' || ep.startsWith('/api/workspace-files/') ? workspaceFetch : fetch;
  const timeoutMs = Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_API_TIMEOUT_MS;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : null;
  timer?.unref?.();
  let res;
  try {
    if (!((hubAuth.token && hubAuth.verified) || Date.now() < hubAuth.missUntil)) await ensureHubAuth();
    res = await request(`${BASE_URL}${ep}`, {
      method,
      headers: hubAuthHeaders(body !== undefined ? { 'content-type': 'application/json', ...headers } : headers),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } catch (err) {
    if (timedOut || err?.name === 'AbortError') {
      throw Object.assign(new Error(`Request timed out (${Math.round(timeoutMs / 1000)}s): ${ep}`), { code: 'timeout', timedOut: true });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  noteHubStatus(res.status);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || `HTTP ${res.status}`), { status: res.status, code: data.error });
  if (body?.requestId && data.ok !== true) throw new Error('The send receipt could not be read. Retry the same message.');
  const appliedState = data.state ? applyHubState(data.state) : false;
  if (data.telogins) {
    ui.teloginsData = { ...data.telogins, apiStatus: data.apiStatus, apiClient: data.apiClient };
    if (ui.server) {
      ui.server = {
        ...ui.server,
        telogins: data.telogins,
        ...(data.apiStatus !== undefined ? { apiStatus: data.apiStatus } : {}),
        ...(data.apiClient !== undefined ? { apiClient: data.apiClient } : {}),
      };
    }
    if (!appliedState) scheduleRender();
  }
  return data;
}

function confirmHighImpactChange(confirmation) {
  if (ui.changeConfirmation) return Promise.resolve(false);
  return new Promise((resolve) => {
    ui.changeConfirmation = { ...confirmation, previousModal: ui.modal, offset: 0, maxOffset: 0, resolve };
    ui.modal = 'confirm-change';
    scheduleRender();
  });
}

function finishChangeConfirmation(accepted) {
  if (!ui.changeConfirmation) return;
  const { previousModal, resolve } = ui.changeConfirmation;
  ui.changeConfirmation = null;
  ui.modal = previousModal || null;
  scheduleRender();
  resolve(accepted);
}

async function vaultCall(ep = '/api/vault', method = 'GET', body = undefined) {
  const headers = { 'X-TEHarness-Vault': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  await ensureHubAuth();
  const res = await fetch(`${BASE_URL}${ep}`, { method, headers: hubAuthHeaders(headers), body: body === undefined ? undefined : JSON.stringify(body) });
  noteHubStatus(res.status);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok !== true) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

let vaultView;
let vaultDraft;
const vaultSections = ['Logins', 'Cards', 'Tokens', 'Policy'];
const vaultModalTabs = [...vaultSections, 'Details'];

// The rows of the open TEVault section as they are listed (shared by the menu and its scroll keys).
function vaultSectionRows(view) {
  const { section, query, data } = view || {};
  if (!data) return [];
  const rows = section === 0 ? data.logins.filter(row => `${row.site} ${row.label}`.toLowerCase().includes(query)).map(row => `${row.site}  ·  ${row.label}`)
    : section === 1 ? data.cards.map(row => `${row.label}  ·  ${row.brand} ••••${row.last4}`)
    : section === 2 ? data.tokens.map(row => `${row.site}  ·  ${row.label}`)
    : section === 3 ? [`Approval: ${data.policy.approvalMode || 'ask'}`,
      `Per transaction: $${data.policy.maxPerTransactionUsd ?? 0}`, `Daily cap: $${data.policy.dailyCapUsd ?? 0}`]
    : data.records?.map(rec => `${rec.title}${rec.site ? ` · ${rec.site}` : ''}  ·  ${rec.fieldCount} fields  (${rec.ref})`);
  return rows || [];
}

function vaultWorkspace(lead = activeLead()) {
  return lead?.workspaceId || ui.server?.defaultWorkspaceId || null;
}

function clearVaultDraftSecrets(draft = vaultDraft, keepSite = false) {
  if (!draft?.fields) return;
  for (const key of Object.keys(draft.fields)) {
    if (keepSite && key === 'site') continue;
    draft.fields[key] = '';
  }
}

function computerCardId(message) {
  if (message?.role !== 'assistant' || message.streaming ||
      ['worker-result', 'handoff'].includes(message.kind)) return null;
  return String(message.text || '').trimEnd().split('\n').at(-1)
    .match(/^\[TEHarness computer: ([a-f0-9]{32})\]$/)?.[1] || null;
}

function computerReplyText(message) {
  if (!computerCardId(message)) return message.text;
  return message.text.trimEnd().split('\n').slice(0, -1).join('\n').trimEnd();
}

const openComputerViewers = new Set();

function openComputerCard(message) {
  const id = computerCardId(message);
  if (!id) return setToast('No computer card in this conversation', 'amber');
  return openComputerViewer(id);
}

function openComputerViewer(id) {
  if (!/^[a-f0-9]{32}$/.test(String(id || ''))) return setToast('No computer card in this conversation', 'amber');
  if (openComputerViewers.has(id)) return setToast('This computer viewer is already open', 'mint');
  const useHubTicket = typeof fetch === 'function' && typeof BASE_URL === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/.test(BASE_URL);
  const child = spawn(process.execPath, [path.join(__dirname, 'computer', 'viewer.mjs'), id], {
    detached: true,
    stdio: useHubTicket ? ['pipe', 'ignore', 'ignore'] : 'ignore',
    ...(useHubTicket ? { env: { ...process.env, TEHARNESS_COMPUTER_TICKET_STDIN: '1' } } : {}),
  });
  openComputerViewers.add(id);
  child.once('close', () => openComputerViewers.delete(id));
  child.once('error', () => setToast('Could not start the computer viewer', 'rose'));
  child.once('exit', code => { if (code) setToast('Computer viewer exited. Check your browser and hub connection.', 'rose'); });
  if (useHubTicket && child.stdin && typeof child.stdin.end === 'function') {
    child.stdin.on('error', () => {});
    apiCall('/api/computer/viewer-ticket', 'POST', { cardId: id }, {}, { timeoutMs: 3000 })
      .then((ticket) => {
        if (ticket?.ok && typeof ticket.openPath === 'string' && child.stdin.writable) {
          const viewerUrl = `${BASE_URL.replace(/\/+$/, '')}${ticket.openPath}`;
          child.stdin.end(JSON.stringify({ viewerUrl }) + '\n');
        } else if (child.stdin.writable) {
          child.stdin.end();
        }
      })
      .catch(() => {
        try { if (child.stdin.writable) child.stdin.end(); } catch {}
      });
  }
  child.unref();
}

function computerCardLines(width, message = null) {
  const cardWidth = Math.max(10, Math.min(66, width));
  const interior = cardWidth - 4;
  const row = (content, background) =>
    `${C.borderHi}│${background} ${padCell(truncAnsi(content, interior), interior, background)}${background} ${C.borderHi}│${RST}`;
  const subtitle = message?.formCompletionReady
    ? 'Review filled form & submit · click or /computer'
    : 'Open browser · click or /computer';
  return [
    `${C.borderHi}╭${'─'.repeat(cardWidth - 2)}╮${RST}`,
    row(`${C.mint}${BOLD}◆ COMPUTER`, C.bgCardTop),
    row(`${C.white}${subtitle}`, C.bgCard),
    `${C.borderHi}╰${'─'.repeat(cardWidth - 2)}╯${RST}`,
  ];
}

// Owner 2026-12-05: every /sign-in answer carries a TEVault, Computer or site card. It holds
// hostnames, account labels and card ids only. A row's action sends the same local /sign-in
// command the composer would, opens the card's browser, or puts an editable /sign-in in the composer.
function signInCardRows(lead, message, width) {
  const card = message?.signInCard;
  if (!card || typeof card !== 'object' || message.role !== 'assistant' || message.streaming) return null;
  if ((lead?.workspaceId || null) !== (card.workspaceId ?? null)) return null;
  const command = card.command === '/reset-password' ? '/reset-password' : '/sign-in';
  const host = value => String(value || '').replace(/[^a-z0-9.-]/gi, '');
  const site = host(card.site);
  const target = typeof card.url === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?\/[^\s?#]*$/i.test(card.url)
    ? card.url : (site ? 'https://' + site + '/' : '');
  const markerCard = computerCardId(message);
  const accounts = (Array.isArray(card.accounts) ? card.accounts : [])
    .filter(a => a && typeof a.label === 'string' && /^[\w.+@-]{1,120}$/.test(a.label));
  const kinds = a => (a.login ? ' · login' : '') + (a.session ? ' · session' : '');
  const vault = card.kind === 'tevault';
  if (card.kind !== 'site' && !vault && card.cardId && card.cardId === markerCard && !card.note) return null;
  let badge, title;
  const items = [];
  if (card.kind === 'site') {
    badge = command === '/reset-password' ? '◆ TEVAULT · PASSWORD RECOVERY' : '◆ TEVAULT · SIGN IN';
    title = command === '/reset-password' ? 'Choose the website for password recovery' : 'Choose the website to sign in to';
    for (const candidate of (Array.isArray(card.candidates) ? card.candidates : []).slice(0, 8)) {
      const name = host(candidate?.site);
      if (name) items.push({ text: '▸ ' + name + (candidate.saved ? ' · saved in TEVault' : ''), action: 'send:' + command + ' ' + name });
    }
    items.push({ text: '✎ Another website…', action: 'edit:' + command + ' ' });
  } else {
    badge = vault ? '◆ TEVAULT · SAVED LOGIN' : '◆ COMPUTER · SIGN-IN PAGE';
    title = (vault && card.choose ? 'Choose the account for ' : (command === '/reset-password' ? 'Password recovery for ' : 'Sign in to ')) + site;
    if (vault && card.choose) {
      for (const a of accounts) items.push({ text: '▸ ' + a.label + kinds(a), action: 'send:' + command + ' ' + target + ' as ' + a.label });
    } else {
      for (const a of accounts.filter(a => !card.account || a.label === card.account)) items.push({ text: '  ' + a.label + kinds(a), action: null });
      if (card.cardId && card.cardId !== markerCard) items.push({ text: '▸ Open browser', action: 'open:' + card.cardId });
      else if (!card.cardId && target) {
        items.push({ text: '▸ ' + (card.unavailable ? 'Retry' : (vault ? 'Sign in with TEVault' : 'Open sign-in page')),
          action: 'send:' + command + ' ' + target + (card.account && /^[\w.+@-]{1,120}$/.test(card.account) ? ' as ' + card.account : '') });
      }
    }
  }
  const cardWidth = Math.max(16, Math.min(66, width));
  const interior = cardWidth - 4;
  const row = (content, background) =>
    `${C.borderHi}│${background} ${padCell(truncAnsi(content, interior), interior, background)}${background} ${C.borderHi}│${RST}`;
  const out = [
    { line: `${C.borderHi}╭${'─'.repeat(cardWidth - 2)}╮${RST}`, action: null },
    { line: row(`${C.mint}${BOLD}${badge}`, C.bgCardTop), action: null },
  ];
  // Title, note and footer wrap at word boundaries so a narrow side chat still shows all of them.
  const wrapped = (text, color) => {
    let current = '';
    for (const word of cleanTraceLine(String(text || '')).split(/\s+/).filter(Boolean)) {
      if (current && cellLen(current + ' ' + word) > interior) { out.push({ line: row(color + current, C.bgCard), action: null }); current = word; }
      else current = current ? current + ' ' + word : word;
    }
    if (current) out.push({ line: row(color + current, C.bgCard), action: null });
  };
  wrapped(title, C.white);
  wrapped(card.note, RD.muted);
  for (const item of items) out.push({ line: row(`${item.action ? C.white : RD.sub}${cleanTraceLine(item.text)}`, C.bgCard), action: item.action });
  wrapped('Click a row · credentials stay in TEVault', RD.muted);
  out.push({ line: `${C.borderHi}╰${'─'.repeat(cardWidth - 2)}╯${RST}`, action: null });
  return out;
}

async function runSignInCardAction(lead, action) {
  if (!lead || typeof action !== 'string') return;
  if (action.startsWith('open:')) return openComputerViewer(action.slice(5));
  if (action.startsWith('edit:')) {
    if (targetLeadForComposer()?.id !== lead.id) return setToast('Select this lead, then type the website', 'amber');
    syncComposerDraft();
    ui.draft = action.slice(5);
    ui.cursor = ui.draft.length;
    ui.slashIdx = 0;
    scheduleRender();
    return;
  }
  if (!action.startsWith('send:')) return;
  try {
    await apiCall(`/api/leads/${lead.id}/message`, 'POST', {
      requestId: randomUUID(), text: action.slice(5), mode: lead.mode, effort: lead.effort, allowAutoRoute: false,
    });
  } catch (error) {
    setToast(`Sign-in failed: ${error.message}`, 'rose');
  }
  scheduleRender();
}

function messageVaultRequestKind(lead, message) {
  if (!message || message.role !== 'assistant' || message.streaming) return null;
  const ws = lead?.workspaceId || null;
  if (message.vaultCard && ws === message.vaultCardWorkspaceId) return 'card';
  if (message.vaultLoginSite && ws === message.vaultLoginWorkspaceId) return 'login';
  return null;
}

function findLatestVaultRequest(lead) {
  const msgs = lead ? leadMessagesWithHistory(lead) : [];
  let fallback = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const kind = messageVaultRequestKind(lead, m);
    if (!kind) continue;
    const saved = kind === 'card' ? Boolean(m.vaultCardSaved) : Boolean(m.vaultLoginSaved);
    if (!saved) return { kind, message: m };
    if (!fallback) fallback = { kind, message: m };
  }
  return fallback;
}

async function refreshVault(view) {
  view.status = 'Reading TEVault…';
  scheduleRender();
  try {
    const query = view.workspaceId ? '?workspaceId=' + encodeURIComponent(view.workspaceId) : '';
    view.data = await vaultCall('/api/vault' + query);
    view.status = view.data.vaultScope || '';
  } catch (error) {
    view.status = error.message;
  }
  scheduleRender();
}

function openVaultLogin({ lead = activeLead(), request = null, site = '', replace = false } = {}) {
  if (request && (lead?.workspaceId || null) !== request.vaultLoginWorkspaceId) {
    return setToast('This login request belongs to its original workspace', 'amber');
  }
  clearVaultDraftSecrets();
  vaultDraft = {
    kind: 'login',
    fields: { site: request?.vaultLoginSite || site, username: '', password: '', label: '' },
    keys: request ? ['username', 'password'] : ['site', 'username', 'password', 'label'],
    workspaceId: request ? (lead.workspaceId || null) : vaultWorkspace(lead),
    leadId: lead?.id,
    messageId: request?.id,
    replace: Boolean(replace || request?.vaultLoginSaved),
    notifyAgent: Boolean(request),
    reveal: false,
    index: 0,
    status: '',
  };
  ui.modal = 'vault-login';
  scheduleRender();
}

function openVaultCard({ lead = activeLead(), request = null } = {}) {
  if (!request?.vaultCard) return setToast('No TEVault capture card in this chat', 'amber');
  if ((lead?.workspaceId || null) !== request.vaultCardWorkspaceId) {
    return setToast('This TEVault card belongs to its original workspace', 'amber');
  }
  clearVaultDraftSecrets();
  const card = request.vaultCard;
  const fields = {};
  const fieldDefs = Array.isArray(card.fields) ? card.fields : [];
  for (const f of fieldDefs) {
    fields[f.key] = f.type === 'select' && Array.isArray(f.options) && f.options.length ? f.options[0] : '';
  }
  vaultDraft = {
    kind: 'card',
    card,
    fieldDefs,
    fields,
    keys: fieldDefs.map(f => f.key),
    workspaceId: lead.workspaceId || null,
    leadId: lead?.id,
    messageId: request.id,
    notifyAgent: true,
    reveal: false,
    index: 0,
    scroll: 0,
    status: '',
  };
  ui.modal = 'vault-card';
  scheduleRender();
}

function openVaultRequestForLead(lead = targetLeadForComposer()) {
  const found = findLatestVaultRequest(lead);
  if (!found) return setToast('No TEVault card or login request in this chat', 'amber');
  if (found.kind === 'card') return openVaultCard({ lead, request: found.message });
  return openVaultLogin({ lead, request: found.message });
}

async function handleVaultCommand([action = '', ...args]) {
  const lead = targetLeadForComposer();
  if (action === 'request') {
    return openVaultRequestForLead(lead);
  }
  if (action === 'add' || action === 'replace') {
    if (args.length > 1) return setToast('Use the protected login form for credentials', 'amber');
    return openVaultLogin({ site: args[0], replace: action === 'replace' });
  }
  if (!['', 'search', 'cards', 'tokens', 'policy', 'details', 'rm'].includes(action)) {
    return setToast('Use /vault to open TEVault', 'amber');
  }
  const section = Math.max(0, vaultModalTabs.findIndex(label => label.toLowerCase() === action));
  vaultView = { section, offset: 0, query: action === 'search' ? args.join(' ').toLowerCase() : '',
    workspaceId: vaultWorkspace(lead), status: '' };
  if (action === 'rm') {
    if (!args[0]) return setToast('Usage: /vault rm <site|ref> [label]', 'amber');
    try {
      if (args[0].startsWith('ov_') && !args[1]) {
        await vaultCall('/api/vault/records', 'POST', { action: 'delete_record', ref: args[0], workspaceId: vaultView.workspaceId });
      } else {
        await vaultCall('/api/vault', 'POST', { action: 'delete_login', site: args[0], label: args[1], workspaceId: vaultView.workspaceId });
      }
    } catch (error) { return setToast(error.message, 'rose'); }
  }
  ui.modal = 'vault';
  await refreshVault(vaultView);
}

function enterVaultText(text) {
  if (!vaultDraft) return;
  const key = vaultDraft.keys[vaultDraft.index];
  if (!key) return;
  const def = vaultDraft.kind === 'card' ? vaultDraft.fieldDefs[vaultDraft.index] : null;
  if (def?.type === 'select') return;
  if (!/[\x00-\x1f\x7f-\x9f]/.test(text)) {
    const maxLen = key === 'site' ? 253 : (vaultDraft.kind === 'card' ? 2048 : 1024);
    vaultDraft.fields[key] = ((vaultDraft.fields[key] || '') + text).slice(0, maxLen);
    vaultDraft.status = '';
  }
  scheduleRender();
}

async function saveVaultDraft(draft) {
  draft.saving = true;
  draft.status = 'Encrypting & saving to TEVault…';
  const payload = {
    ...draft.fields,
    workspaceId: draft.workspaceId,
    replace: draft.replace === true,
    notifyAgent: draft.notifyAgent === true,
  };
  clearVaultDraftSecrets(draft, true);
  scheduleRender();
  try {
    const inline = Boolean(draft.messageId);
    if (inline) Object.assign(payload, { leadId: draft.leadId, messageId: draft.messageId });
    await vaultCall(inline ? '/api/vault/chat-login' : '/api/vault', 'POST', payload);
    if (vaultDraft === draft) {
      vaultDraft = null;
      ui.modal = vaultView && !inline ? 'vault' : null;
      if (ui.modal === 'vault') void refreshVault(vaultView);
      setToast(inline && payload.notifyAgent ? 'Saved opaquely to TEVault · agent notified' : 'Saved opaquely to TEVault', 'mint');
    }
  } catch (error) {
    draft.status = error.message;
  } finally {
    draft.saving = false;
    scheduleRender();
  }
}

async function saveVaultCardDraft(draft) {
  const missingIdx = draft.fieldDefs.findIndex(f => f.required && !String(draft.fields[f.key] || '').trim());
  if (missingIdx >= 0) {
    draft.index = missingIdx;
    draft.status = `Enter a value for ${draft.fieldDefs[missingIdx].label}.`;
    scheduleRender();
    return;
  }
  const hasAny = draft.fieldDefs.some(f => String(draft.fields[f.key] || '').trim());
  if (!hasAny) {
    draft.status = 'Enter at least one field before saving.';
    scheduleRender();
    return;
  }
  draft.saving = true;
  draft.status = 'Encrypting & saving to TEVault…';
  const values = {};
  for (const f of draft.fieldDefs) {
    const v = String(draft.fields[f.key] ?? '');
    if (v.trim()) values[f.key] = v;
  }
  const payload = {
    leadId: draft.leadId,
    messageId: draft.messageId,
    workspaceId: draft.workspaceId,
    values,
    notifyAgent: draft.notifyAgent === true,
  };
  clearVaultDraftSecrets(draft);
  scheduleRender();
  try {
    const res = await vaultCall('/api/vault/chat-card', 'POST', payload);
    if (vaultDraft === draft) {
      vaultDraft = null;
      ui.modal = null;
      const refTag = res?.record?.ref ? ` (${res.record.ref})` : '';
      setToast(payload.notifyAgent ? `Saved opaquely to TEVault${refTag} · agent notified` : `Saved opaquely to TEVault${refTag}`, 'mint', 3200);
    }
  } catch (error) {
    draft.status = error.message;
  } finally {
    draft.saving = false;
    scheduleRender();
  }
}

async function handleLoginsCommand(parts) {
  const [action = '', provider, ...rest] = parts;
  try {
    if (action === 'probe' || action === 'sync') { const data = await apiCall('/api/telogins', 'POST', { action:'probe_sync' }); const presented = data.telogins?.presentedModels || {};
      return setToast(`Lead: ${(presented.lead || []).map(x=>x.model).join(', ') || 'none'} · Worker: ${(presented.worker || []).map(x=>x.model).join(', ') || 'none'}`, 'mint', 5000); }
    if (action === 'enroll') { if (!provider || !rest[0]) return setToast('Usage: /logins enroll <provider> <label> [plan] [role] [lastResort] [credits]', 'amber');
      await apiCall('/api/telogins', 'POST', { action:'enroll_profile', provider, label:rest[0], planType:rest[1] || 'free', roleGrant:rest[2] || 'both',
        lastResort:rest.includes('lastResort'), creditsAllowed:rest.includes('credits') }); return setToast('Isolated TELogins profile enrolled ✓', 'mint'); }
    const data = await apiCall('/api/telogins');
    setToast((data.accounts || []).map(a => `${a.provider}:${a.planType}/${a.roleGrant}${a.lastResort ? '/reserve' : ''}`).join(' · '), 'mint', 6000);
  } catch (error) { setToast(`TELogins: ${error.message}`, 'rose', 4000); }
}

async function fetchTelogins() {
  try {
    await ensureHubAuth();
    const res = await fetch(`${BASE_URL}/api/telogins`, { headers: hubAuthHeaders() });
    noteHubStatus(res.status);
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (data && typeof data === 'object') {
      const fresh = data.telogins || data;
      ui.teloginsData = fresh;
      if (ui.server && Array.isArray(fresh.accounts)) {
        ui.server = {
          ...ui.server,
          telogins: fresh,
          ...(data.apiStatus !== undefined ? { apiStatus: data.apiStatus } : {}),
          ...(data.apiClient !== undefined ? { apiClient: data.apiClient } : {}),
        };
      }
      scheduleRender();
    }
  } catch {}
}

let nativeCommandsInflight = null;
async function fetchNativeCommands() {
  if (SNAPSHOT_SIZE) return;
  if (nativeCommandsInflight) return nativeCommandsInflight;
  nativeCommandsInflight = (async () => {
    try {
      const data = await apiCall('/api/native-commands');
      if (data && typeof data.providers === 'object') {
        ui.nativeCommandsByProvider = data.providers;
        ui.nativeCommandsLoaded = true;
        scheduleRender();
      }
    } catch {}
    finally {
      nativeCommandsInflight = null;
    }
  })();
  return nativeCommandsInflight;
}

function getThemeMode() {
  if (SNAPSHOT_THEME === 'light' || SNAPSHOT_THEME === 'dark') return SNAPSHOT_THEME;
  if (ui.themeExplicit) return ui.theme === 'light' ? 'light' : 'dark';
  const srvTheme = ui.server?.uiTheme;
  if (srvTheme === 'light' || srvTheme === 'dark') return srvTheme;
  return ui.theme === 'light' ? 'light' : 'dark';
}

async function setThemeAction(req = null) {
  const cur = getThemeMode();
  const next = req === 'light' || req === 'dark' ? req : (cur === 'light' ? 'dark' : 'light');
  ui.theme = next;
  ui.themeExplicit = true;
  mainViewMemo.key = '';
  scheduleRender(true);
  try {
    await apiCall('/api/settings', 'POST', { uiTheme: next });
    setToast(`Theme → ${next === 'light' ? 'Porcelain Light' : 'Collective Dark'} (/theme)`, 'white', 2400);
  } catch {
    setToast(`Theme → ${next === 'light' ? 'Porcelain Light' : 'Collective Dark'} (local)`, 'white', 2400);
  }
  mainViewMemo.key = '';
  scheduleRender(true);
}

async function fetchInitialState() {
  try {
    const data = await apiCall('/api/state');
    applyHubState(data);
    if (ui.modal === 'model') {
      const l = activeLead();
      if (l) {
        const { items } = getAllModelPickerItems(l);
        ui.modalIdx = Math.max(0, items.findIndex((it) => it.isCurrent));
      }
    }
    if (ui.modal === 'accounts') await fetchTelogins();
    if (ui.modal === 'resume') await fetchArchivedChats();
    if (SNAPSHOT_SIZE && ui.view === 'system') await fetchSystemConnectedComputers(true);
    if (SNAPSHOT_SIZE && SNAPSHOT_DRAFT.startsWith('/')) await fetchNativeCommands();
    else void fetchNativeCommands();
  } catch (err) {
    ui.connected = false;
    setToast(`Server offline (${BASE_URL}): ${err.message}`, 'rose', 5000);
  }
}

// Keep contiguous history pages for leads the user has scrolled. Recent messages also
// cover the moving boundary when new replies push an older item out of the live window.
const olderMessagesByLead = new Map();
const HISTORY_PAGE_SIZE = 40;

function leadMessagesWithHistory(lead) {
  const recent = lead.messages || [];
  const omitted = Number(lead.messagesOmitted) || 0;
  let history = olderMessagesByLead.get(lead.id);
  const offset = lead.id === activeLead()?.id ? ui.scrollOffset : ui.sideScrollOffset;
  if (!omitted || offset === 0) {
    olderMessagesByLead.delete(lead.id);
    return recent;
  }

  const overlap = history && omitted - history.start;
  if (!history || overlap < 0 || overlap > history.messages.length ||
      (overlap < history.messages.length && history.messages[overlap]?.id !== recent[0]?.id)) {
    history = { start: omitted, messages: recent, recent, pending: false };
    olderMessagesByLead.set(lead.id, history);
  } else if (history.recent !== recent) {
    history.messages = history.messages.slice(0, overlap).concat(recent);
    history.recent = recent;
  }
  return history.messages;
}

function steeringLabel(msg) {
  if (msg.steering === 'steered') return ' · Steered';
  if (msg.steering === 'unconfirmed') return ' · Delivery unconfirmed';
  if (msg.steering === 'refused') return ' · Delivery declined';
  return '';
}

function transcriptTailSignature(lead, last) {
  return JSON.stringify([lead.messageCount ?? lead.messages?.length, last]);
}

async function fetchOlderMessages(leadId, history) {
  if (history.pending || history.start <= 0) return;
  const before = history.start;
  history.pending = true;
  try {
    const params = new URLSearchParams({ before, limit: HISTORY_PAGE_SIZE });
    await ensureHubAuth();
    const res = await fetch(`${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/messages?${params}`, {
      headers: hubAuthHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    noteHubStatus(res.status);
    if (!res.ok) return;
    const page = await res.json();
    if (olderMessagesByLead.get(leadId) !== history || !page.ok || !Array.isArray(page.messages) ||
        !Number.isInteger(page.start) || page.start < 0 || page.start >= before ||
        page.messages.length !== before - page.start || page.messages.length > HISTORY_PAGE_SIZE) return;
    history.start = page.start;
    history.messages = page.messages.concat(history.messages);
    scheduleRender();
  } catch {
    // A later scroll can retry a failed page.
  } finally {
    history.pending = false;
  }
}
let sseReq = null;
let sseConnectTimer = null;
let sseInactivityTimer = null;
let sseReconnectTimer = null;
let lastSseState = null;
let lastSseSeq = null;
let lastSseInstance = null;
let sseForceFullResync = false;
const SSE_CONNECT_TIMEOUT_MS = 10000;
const SSE_INACTIVITY_TIMEOUT_MS = 40000;

function clearSseTimers() {
  if (sseConnectTimer) { clearTimeout(sseConnectTimer); sseConnectTimer = null; }
  if (sseInactivityTimer) { clearTimeout(sseInactivityTimer); sseInactivityTimer = null; }
  if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
}

function connectSse() {
  if (ui.closing) return;
  clearSseTimers();
  if (!(hubAuth.token && hubAuth.verified) && Date.now() >= hubAuth.missUntil) {
    // Find the hub's token (and have the hub prove it holds it) first, so the stream does not start with a
    // refused request or send the token to whatever took over the port.
    void ensureHubAuth().then(() => connectSse());
    return;
  }
  let disconnected = false;
  const reconnect = (delayMs = 2000) => {
    if (disconnected || ui.closing) return;
    disconnected = true;
    noteHubDisconnected();
    clearSseTimers();
    ui.connected = false;
    scheduleRender();
    sseReconnectTimer = setTimeout(() => { sseReconnectTimer = null; connectSse(); }, delayMs);
    sseReconnectTimer.unref?.();
  };
  try {
    const u = new URL(`${BASE_URL}/api/events?patch=1`);
    const canResume = !sseForceFullResync
      && lastSseState
      && Number.isSafeInteger(lastSseSeq)
      && lastSseSeq > 0
      && typeof lastSseInstance === 'string'
      && lastSseInstance.length > 0;
    if (canResume) {
      u.searchParams.set('sinceSeq', String(lastSseSeq));
      u.searchParams.set('sinceInstance', lastSseInstance);
    }
    sseForceFullResync = false;
    const transport = u.protocol === 'https:' ? https : http;
    const req = transport.get(u, { headers: hubAuthHeaders({ accept: 'text/event-stream' }) }, (res) => {
      if (sseConnectTimer) { clearTimeout(sseConnectTimer); sseConnectTimer = null; }
      const bumpInactivity = () => {
        if (sseInactivityTimer) clearTimeout(sseInactivityTimer);
        sseInactivityTimer = setTimeout(() => {
          sseInactivityTimer = null;
          req.destroy(new Error('SSE stream inactivity timeout'));
        }, SSE_INACTIVITY_TIMEOUT_MS);
        sseInactivityTimer.unref?.();
      };
      res.once('error', () => reconnect());
      // A broken socket closes an established response without emitting 'end'.
      res.once('close', () => reconnect());
      if (res.statusCode !== 200 || !/^text\/event-stream\b/i.test(res.headers['content-type'] || '')) {
        noteHubStatus(res.statusCode);
        res.destroy();
        reconnect();
        return;
      }
      ui.connected = true;
      bumpInactivity();
      res.setEncoding('utf8');
      // The hub sends the whole state, then only what changed (web/state-stream.js).
      const reader = createStateStreamReader({
        onResync: () => {
          sseForceFullResync = true;
          lastSseState = null;
          lastSseSeq = null;
          lastSseInstance = null;
          reconnect(350);
          req.destroy();
        },
        onState: (next) => {
          lastSseState = next;
          lastSseSeq = Number.isSafeInteger(next?.stateSeq) ? next.stateSeq : null;
          lastSseInstance = typeof next?.snapshotVersion?.instance === 'string' ? next.snapshotVersion.instance : null;
          applyHubState(next);
        },
      });
      if (canResume && typeof reader.seed === 'function') {
        reader.seed(lastSseState, lastSseSeq);
      }
      res.on('data', (chunk) => {
        bumpInactivity();
        reader.push(chunk);
      });
    });
    sseReq = req;
    sseConnectTimer = setTimeout(() => {
      sseConnectTimer = null;
      req.destroy(new Error('SSE connect timeout'));
    }, SSE_CONNECT_TIMEOUT_MS);
    sseConnectTimer.unref?.();
    req.once('error', () => reconnect());
  } catch {
    reconnect();
  }
}

// ---------------------------------------------------------------------------
// Interactive Actions (Synced Live to Server + TEHarness GUI)
// ---------------------------------------------------------------------------
function clearLeadUnread(lead) {
  if (!lead || !(lead.unread > 0)) return;
  lead.unread = 0;
  scheduleRender();
  apiCall(`/api/leads/${lead.id}`, 'PATCH', { clearUnread: true }).catch(() => {});
}

function getComposerPromptHistory(lead = targetLeadForComposer()) {
  const seen = new Set();
  const out = [];
  const pushUnique = (raw) => {
    const t = String(raw || '').trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  for (const entry of ui.history) {
    if (typeof entry === 'string') {
      pushUnique(entry);
    } else if (entry && (!lead || entry.leadId === lead.id)) {
      pushUnique(entry.text);
    }
  }
  const msgs = lead ? leadMessagesWithHistory(lead) : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.role === 'user' && m.kind !== 'worker-result' && m.text) pushUnique(m.text);
  }
  for (const entry of ui.history) {
    if (entry && typeof entry === 'object' && (!lead || entry.leadId !== lead.id)) {
      pushUnique(entry.text);
    }
  }
  return out;
}

// Keyboard navigation takes effect before the next key, including during a hub round trip.
// Write in navigation order so an older response cannot undo a later selection.
async function saveChatSelection(settings) {
  const selection = { ...pendingChatSelection, ...settings };
  pendingChatSelection = selection;
  scheduleRender();
  const write = chatSelectionSaved
    .catch(() => {})
    .then(() => apiCall('/api/settings', 'POST', settings, {}, { timeoutMs: 10000 }));
  chatSelectionSaved = write.catch(() => {});
  try {
    await write;
  } catch {
    // Recovery: clear pending selection cleanly on timeout/network error without deadlocking future writes.
  } finally {
    if (pendingChatSelection === selection) {
      pendingChatSelection = null;
      scheduleRender();
    }
  }
}

async function selectLead(leadId) {
  const prevMain = activeLead()?.id;
  if (prevMain && prevMain !== leadId) {
    ui.prevMainLeadId = prevMain;
    ui.justSwitchedLead = true;
  }
  ui.composerTarget = 'main';
  ui.sideEmptyFocused = false;
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  ui.scrollOffset = 0;
  ui.mainHasNewOutput = false;
  ui.selectedDiffIdx = 0;
  ui.selectedWorkerIdx = 0;
  const target = (ui.server?.leads || []).find((l) => l.id === leadId);
  if (target && target.unread > 0) clearLeadUnread(target);
  try {
    await saveChatSelection({ activeLeadId: leadId, workspaceId: target?.workspaceId });
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function swapSideToMain(sideId) {
  const prevMain = activeLead()?.id;
  const nextSide = prevMain && prevMain !== sideId ? [prevMain] : [];
  ui.composerTarget = 'main';
  ui.sideEmptyFocused = false;
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  ui.justSwitchedLead = false;
  ui.scrollOffset = 0;
  ui.mainHasNewOutput = false;
  ui.sideScrollOffset = 0;
  ui.sideHasNewOutput = false;
  ui.selectedWorkerIdx = 0;
  const target = (ui.server?.leads || []).find((l) => l.id === sideId);
  if (target && target.unread > 0) clearLeadUnread(target);
  try {
    await saveChatSelection({ activeLeadId: sideId, workspaceId: target?.workspaceId, sideLeadIds: nextSide });
    setToast('Swapped Side Chat ⇄ Main Lead', 'cyan', 2200);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function unpinSideChat() {
  ui.composerTarget = 'main';
  ui.sideEmptyFocused = false;
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  ui.justSwitchedLead = false;
  ui.sideScrollOffset = 0;
  ui.sideHasNewOutput = false;
  try {
    await saveChatSelection({ sideLeadIds: [] });
    setToast('Unpinned Side Chat · press Alt+P or /pin to pin a lead', 'sub', 2400);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function pinLeadToSide(lead, { restoreMainId = null } = {}) {
  if (!lead) return;
  const curSide = sideLeads()[0];
  if (curSide && curSide.id === lead.id && !restoreMainId) {
    return unpinSideChat();
  }
  const mainId = activeLead()?.id;
  const payload = { sideLeadIds: [lead.id] };
  if (lead.id === mainId) {
    const leads = orderedLeadsForNav();
    const fallbackMain = (restoreMainId && restoreMainId !== lead.id && leads.some((l) => l.id === restoreMainId))
      ? restoreMainId
      : (leads.find((l) => l.id !== lead.id)?.id || null);
    if (!fallbackMain) {
      setToast('Need at least 2 leads to pin one into Side Chat', 'amber', 2400);
      return;
    }
    payload.activeLeadId = fallbackMain;
    payload.workspaceId = leads.find(l => l.id === fallbackMain)?.workspaceId;
  }
  ui.composerTarget = 'main';
  ui.sideEmptyFocused = false;
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  ui.justSwitchedLead = false;
  ui.sideScrollOffset = 0;
  ui.sideHasNewOutput = false;
  ui.showSideChats = true;
  try {
    await saveChatSelection(payload);
    setToast(`Side Chat → ${lead.name}`, 'cyan', 2200);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function togglePinActiveOrNext() {
  const leads = orderedLeadsForNav();
  const main = activeLead();
  if (!main || leads.length < 2) {
    setToast('Spawn a second lead (Alt+N) to pin a Side Chat', 'amber', 2400);
    return;
  }
  if (ui.justSwitchedLead && ui.prevMainLeadId && ui.prevMainLeadId !== main.id && leads.some((l) => l.id === ui.prevMainLeadId)) {
    return pinLeadToSide(main, { restoreMainId: ui.prevMainLeadId });
  }
  const curSide = sideLeads()[0];
  if (curSide) {
    return unpinSideChat();
  }
  const other = leads.find((l) => l.id !== main.id);
  if (other) return pinLeadToSide(other);
}

async function toggleAutoManage() {
  const next = !ui.server?.autoManageLeads;
  try {
    await apiCall('/api/settings', 'POST', { autoManageLeads: next });
    setToast(next ? 'Manage My Leads ON (Auto-Coordinator active)' : 'Direct Leads Mode ON (manual per-lead steering)', next ? 'violet' : 'mint', 3000);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function patchTargetLead(patch, toastText) {
  const lead = targetLeadForComposer();
  if (!lead) return;
  try {
    await apiCall(`/api/leads/${lead.id}`, 'PATCH', patch);
    if (toastText) setToast(toastText, 'cyan', 2000);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

function teciApiOn(st = ui.server) {
  if (typeof st?.teciApiActive === 'boolean') return st.teciApiActive;
  const optedIn = st?.teciApiEnabled ?? st?.apiClient?.teciApiEnabled ?? st?.offloadPolicy?.teciApiEnabled
    ?? st?.doctrine?.optIns?.teciApi ?? ui.teloginsData?.teciApi?.enabled;
  return Boolean(optedIn) && !['frontier-only', 'local-only', 'teci-local'].includes(st?.offloadPolicy?.mode);
}

function offloadModalIdx() {
  return teciApiOn() ? 0 : 1;
}

// TECI API ON lets t(x) route checkable tasks to free hosted TECI ('auto'); OFF keeps every worker on the CLIs.
async function setOffloadMode(id) {
  const on = id === 'on';
  try {
    await apiCall('/api/settings', 'POST', { offloadMode: on ? 'auto' : 'frontier-only', teciApiEnabled: on });
    const tl = getTeloginsModel();
    const needsKey = on && !tl.keyConfigured && /toolsenabled\.ai/i.test(String(tl.engine?.teciApiUrl || 'https://toolsenabled.ai/api/v1/teci'));
    setToast(
      needsKey
        ? 'TECI API ON (0n until key set) · press Alt+A -> k · free key: toolsenabled.ai/account/#teci-api'
        : (on ? 'TECI API ON · free · t(x) picks which tasks (Alt+T · Alt+R)' : 'TECI API OFF · every worker runs on your CLI subscriptions'),
      needsKey ? 'amber' : (on ? 'mint' : 'amber'),
      needsKey ? 4200 : 2600,
    );
    scheduleRender();
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

function toggleTeciApi() {
  return setOffloadMode(teciApiOn() ? 'off' : 'on');
}

async function setTxPreset(preset) {
  try {
    await apiCall('/api/tx', 'POST', { preset, manualOverrideEnabled: false });
    setToast(`t(x) preset → ${preset}`, 'violet', 2600);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function cycleTxPreset() {
  const cur = ui.server?.activationLayer?.preset || 'auto';
  const ids = TX_PRESETS.map((p) => p.id);
  const next = ids[(ids.indexOf(cur) + 1) % ids.length];
  return setTxPreset(next);
}

async function toggleTxRisk() {
  const cur = ui.server?.activationLayer?.riskContext || 'standard';
  const next = cur === 'high-stakes' ? 'standard' : 'high-stakes';
  try {
    await apiCall('/api/tx', 'POST', { riskContext: next });
    setToast(
      next === 'high-stakes'
        ? 'High-Stakes risk: t(x) woke Frontier & gated TECI offload'
        : 'Standard risk: t(x) restored balanced offload',
      next === 'high-stakes' ? 'amber' : 'mint',
      3000
    );
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

function workersViewLead() {
  return targetLeadForComposer() || activeLead();
}

async function dispatchWorker(kind = 'teci', opts = {}) {
  const lead = workersViewLead();
  if (!lead) {
    setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
    return;
  }
  if (kind === 'teci' && !hostedWorkerEnabled()) {
    setToast('Hosted workers require Live CLI and opt-in · use d for a local worker', 'amber', 3000);
    return;
  }
  const allowed = getAllowedDispatchWorkerComputersForLead(lead, kind);
  const computerId = opts.computerId ?? allowed.find(c => c.id === 'auto')?.id ?? allowed.find(c => c.id === lead.computerId)?.id ?? allowed[0]?.id;
  const targetComp = allowed.find(c => c.id === computerId);
  if (!targetComp) return setToast('No eligible worker computer selected', 'amber');
  const ws = workspaceForLead(getWorkspacesList(), lead);
  const resolvedFolder = targetComp.id === 'auto'
    ? undefined
    : (targetComp.isConnectWorker
      ? workspaceFolderForComputer(ws, targetComp.id, targetComp.folder || '')
      : (opts.folder || workspaceFolderForComputer(ws, targetComp.id, lead.workspace)));
  const payload = { kind, ...opts, ...(resolvedFolder ? { folder: resolvedFolder } : {}), computerId, workspaceId: lead.workspaceId };
  try {
    const data = await apiCall(`/api/leads/${lead.id}/dispatch-worker`, 'POST', payload);
    const w = data.worker || {};
    const compLbl = w.computerName || w.computerId || opts.computerId || '';
    const where = compLbl && compLbl !== 'local' ? ` on @${compLbl}` : '';
    const modeNote = w.preview ? ' (preview only)' : '';
    setToast(
      kind === 'teci'
        ? `Dispatched hosted TECI worker${where}${modeNote}`
        : `Dispatched worker${where} on ${lead.name}${modeNote}`,
      w.preview ? 'amber' : (kind === 'teci' ? 'teal' : 'cyan'),
      3000
    );
  } catch (e) {
    setToast(`Worker blocked: ${e.message}`, 'rose', 3800);
  }
}

async function stopWorkerAction(lead, worker) {
  if (!lead || !worker) return;
  try {
    await apiCall(`/api/leads/${lead.id}/workers/${worker.id}/stop`, 'POST', { reason: 'Stopped from TEHarness TUI' });
    setToast(`■ Stopped worker "${worker.name}"`, 'amber', 2600);
  } catch (e) {
    setToast(`Stop worker failed: ${e.message}`, 'rose', 2800);
  }
}

async function submitFeedbackAction(rawMsg) {
  const txt = String(rawMsg || '').trim();
  if (!txt) {
    setToast('Usage: /feedback <message> (anonymous · saved locally for support@toolsenabled.ai)', 'amber', 3200);
    return;
  }
  try {
    const data = await apiCall('/api/feedback', 'POST', { message: txt, surface: 'tui' });
    setToast(`Feedback saved locally (${data.to || 'support@toolsenabled.ai'}) ✓`, 'mint', 3200);
  } catch (e) {
    setToast(`Feedback failed: ${e.message}`, 'rose', 3000);
  }
}

// "Connect this computer" for the TUI: the same hub route the GUI button uses. The code stays on screen
// (as a long toast) and is re-checked every 2 s until it is approved, declined or expires.
let connectThisTimer = null;
function showConnectPairing(pairing) {
  clearTimeout(connectThisTimer);
  if (!pairing) return;
  const code = String(pairing.code || '').replace(/^(.{4})(.{4})$/, '$1-$2');
  if (pairing.state === 'waiting') {
    setToast(`Connect: approve code ${code} at ${pairing.approveUrl} (waiting…)`, 'white', 4000);
    connectThisTimer = setTimeout(async () => {
      try { showConnectPairing((await apiCall('/api/connect/this-computer')).pairing); }
      catch (e) { setToast(`Connect: could not check the request (${e.message})`, 'amber', 3000); }
    }, 2000);
    connectThisTimer.unref?.();
  } else if (pairing.state === 'connected') {
    setToast('Connect: this computer is connected. Turn on TEHarness Connect in Accounts to reach your other computers.', 'mint', 5000);
  } else {
    setToast(`Connect: ${pairing.state === 'declined' ? 'the request was declined' : 'the code expired'}. Run /connect again.`, 'amber', 4000);
  }
}

async function connectThisComputerAction(arg) {
  try {
    if (String(arg || '').trim() === 'status') {
      const data = await apiCall('/api/connect/this-computer');
      const relay = data.relay || {};
      setToast(`Connect: this computer ${data.thisComputer?.status || 'unknown'} · relay ${relay.running ? `on (${relay.url})` : relay.needsRelayUrl ? 'needs your relay address' : 'off'}`, 'white', 4000);
      return;
    }
    showConnectPairing((await apiCall('/api/connect/this-computer', 'POST', {})).pairing);
  } catch (e) {
    setToast(e.code === 'already_connected' ? 'Connect: this computer is already connected (/connect status).' : `Connect failed: ${e.message}`,
      e.code === 'already_connected' ? 'white' : 'rose', 3500);
  }
}

function openWorkspaceEditor(ws, initial = {}) {
  const computerId = ws ? ws.computerId : (initial.computerId || 'local');
  const draft = {
    id: ws?.id || 'ws-' + randomUUID(), name: ws?.name || initial.name || '',
    ws, folderMode: ws ? 'keep' : initial.mode || 'keep',
    path: initial.path || '', computerId, index: 0,
    knowledgeMode: ws ? (ws.policy?.knowledgeMode || ws.knowledgeMode || (ws.isolatedKnowledge ? 'isolated' : 'host')) : 'isolated',
    vaultScope: ws ? (ws.policy?.vaultScope || ws.vaultScope || (ws.isolatedVault ? 'workspace' : 'shared')) : 'shared',
    isolatedVault: ws?.isolatedVault === true,
    isolationMode: ws?.isolationMode || 'standard',
    passkeySharing: ws?.policy?.passkeySharing || ws?.passkeySharing || 'inherit',
    computerCardIsolation: ws?.policy?.computerCardIsolation || ws?.computerCardIsolation || 'auto',
    folderAccess: ws?.policy?.folderAccess || ws?.folderAccess || (ws?.folderScope === 'restricted' ? 'workspace' : 'open'),
    crossComputerAccess: ws?.policy?.crossComputerAccess || ws?.crossComputerAccess || 'workspace',
    boardSharing: ws?.policy?.boardSharing || ws?.boardSharing || 'shared',
    attached: new Map(workspaceMembers(ws || {computerId}).map(m => [m.computerId, m.allowWorkers !== false])),
    hosts: computerInventory(getComputersList(), [], ws),
  };
  ui.workspaceDraft = draft;
  ui.modal = 'workspace-edit';
  scheduleRender();
  if (ws?.managedBy === 'tesi') return;
  apiCall(ws ? '/api/connected-computers?workspaceId=' + encodeURIComponent(ws.id) : '/api/connected-computers').then(data => {
    if (ui.workspaceDraft !== draft || ui.modal !== 'workspace-edit') return;
    if (!Array.isArray(data.devices)) throw new Error('Could not load connected computers');
    const selected = draft.hosts[draft.index - 3]?.id;
    draft.hosts = computerInventory(getComputersList(), data.devices, ws);
    if (selected) draft.index = Math.max(0, draft.hosts.findIndex(c => c.id === selected) + 3);
    scheduleRender();
  }).catch(e => setToast(e.message, 'amber'));
}

async function saveWorkspace(draft) {
  if (draft.saving) return;
  if (!draft.name.trim()) return setToast('Enter a workspace name', 'amber');
  if (draft.ws?.managedBy === 'tesi') return;
  if (draft.folderMode !== 'keep' && !draft.path.trim()) return setToast('Enter a folder path', 'amber');
  draft.saving = true;
  try {
    const computers = Array.from(draft.attached, ([computerId, allowWorkers]) => ({computerId, allowWorkers}));
    const scopesLocked = workspaceConnectorScopesLocked(draft.ws, draft.isolationMode);
    await apiCall('/api/workspaces', 'POST', {
      action: 'upsert', id: draft.id, name: draft.name.trim(),
      folderAction: draft.folderMode === 'keep' ? undefined : {mode: draft.folderMode, computerId: draft.computerId, path: draft.path.trim()},
      computerId: draft.computerId, computers,
      knowledgeMode: scopesLocked ? 'isolated' : draft.knowledgeMode,
      vaultScope: scopesLocked ? 'workspace' : (draft.vaultScope || 'shared'),
      isolatedVault: !scopesLocked ? (draft.vaultScope === 'workspace') : undefined,
      isolationMode: draft.isolationMode,
      passkeySharing: draft.passkeySharing || 'inherit',
      computerCardIsolation: draft.computerCardIsolation || 'auto',
      folderAccess: scopesLocked ? 'workspace' : (draft.folderAccess || 'open'),
      crossComputerAccess: scopesLocked ? 'workspace' : (draft.crossComputerAccess || 'workspace'),
      boardSharing: scopesLocked ? 'workspace' : (draft.boardSharing || 'shared'),
      hostMcps: scopesLocked ? 'workspace' : (draft.boardSharing || 'shared'),
    });
    if (ui.workspaceDraft === draft && ui.modal === 'workspace-edit') ui.modal = null;
    setToast(`Saved workspace "${draft.name}"`, 'mint');
  } catch (e) { setToast(e.message, 'rose'); }
  finally { draft.saving = false; scheduleRender(); }
}

async function switchWorkspace(ws, folder) {
  const lead = activeLead();
  if (!lead) return setToast('Select a lead to move', 'amber');
  try {
    const computerId = workspaceSwitchComputer(
      ws,
      lead,
      getComputersList(),
      ui.server?.fleet?.computers || [],
      [...spawnConnectDevices.values(), ...(ui.systemConnectDevices || [])]
    );
    if (!computerId || (folder && folder.computerId !== computerId)) return setToast('No worker computers available', 'amber');
    await apiCall(`/api/leads/${lead.id}`, 'PATCH', {workspaceId: ws.id, computerId, ...(folder && {workspace:folder.path})});
    ui.modal = null;
    setToast(`Moved ${lead.name} to ${ws.name}`, 'mint');
  } catch (e) { setToast(e.message, 'rose'); }
}

function resolveIsolationTargetWorkspace(explicitWsId = null) {
  const workspaces = Array.isArray(ui.server?.workspaces) ? ui.server.workspaces : [];
  if (!workspaces.length) return null;
  if (explicitWsId) {
    const q = String(explicitWsId).trim().toLowerCase();
    const byId = workspaces.find((w) => String(w.id || '').toLowerCase() === q);
    if (byId) return byId;
    const byName = workspaces.find((w) => String(w.name || '').toLowerCase() === q);
    if (byName) return byName;
    return null;
  }
  const lead = activeLead();
  const leadWs = lead ? workspaceForLead(lead, workspaces) : null;
  return leadWs
    || workspaces.find((w) => w.id === ui.server?.defaultWorkspaceId)
    || workspaces[0]
    || null;
}

async function openWorkspaceIsolationModal(explicitWsId = null) {
  const ws = resolveIsolationTargetWorkspace(explicitWsId);
  if (!ws) return setToast(explicitWsId ? `Workspace "${explicitWsId}" not found` : 'No workspace found — create one with /workspace add', 'amber');
  const iso = resolveWorkspaceIsolation(ws);
  const tiers = ['standard', 'encrypted-folder', 'microvm-luks2'];
  const draft = {
    wsId: ws.id,
    wsName: ws.name || ws.id,
    ws,
    index: 0,
    saving: false,
    loading: true,
    knowledgeMode: iso.knowledgeMode,
    tevaultMode: iso.tevaultMode,
    teloginsMode: iso.teloginsMode,
    encryptionMode: iso.encryptionMode,
    passkeySharing: iso.passkeySharing,
    minEncRank: Math.max(0, tiers.indexOf(iso.encryptionMode)),
    locked: iso.locked,
    selectedAccounts: new Set(iso.teloginsAccounts || []),
    computers: [],
    accounts: [],
  };
  ui.isolationDraft = draft;
  ui.modal = 'workspace-isolation';
  scheduleRender();
  try {
    const data = await apiCall(`/api/workspaces/${encodeURIComponent(ws.id)}/isolation`);
    if (ui.isolationDraft !== draft || ui.modal !== 'workspace-isolation') return;
    if (data?.isolation) {
      draft.knowledgeMode = data.isolation.knowledgeMode;
      draft.tevaultMode = data.isolation.tevaultMode;
      draft.teloginsMode = data.isolation.teloginsMode;
      draft.encryptionMode = data.isolation.encryptionMode;
      draft.passkeySharing = data.isolation.passkeySharing;
      draft.minEncRank = Math.max(0, tiers.indexOf(data.isolation.encryptionMode));
      draft.locked = data.isolation.locked || draft.locked;
      draft.selectedAccounts = new Set(data.isolation.teloginsAccounts || []);
    }
    draft.computers = Array.isArray(data?.computers) ? data.computers : [];
    draft.accounts = Array.isArray(data?.availableAccounts) ? data.availableAccounts : [];
    draft.loading = false;
    scheduleRender();
  } catch (e) {
    if (ui.isolationDraft === draft) {
      draft.loading = false;
      scheduleRender();
    }
    setToast(e.message, 'amber');
  }
}

async function saveWorkspaceIsolation(draft) {
  if (!draft || draft.saving) return;
  draft.saving = true;
  scheduleRender();
  try {
    const res = await apiCall(`/api/workspaces/${encodeURIComponent(draft.wsId)}/isolation`, 'PATCH', {
      knowledgeMode: draft.knowledgeMode,
      tevaultMode: draft.tevaultMode,
      teloginsMode: draft.teloginsMode,
      teloginsAccounts: [...draft.selectedAccounts],
      encryptionMode: draft.encryptionMode,
      passkeySharing: draft.passkeySharing,
    });
    if (ui.isolationDraft === draft && ui.modal === 'workspace-isolation') ui.modal = null;
    setToast(`Saved: ${formatWorkspaceIsolationSummary(res?.workspaceName || draft.wsName, res?.isolation || draft)}`, 'mint', 4000);
  } catch (e) {
    setToast(e.message, 'rose', 4000);
  } finally {
    draft.saving = false;
    scheduleRender();
  }
}

async function handleIsolationCommand(argText) {
  const parsed = parseIsolationCommandArgs(argText);
  if (!parsed.ok) return setToast(parsed.error, 'amber', 4500);
  const ws = resolveIsolationTargetWorkspace(parsed.workspaceId);
  if (!ws) {
    return setToast(parsed.workspaceId
      ? `Workspace "${parsed.workspaceId}" not found`
      : 'No workspace found — create one with /workspace add', 'amber');
  }
  if (parsed.action === 'open') {
    await openWorkspaceIsolationModal(ws.id);
    return;
  }
  if (parsed.action === 'status') {
    try {
      const data = await apiCall(`/api/workspaces/${encodeURIComponent(ws.id)}/isolation`);
      setToast(formatWorkspaceIsolationSummary(data?.workspaceName || ws.name, data?.isolation || resolveWorkspaceIsolation(ws)), 'mint', 4500);
    } catch {
      setToast(formatWorkspaceIsolationSummary(ws.name, resolveWorkspaceIsolation(ws)), 'mint', 4500);
    }
    return;
  }
  try {
    const res = await apiCall(`/api/workspaces/${encodeURIComponent(ws.id)}/isolation`, 'PATCH', parsed.patch);
    setToast(`Updated: ${formatWorkspaceIsolationSummary(res?.workspaceName || ws.name, res?.isolation || resolveWorkspaceIsolation(ws))}`, 'mint', 4200);
  } catch (e) {
    setToast(e.message, 'rose', 4200);
  }
}

function workspaceIsolationModalKey(str, key) {
  const d = ui.isolationDraft;
  if (!d || d.saving) return;
  const workspaces = Array.isArray(ui.server?.workspaces) ? ui.server.workspaces : [];
  const showAccounts = d.teloginsMode === 'workspace' && Array.isArray(d.accounts) && d.accounts.length > 0;
  const count = 6 + (showAccounts ? d.accounts.length : 0);
  if (key.name === 'return') return void saveWorkspaceIsolation(d);
  if (key.name === 'tab') {
    d.index = (d.index + (key.shift ? -1 : 1) + count) % count;
    scheduleRender();
    return;
  }
  const nav = menuNavIndex(key.name, d.index, count);
  if (nav !== null) {
    d.index = nav;
    scheduleRender();
    return;
  }
  const isCycle = ['left', 'right', 'space'].includes(key.name) || str === ' ';
  if (!isCycle) return;
  const step = key.name === 'left' ? -1 : 1;
  if (d.index === 0 && workspaces.length > 1) {
    const cur = Math.max(0, workspaces.findIndex((w) => w.id === d.wsId));
    const nextWs = workspaces[(cur + step + workspaces.length) % workspaces.length];
    if (nextWs) void openWorkspaceIsolationModal(nextWs.id);
  } else if (d.index === 1) {
    if (!d.locked?.knowledge) d.knowledgeMode = d.knowledgeMode === 'isolated' ? 'host' : 'isolated';
  } else if (d.index === 2) {
    if (!d.locked?.tevault) d.tevaultMode = d.tevaultMode === 'isolated' ? 'host' : 'isolated';
  } else if (d.index === 3) {
    d.teloginsMode = d.teloginsMode === 'workspace' ? 'all' : 'workspace';
    if (d.teloginsMode !== 'workspace' && d.index >= 6) d.index = 3;
  } else if (d.index === 4) {
    const tiers = ['standard', 'encrypted-folder', 'microvm-luks2'];
    const allowed = tiers.slice(d.minEncRank);
    const curIdx = Math.max(0, allowed.indexOf(d.encryptionMode));
    d.encryptionMode = allowed[(curIdx + step + allowed.length) % allowed.length];
  } else if (d.index === 5) {
    const opts = ['inherit', 'on', 'off'];
    const curIdx = Math.max(0, opts.indexOf(d.passkeySharing || 'inherit'));
    d.passkeySharing = opts[(curIdx + step + opts.length) % opts.length];
  } else if (showAccounts && d.index >= 6) {
    const acc = d.accounts[d.index - 6];
    if (acc?.id) {
      if (d.selectedAccounts.has(acc.id)) d.selectedAccounts.delete(acc.id);
      else d.selectedAccounts.add(acc.id);
    }
  }
  scheduleRender();
}

function safeComputerDisplayName(...values) {
  for (const value of values) {
    const name = String(value || '').trim();
    if (name && !/^(?:pair-[0-9a-f]{32}|device-[0-9a-f]{24}|dev-[0-9a-f]{24})$/i.test(name)) return name;
  }
  return 'Connected computer';
}

function buildComputersModalRows(fleetData = null, connectedDevices = null) {
  const fleet = fleetData || ui.server?.fleet || {};
  const fleetComps = Array.isArray(fleet.computers) ? fleet.computers : [];
  const connDevices = Array.isArray(connectedDevices) ? connectedDevices : [];
  const sshComps = getComputersList();
  const localSsh = sshComps.find((c) => c.id === 'local');
  const localFleet = fleetComps.find((c) => c.computerId === fleet.localComputerId || c.transport === 'local');
  const localConn = connDevices.find((d) => d.id === 'local');
  const localPolicy = localFleet?.policyAllowWorkers !== undefined
    ? localFleet.policyAllowWorkers !== false
    : (localConn?.allowWorkers !== undefined ? localConn.allowWorkers !== false : (localSsh?.allowWorkers !== false));
  const localEffective = localFleet ? localFleet.allowWorkers !== false : localPolicy;

  const rows = [{
    id: 'local',
    computerId: localFleet?.computerId || fleet.localComputerId || 'local',
    pairId: null,
    name: safeComputerDisplayName(localFleet?.label, localConn?.name, localSsh?.name, 'This computer'),
    platform: localFleet?.platform || process.platform,
    transport: 'local',
    status: 'online',
    folder: localFleet?.folder || null,
    allowWorkers: localEffective,
    policyAllowWorkers: localPolicy,
    deviceWorkAllowed: localEffective,
    kind: 'local',
  }];

  const connByPair = new Map(connDevices.filter((d) => d?.id && d.id !== 'local').map((d) => [d.id, d]));
  const seenPairs = new Set();

  for (const fc of fleetComps) {
    if (!fc || fc.computerId === (localFleet?.computerId || fleet.localComputerId) || fc.transport === 'local') continue;
    const pairId = fc.connectedPairId || (String(fc.computerId || '').startsWith('pair-') ? fc.computerId : null);
    if (!pairId || seenPairs.has(pairId)) continue;
    const conn = pairId ? connByPair.get(pairId) : null;
    if (pairId) seenPairs.add(pairId);
    const policyAllow = fc.policyAllowWorkers !== undefined
      ? fc.policyAllowWorkers !== false
      : (conn?.allowWorkers !== undefined ? conn.allowWorkers !== false : fc.allowWorkers !== false);
    const effectiveAllow = fc.allowWorkers !== false && (conn ? conn.workAllowed !== false : true);
    rows.push({
      id: pairId || fc.computerId,
      computerId: fc.computerId,
      pairId,
      name: safeComputerDisplayName(conn?.name, fc.label, fc.name),
      platform: fc.platform || conn?.platform || 'linux',
      transport: pairId ? 'ToolsEnabled Connect' : (fc.transport || 'ToolsEnabled Connect'),
      status: conn?.status || fc.status || 'connected',
      folder: fc.folder || conn?.folder || null,
      allowWorkers: effectiveAllow,
      policyAllowWorkers: policyAllow,
      deviceWorkAllowed: fc.deviceWorkAllowed !== undefined ? fc.deviceWorkAllowed : (conn?.deviceWorkAllowed ?? effectiveAllow),
      kind: 'fleet',
    });
  }

  for (const d of connDevices) {
    if (!d || d.id === 'local' || seenPairs.has(d.id)) continue;
    const policyAllow = d.allowWorkers !== undefined ? d.allowWorkers !== false : d.workAllowed !== false;
    const effectiveAllow = d.workAllowed === true;
    rows.push({
      id: d.id,
      computerId: '',
      pairId: d.id.startsWith('pair-') ? d.id : null,
      name: safeComputerDisplayName(d.name),
      platform: d.platform || 'linux',
      transport: d.transport === 'local' ? 'local' : 'ToolsEnabled Connect',
      status: d.status || 'connected',
      folder: d.folder || null,
      allowWorkers: effectiveAllow,
      policyAllowWorkers: policyAllow,
      deviceWorkAllowed: d.deviceWorkAllowed ?? effectiveAllow,
      kind: 'fleet',
    });
  }

  return rows;
}

async function refreshComputersModal({ reconcile = false, silent = false } = {}) {
  if (!silent) ui.computersModalLoading = true;
  ui.computersModalError = null;
  scheduleRender();
  try {
    if (reconcile) {
      await apiCall('/api/fleet', 'POST', { action: 'reconcile' }).catch(() => null);
    }
    const [fleetRes, connRes] = await Promise.all([
      apiCall('/api/fleet', 'GET').catch(() => null),
      apiCall('/api/connected-computers').catch(() => null),
    ]);
    if (Array.isArray(connRes?.devices)) {
      ui.lastConnectedDevices = connRes.devices;
    }
    ui.computersModalData = buildComputersModalRows(fleetRes?.fleet || null, connRes?.devices || ui.lastConnectedDevices || null);
    if (ui.computersModalData.length) {
      ui.modalIdx = Math.max(0, Math.min(ui.computersModalData.length - 1, ui.modalIdx));
    }
  } catch (err) {
    ui.computersModalError = err.message || 'Could not load computers';
  } finally {
    ui.computersModalLoading = false;
    scheduleRender();
  }
}

async function openPasskeyModal() {
  ui.modal = 'passkey';
  ui.modalIdx = 0;
  ui.passkeyModalError = null;
  ui.passkeyModalLoading = true;
  scheduleRender();
  await refreshPasskeyModal();
}

let passkeyMutationGen = 0;
async function refreshPasskeyModal({ silent = false } = {}) {
  if (!silent) ui.passkeyModalLoading = true;
  ui.passkeyModalError = null;
  const startGen = passkeyMutationGen;
  scheduleRender();
  try {
    const res = await apiCall('/api/passkey-sharing', 'GET');
    if (res?.passkeySharing) {
      if (!ui.passkeyModalBusy && passkeyMutationGen === startGen) {
        ui.passkeyModalData = res.passkeySharing;
        if (ui.server) ui.server.passkeySharing = res.passkeySharing;
        const list = res.passkeySharing.scopeMode === 'workspaces'
          ? (Array.isArray(res.passkeySharing.workspaces) ? res.passkeySharing.workspaces : [])
          : (Array.isArray(res.passkeySharing.devices) ? res.passkeySharing.devices : []);
        if (list.length) ui.modalIdx = Math.max(0, Math.min(list.length - 1, ui.modalIdx));
      } else if (!ui.passkeyModalData) {
        ui.passkeyModalData = res.passkeySharing;
        syncPasskeyModalFromState(ui.server);
      }
    }
  } catch (err) {
    ui.passkeyModalError = err.message || 'Could not load passkey sharing status';
  } finally {
    ui.passkeyModalLoading = false;
    scheduleRender();
  }
}

function applyOptimisticPasskeyMutation(body) {
  if (!ui.server) return;
  const prevPk = ui.server.passkeySharing || ui.passkeyModalData || {
    enabled: false,
    scopeMode: 'computers',
    sourceComputerId: 'auto',
    targetComputerIds: ['local'],
    targetWorkspaceIds: [],
    effectiveTargetComputerIds: ['local'],
    activeTargets: [],
  };
  let nextEnabled = Boolean(prevPk.enabled);
  let nextScope = prevPk.scopeMode === 'workspaces' ? 'workspaces' : 'computers';
  let nextSource = prevPk.sourceComputerId || 'auto';
  let nextTargets = [...(prevPk.targetComputerIds || [])];
  let nextWorkspaces = [...(prevPk.targetWorkspaceIds || [])];
  const act = String(body?.action || '').toLowerCase();
  if (act === 'set-enabled' || act === 'toggle-enabled') {
    nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : !nextEnabled;
  } else if (act === 'set-scope-mode' || act === 'toggle-scope-mode') {
    nextScope = body.scopeMode
      ? (String(body.scopeMode).startsWith('workspace') ? 'workspaces' : 'computers')
      : (nextScope === 'workspaces' ? 'computers' : 'workspaces');
  } else if (act === 'set-source' && body.sourceComputerId) {
    nextSource = String(body.sourceComputerId);
  } else if ((act === 'toggle-target' || act === 'set-target') && (body.computerId || body.id)) {
    const cid = String(body.computerId || body.id);
    const has = nextTargets.includes(cid);
    const want = typeof body.enabled === 'boolean' ? body.enabled : !has;
    if (want && !has) nextTargets.push(cid);
    else if (!want) nextTargets = nextTargets.filter((x) => x !== cid);
  } else if ((act === 'toggle-workspace' || act === 'set-workspace') && (body.workspaceId || body.id)) {
    const raw = String(body.workspaceId || body.id);
    const matchWs = getWorkspacesList().find((w) => w && (w.id === raw || String(w.name || '').toLowerCase() === raw.toLowerCase()));
    const wid = matchWs ? matchWs.id : raw;
    const has = nextWorkspaces.includes(wid);
    const want = typeof body.enabled === 'boolean' ? body.enabled : !has;
    if (want && !has) nextWorkspaces.push(wid);
    else if (!want) nextWorkspaces = nextWorkspaces.filter((x) => x !== wid);
  }
  const effTargets = nextScope === 'workspaces'
    ? [...new Set(
        getWorkspacesList()
          .filter((w) => w && w.passkeySharing !== 'off' && (w.passkeySharing === 'on' || nextWorkspaces.includes(w.id)))
          .flatMap((w) => Array.isArray(w.computers)
            ? w.computers.filter((m) => m?.computerId && m.allowWorkers !== false).map((m) => m.computerId)
            : [w.computerId || 'local'])
      )]
    : [...nextTargets];
  ui.server = {
    ...ui.server,
    passkeySharing: {
      ...prevPk,
      enabled: nextEnabled,
      scopeMode: nextScope,
      sourceComputerId: nextSource,
      targetComputerIds: nextTargets,
      targetWorkspaceIds: nextWorkspaces,
      effectiveTargetComputerIds: effTargets,
    },
  };
  syncPasskeyModalFromState(ui.server);
}

let passkeyMutationChain = Promise.resolve();
async function mutatePasskeySharing(body, toastLabel = null) {
  const backupServerPk = ui.server?.passkeySharing ? structuredClone(ui.server.passkeySharing) : null;
  const backupModalPk = ui.passkeyModalData ? structuredClone(ui.passkeyModalData) : null;
  passkeyMutationGen += 1;
  applyOptimisticPasskeyMutation(body);
  ui.passkeyModalBusy = true;
  scheduleRender();
  const run = passkeyMutationChain.catch(() => {}).then(async () => {
    const res = await apiCall('/api/passkey-sharing', 'POST', body);
    const isLatest = passkeyMutationChain === run;
    if (res?.passkeySharing && isLatest) {
      ui.passkeyModalData = res.passkeySharing;
      if (ui.server) ui.server.passkeySharing = res.passkeySharing;
      const list = res.passkeySharing.scopeMode === 'workspaces'
        ? (Array.isArray(res.passkeySharing.workspaces) ? res.passkeySharing.workspaces : [])
        : (Array.isArray(res.passkeySharing.devices) ? res.passkeySharing.devices : []);
      if (list.length) ui.modalIdx = Math.max(0, Math.min(list.length - 1, ui.modalIdx));
    }
    if (isLatest && ui.modal === 'computers') await refreshComputersModal({ silent: true });
    if (toastLabel) setToast(toastLabel, 'mint', 2800);
    else if (res?.passkeySharing && isLatest) {
      const rpk = res.passkeySharing;
      const scopeDesc = rpk.scopeMode === 'workspaces'
        ? `${(rpk.targetWorkspaceIds || []).length} workspace(s)`
        : `${(rpk.targetComputerIds || []).length} target(s)`;
      setToast(`Passkey sharing: ${rpk.enabled ? 'ON' : 'OFF'} · ${scopeDesc}`, rpk.enabled ? 'mint' : 'amber', 2800);
    }
  });
  passkeyMutationChain = run;
  try {
    await run;
  } catch (err) {
    if (passkeyMutationChain === run) {
      if (ui.server && backupServerPk) ui.server = { ...ui.server, passkeySharing: backupServerPk };
      if (backupModalPk) ui.passkeyModalData = backupModalPk;
    }
    setToast(`Passkey update failed: ${err.message}`, 'rose', 3200);
  } finally {
    if (passkeyMutationChain === run) ui.passkeyModalBusy = false;
    scheduleRender();
  }
}

let viewPasskeyStateDir = null;
let viewPasskeyCfg = { enabled: false, allowedTargets: [] };
let viewPasskeyBridge = null;

function localViewComputerIdentity() {
  try {
    const grant = readGrant({ stateDir: connectStateDir() });
    if (!grant) return {};
    return {
      stableComputerId: grant.pairId || null,
      stableDeviceId: grant.deviceId || null,
      stableComputerName: grant.name || null,
    };
  } catch {
    return {};
  }
}

function ensureViewPasskeyBridge() {
  if (SNAPSHOT_SIZE) return;
  if (!viewPasskeyCfg.enabled) {
    if (viewPasskeyBridge) {
      const prev = viewPasskeyBridge;
      viewPasskeyBridge = null;
      void prev.stop().catch(() => {});
    }
    return;
  }
  if (!viewPasskeyBridge) {
    const stableIdentity = localViewComputerIdentity();
    viewPasskeyBridge = createViewPasskeyClientBridge({
      hubUrl: BASE_URL,
      hubHeaders: () => hubAuthHeaders(),
      ...stableIdentity,
      getConfig: () => viewPasskeyCfg,
      onTouchChange: ({ touchRequired, touchLine }) => {
        if (touchRequired) {
          setToast(`◆ ${touchLine || 'Touch your security key to continue'}`, 'amber', 8000);
          scheduleRender();
        }
      },
    });
    viewPasskeyBridge.start();
  } else {
    viewPasskeyBridge.wake();
  }
}

function toggleLocalViewPasskeyShare(explicit = null) {
  try {
    if (!viewPasskeyStateDir) viewPasskeyStateDir = resolveHarnessStateDir();
    const next = typeof explicit === 'boolean' ? explicit : !viewPasskeyCfg.enabled;
    viewPasskeyCfg = writeViewPasskeyConfig(viewPasskeyStateDir, { enabled: next });
    ensureViewPasskeyBridge();
    setToast(`This view computer passkey share → ${next ? 'ON' : 'OFF'}`, next ? 'mint' : 'amber', 3000);
    scheduleRender();
  } catch (err) {
    setToast(`Could not save local passkey share: ${err.message}`, 'rose', 3200);
  }
}

async function openComputersModal() {
  ui.modal = 'computers';
  ui.modalIdx = 0;
  ui.modalQuery = '';
  ui.computersModalError = null;
  ui.computersModalData = buildComputersModalRows(null, ui.lastConnectedDevices || ui.systemConnectDevices || null);
  scheduleRender();
  await refreshComputersModal();
}

async function toggleComputerWorkerMode(row, explicitAllow = null) {
  if (!row || ui.computersModalBusyId) return;
  const currentAllow = row.policyAllowWorkers !== false;
  const nextAllow = typeof explicitAllow === 'boolean' ? explicitAllow : !currentAllow;
  const prevPolicy = row.policyAllowWorkers;
  const prevEffective = row.allowWorkers;
  row.policyAllowWorkers = nextAllow;
  row.allowWorkers = nextAllow ? (row.deviceWorkAllowed !== false) : false;
  ui.computersModalBusyId = row.id;
  scheduleRender();
  try {
    const res = await apiCall('/api/computers', 'POST', {
      action: 'set-allow-workers',
      id: row.id,
      ...(row.computerId ? { computerId: row.computerId } : {}),
      ...(row.pairId ? { pairId: row.pairId } : {}),
      allowWorkers: nextAllow,
    });
    ui.systemConnectLoadedAt = 0;
    ui.computersModalBusyId = null;
    await refreshComputersModal({ silent: true });
    if (ui.view === 'system') void fetchSystemConnectedComputers(true);
    const roleMsg = res?.policyAllowWorkers === false
      ? 'Viewer only (no workers)'
      : (res?.effectiveAllowWorkers === false ? 'Work computer (device work off)' : 'Work computer (workers allowed)');
    setToast(`${row.name} → ${roleMsg}`, res?.policyAllowWorkers === false ? 'amber' : 'mint', 3200);
  } catch (err) {
    row.policyAllowWorkers = prevPolicy;
    row.allowWorkers = prevEffective;
    setToast(`Could not update ${row.name}: ${err.message}`, 'rose', 3400);
  } finally {
    ui.computersModalBusyId = null;
    scheduleRender();
  }
}

function workspaceMenuLines(items, index, height) {
  const limit = Math.max(1, height - 9);
  const start = Math.max(0, index - limit + 1);
  return items.slice(start, start + limit).map((label, i) => (start + i === index ? '▸ ' : '  ') + label);
}

function workspaceEditorKey(str, key) {
  const d = ui.workspaceDraft;
  if (d.saving) return;
  const folders = workspaceFolders(d.ws);
  const managed = d.ws?.managedBy === 'tesi';
  const knowledgeIdx = managed ? -1 : 3 + d.hosts.length;
  const isolationIdx = managed ? -1 : 4 + d.hosts.length;
  const vaultIdx = managed ? -1 : 5 + d.hosts.length;
  const passkeyIdx = managed ? -1 : 6 + d.hosts.length;
  const cardIsoIdx = managed ? -1 : 7 + d.hosts.length;
  const folderAccessIdx = managed ? -1 : 8 + d.hosts.length;
  const crossCompIdx = managed ? -1 : 9 + d.hosts.length;
  const boardSharingIdx = managed ? -1 : 10 + d.hosts.length;
  const firstFolder = managed ? 0 : 11 + d.hosts.length;
  const folder = folders[d.index - firstFolder];
  const count = firstFolder + folders.length + workspacePeople(d.ws).length + Number(managed && Boolean(tesiWorkspaceUrl(d.ws)));
  if (managed && (key.name === 'return' || str === 'o')) return openTesiWorkspace(d.ws);
  if (!managed && folder && str === 's') return void switchWorkspace(d.ws, folder);
  if (!managed && folder && str === 'l') return openSpawnModal(folder.path, '', null, d.ws.id, folder.computerId);
  if (!managed && key.name === 'return') return void saveWorkspace(d);
  if (key.name === 'tab') {
    d.index = count ? (d.index + (key.shift ? -1 : 1) + count) % count : 0;
  } else if (menuNavIndex(key.name, d.index, count) !== null) {
    d.index = menuNavIndex(key.name, d.index, count);
  } else if (managed || d.index >= firstFolder) return;
  else if (d.index === knowledgeIdx) {
    if (['left', 'right', 'space'].includes(key.name) || str === ' ') {
      if (!workspaceConnectorScopesLocked(d.ws, d.isolationMode)) {
        const modes = ['host', 'synced', 'isolated'];
        const curIdx = Math.max(0, modes.indexOf(d.knowledgeMode || 'host'));
        const step = key.name === 'left' ? -1 : 1;
        d.knowledgeMode = modes[(curIdx + step + modes.length) % modes.length];
      }
    }
  } else if (d.index === isolationIdx) {
    if (['left', 'right', 'space'].includes(key.name) || str === ' ') {
      const tiers = ['standard', 'encrypted-folder', 'microvm-luks2'];
      const minRank = Math.max(0, tiers.indexOf(d.ws?.isolationMode || 'standard'));
      const allowed = tiers.slice(minRank);
      const curIdx = Math.max(0, allowed.indexOf(d.isolationMode));
      const step = key.name === 'left' ? -1 : 1;
      d.isolationMode = allowed[(curIdx + step + allowed.length) % allowed.length];
    }
  } else if (d.index === vaultIdx) {
    if ((['left', 'right', 'space'].includes(key.name) || str === ' ') &&
        !workspaceConnectorScopesLocked(d.ws, d.isolationMode)) {
      const scopes = ['shared', 'workspace', 'off'];
      const curIdx = Math.max(0, scopes.indexOf(d.vaultScope || (d.isolatedVault ? 'workspace' : 'shared')));
      const step = key.name === 'left' ? -1 : 1;
      d.vaultScope = scopes[(curIdx + step + scopes.length) % scopes.length];
      d.isolatedVault = d.vaultScope === 'workspace';
    }
  } else if (d.index === passkeyIdx) {
    if (['left', 'right', 'space'].includes(key.name) || str === ' ') {
      const opts = ['inherit', 'on', 'off'];
      const curIdx = Math.max(0, opts.indexOf(d.passkeySharing || 'inherit'));
      const step = key.name === 'left' ? -1 : 1;
      d.passkeySharing = opts[(curIdx + step + opts.length) % opts.length];
    }
  } else if (d.index === cardIsoIdx) {
    if (['left', 'right', 'space'].includes(key.name) || str === ' ') {
      const opts = ['auto', 'microvm', 'host-isolated', 'off'];
      const curIdx = Math.max(0, opts.indexOf(d.computerCardIsolation || 'auto'));
      const step = key.name === 'left' ? -1 : 1;
      d.computerCardIsolation = opts[(curIdx + step + opts.length) % opts.length];
    }
  } else if (d.index === folderAccessIdx) {
    if ((['left', 'right', 'space'].includes(key.name) || str === ' ') && !workspaceConnectorScopesLocked(d.ws, d.isolationMode)) {
      d.folderAccess = d.folderAccess === 'workspace' ? 'open' : 'workspace';
    }
  } else if (d.index === crossCompIdx) {
    if ((['left', 'right', 'space'].includes(key.name) || str === ' ') && !workspaceConnectorScopesLocked(d.ws, d.isolationMode)) {
      const opts = ['shared', 'workspace', 'local'];
      const curIdx = Math.max(0, opts.indexOf(d.crossComputerAccess || 'workspace'));
      const step = key.name === 'left' ? -1 : 1;
      d.crossComputerAccess = opts[(curIdx + step + opts.length) % opts.length];
    }
  } else if (d.index === boardSharingIdx) {
    if ((['left', 'right', 'space'].includes(key.name) || str === ' ') && !workspaceConnectorScopesLocked(d.ws, d.isolationMode)) {
      d.boardSharing = d.boardSharing === 'workspace' ? 'shared' : 'workspace';
    }
  } else if (d.index === 1) {
    if (['left', 'right', 'space'].includes(key.name)) {
      const modes = ['keep', 'existing', 'new'];
      const step = key.name === 'left' ? -1 : 1;
      d.folderMode = modes[(modes.indexOf(d.folderMode) + step + modes.length) % modes.length];
    }
  } else if (d.index === 0 || d.index === 2) {
    if (d.index === 2 && d.folderMode === 'keep') return;
    const field = d.index === 0 ? 'name' : 'path';
    if (key.ctrl && key.name === 'u') d[field] = '';
    else if (key.name === 'backspace') d[field] = Array.from(d[field]).slice(0, -1).join('');
    else if (str && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(str)) d[field] += str;
  } else {
    const host = d.hosts[d.index - 3];
    if (str === 'p') {
      d.computerId = host.id;
      if (!d.attached.has(host.id)) d.attached.set(host.id, true);
    } else if (str === 'w' && d.attached.has(host.id)) {
      d.attached.set(host.id, !d.attached.get(host.id));
    } else if (str === ' ') {
      if (d.attached.has(host.id)) {
        d.attached.delete(host.id);
        if (d.computerId === host.id) d.computerId = d.attached.keys().next().value ?? null;
      } else {
        d.attached.set(host.id, true);
        d.computerId ??= host.id;
      }
    }
  }
  scheduleRender();
}

// [field, label, unit]
const cliLimitFields = [
  ['maxCpuPercent', 'CPU limit', '%'],
  ['maxConcurrentClis', 'CLIs at once', ''],
  ['maxLoadPerCore', 'Load per CPU', ''],
  ['remoteFallbackSec', 'Move worker after', 's'],
];
const cliLimitLabelWidth = Math.max(...cliLimitFields.map(([, label]) => label.length));

// What the selected field's value would do with the current readings, the same text the web dialog shows.
function cliLimitEffect(editor) {
  const [field] = cliLimitFields[editor.index];
  const raw = editor.values[editor.index];
  const profile = editor.profile;
  if (!profile) return { text: '', warn: false };
  const value = raw === '' ? (editor.scoped ? profile.inherited[field] ?? null : NaN) : Number(raw);
  const launch = currentLaunchCapacity();
  if (field === 'maxConcurrentClis') return launchClisEffect({ used: launch.used, hubLimit: launch.caps[0]?.limit, scoped: editor.scoped }, value);
  if (field === 'remoteFallbackSec') return launchFallbackEffect(value);
  return launchLimitEffect(launch, { workspaceId: launchWorkspaceId, computerId: launchComputerId }, field, value);
}
let cliEditor;
let launchWorkspaceId = '';
let launchComputerId = '';

function currentLaunchCapacity() {
  return launchCapacity(ui.server || {}, { workspaceId: launchWorkspaceId, computerId: launchComputerId }, getSystemConnectedComputers());
}

function launchScopeChoices(launch = currentLaunchCapacity()) {
  return {
    workspaces: [{ id: '', name: 'All workspaces' }, ...launch.workspaces],
    computers: [{ id: '', name: 'All computers' }, ...launch.computers],
  };
}

function normalizeLaunchScope() {
  if (launchWorkspaceId && !currentLaunchCapacity().workspace) launchWorkspaceId = '';
  if (launchComputerId) launchComputerId = currentLaunchCapacity().computer?.id || '';
}

async function openCliLimits() {
  normalizeLaunchScope();
  const path = '/api/launch-limits?' + new URLSearchParams({ workspaceId: launchWorkspaceId, computerId: launchComputerId });
  const editor = { index: 0, replace: true, values: [], status: 'Loading limits…', path,
    scoped: Boolean(launchWorkspaceId || launchComputerId) };
  cliEditor = editor;
  ui.modal = 'cli-limits';
  scheduleRender();
  try {
    const profile = await apiCall(path);
    const settings = editor.scoped ? profile.overrides : profile.limits;
    editor.values = cliLimitFields.map(([field]) => String(settings[field] ?? ''));
    editor.original = settings;
    editor.profile = profile;
    editor.status = '';
  } catch (error) { editor.status = error.message; }
  scheduleRender();
}

function cycleLaunchScope(kind, direction = 1) {
  if (ui.modal === 'cli-limits' && cliEditor.original && cliLimitFields.some(([field], index) =>
    cliEditor.values[index] !== String(cliEditor.original[field] ?? ''))) {
    cliEditor.status = 'Save or Esc before changing scope.';
    scheduleRender();
    return;
  }
  normalizeLaunchScope();
  const rows = launchScopeChoices()[kind];
  const id = kind === 'workspaces' ? launchWorkspaceId : launchComputerId;
  const next = rows[(rows.findIndex(item => item.id === id) + rows.length + direction) % rows.length];
  if (kind === 'workspaces') launchWorkspaceId = next.id;
  else launchComputerId = next.id;
  normalizeLaunchScope();
  if (ui.modal === 'cli-limits') void openCliLimits();
  else scheduleRender();
}

async function saveCliLimits(editor) {
  const patch = {};
  for (const [i, [field, label]] of cliLimitFields.entries()) {
    const raw = editor.values[i];
    const value = editor.scoped && raw === '' ? null : Number(raw);
    if (value !== null && (!(value > 0 && Number.isFinite(value))
        || (field !== 'maxLoadPerCore' && !Number.isSafeInteger(value))
        || (field === 'maxCpuPercent' && value > 100))) {
      editor.index = i;
      editor.replace = true;
      editor.status = field === 'maxCpuPercent' ? 'Enter a whole CPU percent (1–100).' : 'Enter a positive limit for ' + label;
      return scheduleRender();
    }
    if (value !== (editor.original[field] ?? null)) patch[field] = value;
  }
  editor.saving = true;
  editor.status = 'Saving…';
  scheduleRender();
  try {
    if (Object.keys(patch).length) await apiCall(editor.path, 'POST', patch);
    if (cliEditor === editor && ui.modal === 'cli-limits') {
      ui.modal = null;
      setToast('Limits saved', 'mint', 2600);
    }
  } catch (error) { editor.status = error.message; }
  finally { editor.saving = false; scheduleRender(); }
}

async function patchSettingsAction(patch, toastMsg) {
  const prevServer = ui.server ? { ...ui.server } : null;
  if (ui.server && patch && typeof patch === 'object') {
    const nextSrv = { ...ui.server };
    if (patch.actPermission !== undefined) nextSrv.actPermission = patch.actPermission;
    if (patch.turnTimeoutSec !== undefined) nextSrv.turnTimeoutSec = patch.turnTimeoutSec;
    if (patch.automaticComputeManagement !== undefined) nextSrv.automaticComputeManagement = patch.automaticComputeManagement;
    if (patch.microVmMode !== undefined) nextSrv.microVmMode = patch.microVmMode;
    if (patch.execMode !== undefined) nextSrv.execMode = patch.execMode;
    if (patch.fleetMode !== undefined) nextSrv.fleetMode = patch.fleetMode;
    if (patch.fleetCustomLimit !== undefined) nextSrv.fleetCustomLimit = patch.fleetCustomLimit;
    if (patch.fleetLimits && typeof patch.fleetLimits === 'object') {
      nextSrv.fleetLimits = { ...(ui.server.fleetLimits || DEFAULT_PARALLEL_CAPS), ...patch.fleetLimits };
    }
    if (patch.maxTurnTimeoutContinuations !== undefined) {
      nextSrv.doctor = {
        ...(ui.server.doctor || {}),
        policy: { ...(ui.server.doctor?.policy || {}), maxTurnTimeoutContinuations: patch.maxTurnTimeoutContinuations },
      };
    }
    ui.server = nextSrv;
    mainViewMemo.key = '';
    scheduleRender();
  }
  try {
    await apiCall('/api/settings', 'POST', patch);
    if (toastMsg) setToast(typeof toastMsg === 'function' ? toastMsg() : toastMsg, 'mint', 2600);
    scheduleRender();
  } catch (e) {
    if (prevServer) ui.server = prevServer;
    setToast(`Settings failed: ${e.message}`, 'rose', 2800);
  }
}

async function resolveAsk(leadId, askId, answer) {
  try {
    await apiCall(`/api/leads/${leadId}/asks/${askId}/resolve`, 'POST', { answer });
    setToast('Worker Ask answered & resumed ✓', 'mint', 2600);
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

const DEFAULT_TELOGIN_META = {
  antigravity: { short: 'AGY', name: 'Antigravity CLI', cli: 'agy', defaultQuota: 76 },
  codex:       { short: 'CDX', name: 'Codex CLI',       cli: 'codex', defaultQuota: 68 },
  grok:        { short: 'GRK', name: 'Grok CLI',        cli: 'grok', defaultQuota: 89 },
  claude:      { short: 'CLD', name: 'Claude Code',     cli: 'claude', defaultQuota: 54 },
  teci:        { short: 'TECI 1', name: 'TECI 1', cli: 'teci-api', defaultQuota: 99 },
};

function getExecMode() {
  return ui.server?.execMode === 'live-cli' ? 'live-cli' : 'preview';
}

async function toggleExecMode(explicitMode = null) {
  const prevMode = getExecMode();
  const next = explicitMode || (prevMode === 'live-cli' ? 'preview' : 'live-cli');
  try {
    await apiCall('/api/settings', 'POST', { execMode: next });
    if (ui.server) {
      ui.server = { ...ui.server, execMode: next };
      mainViewMemo.key = '';
    }
    setToast(
      next === 'live-cli'
        ? 'Exec Mode → LIVE CLI (real local CLIs & live git diffs)'
        : 'Exec Mode → PREVIEW (fast simulated turns, zero quota burn)',
      next === 'live-cli' ? 'mint' : 'sub',
      2800
    );
    scheduleRender();
  } catch (e) {
    if (ui.server) ui.server = { ...ui.server, execMode: prevMode };
    setToast(e.message, 'rose');
  }
}

function fmtShortVer(ver) {
  if (!ver) return '';
  const m = String(ver).match(/\d+\.\d+(?:\.\d+)?/);
  return m ? m[0] : String(ver).trim().slice(0, 8);
}

function isHonestLiveState(st = ui.server) {
  if (!st || typeof st !== 'object') return false;
  return Boolean(
    st.phoneHomeByDefault === false ||
    st.doctrine?.phoneHomeByDefault === false ||
    st.apiClient?.phoneHomeByDefault === false ||
    (st.execMode === 'live-cli' || st.execMode === 'preview') ||
    (st.telemetry && st.telemetry.localLlmReachable === undefined && st.telemetry.localLlmVramCapMiB === undefined)
  );
}

function fmtTokenCount(n, compact = false) {
  const v = Number(n) || 0;
  if (v <= 0) return compact ? '0' : '0 tok';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M${compact ? '' : ' tok'}`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 10_000 ? 0 : 1)}K${compact ? '' : ' tok'}`;
  return `${Math.round(v)}${compact ? '' : ' tok'}`;
}

function fmtSavedUsd(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function fmtSavedTokens(m) {
  const savedK = Number(m?.frontierTokensSavedK);
  if (Number.isFinite(savedK) && savedK > 0) return fmtTokenCount(Math.round(savedK * 1000));
  const teciTok = (Number(m?.teciTokensIn) || 0) + (Number(m?.teciTokensOut) || 0);
  if (teciTok > 0) return fmtTokenCount(teciTok);
  return '0 tok';
}

function fmtQuotaMult(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '1.00x';
  return n === 1 ? '1.00x' : `${n}x`;
}

function getLeadTokensUsed(lead) {
  if (!lead) return 0;
  return Math.max(0, Number(lead.tokensUsed ?? lead.cliTokens ?? 0) || 0);
}

function hostedWorkerEnabled(st = ui.server) {
  if (st?.teciApiKeyMissing === true || st?.apiStatus === 'key-required' || st?.apiStatus === 'invalid-key') return false;
  const optedIn = st?.teciApiEnabled ?? st?.apiClient?.teciApiEnabled ?? st?.offloadPolicy?.teciApiEnabled
    ?? st?.doctrine?.optIns?.teciApi ?? ui.teloginsData?.teciApi?.enabled;
  return st?.execMode === 'live-cli' && Boolean(optedIn)
    && !['frontier-only', 'local-only', 'teci-local'].includes(st.offloadPolicy?.mode);
}

function getHonestEngineSummary(st = ui.server, tl = null) {
  const s = st || {};
  const tel = s.telemetry || {};
  const apiCli = s.apiClient || tl?.apiClient || ui.teloginsData?.apiClient || {};
  const pol = s.offloadPolicy || {};
  const honest = isHonestLiveState(s);
  // TECI has no local engine option; a reachable local endpoint is never shown as a route.
  const localGpuLive = false;
  const teciApiEnabled = Boolean(
    s.teciApiEnabled ?? apiCli.teciApiEnabled ?? pol.teciApiEnabled ?? s.doctrine?.optIns?.teciApi ?? tl?.teciApi?.enabled
  );
  const teciApiUrl = String(apiCli.teciApiUrl || pol.teciApiUrl || tl?.teciApi?.url || 'https://toolsenabled.ai/api/v1/teci');
  const teciApiReachable = tel.teciApiReachable ?? apiCli.teciApiReachable ?? null;
  const teciApiLastLatencyMs = tel.teciApiLastLatencyMs ?? apiCli.teciApiLastLatencyMs ?? pol.metrics?.lastApiLatencyMs ?? null;
  const byoLocalEnabled = Boolean(
    s.byoLocal?.enabled ?? apiCli.byoLocalEnabled ?? pol.byoLocalEnabled ?? s.doctrine?.optIns?.byoLocal
  );
  const byoLocalReachable = Boolean(tel.byoLocalReachable ?? apiCli.byoLocalReachable);
  const byoLocalUrl = String(s.byoLocal?.url || apiCli.byoLocalUrl || pol.byoLocalUrl || '');
  const byoLocalModel = String(s.byoLocal?.model || apiCli.byoLocalModel || '');
  const connectEnabled = Boolean(s.connect?.enabled ?? s.doctrine?.optIns?.connect);

  let modeLabel = 'Direct CLIs (TECI Off)';
  let shortLabel = 'Direct CLIs';
  let tone = 'sub'; // 'local' | 'white' | 'amber' | 'sub'
  if (s.execMode === 'preview') {
    modeLabel = 'Local Preview';
    shortLabel = modeLabel;
  } else if (localGpuLive) {
    modeLabel = `Local GPU (${tel.localLlmSeats ?? 256}s)`;
    shortLabel = 'Local GPU';
    tone = 'local';
  } else if (byoLocalEnabled) {
    modeLabel = byoLocalReachable ? 'BYO Local Live' : 'BYO Local Opt-In';
    shortLabel = 'BYO Local';
    tone = byoLocalReachable ? 'white' : 'amber';
  } else if (s.teciApiKeyMissing === true || s.apiStatus === 'key-required') {
    modeLabel = 'TECI Key Required (0n · toolsenabled.ai/account/#teci-api)';
    shortLabel = 'TECI Key Req';
    tone = 'amber';
  } else if (s.apiStatus === 'invalid-key') {
    modeLabel = 'TECI Invalid Key (0n · Alt+A -> k)';
    shortLabel = 'TECI Bad Key';
    tone = 'amber';
  } else if (hostedWorkerEnabled(s)) {
    if (teciApiReachable === false) {
      modeLabel = 'TECI API Offline';
      shortLabel = 'TECI Offline';
      tone = 'amber';
    } else if (teciApiLastLatencyMs != null) {
      modeLabel = `TECI API Live (${Math.round(teciApiLastLatencyMs)}ms)`;
      shortLabel = `TECI ${Math.round(teciApiLastLatencyMs)}ms`;
      tone = 'white';
    } else if (teciApiReachable === true) {
      modeLabel = 'TECI API Live';
      shortLabel = 'TECI API';
      tone = 'white';
    } else {
      modeLabel = 'TECI API Opt-In';
      shortLabel = 'TECI API';
      tone = 'white';
    }
  } else if (!honest) {
    modeLabel = 'TECI Free';
    shortLabel = 'TECI Free';
    tone = 'white';
  }

  return {
    honest,
    localGpuLive,
    teciApiEnabled,
    teciApiUrl,
    teciApiReachable,
    teciApiLastLatencyMs,
    byoLocalEnabled,
    byoLocalReachable,
    byoLocalUrl,
    byoLocalModel,
    connectEnabled,
    modeLabel,
    shortLabel,
    tone,
  };
}

function getTeloginsModel() {
  const st = ui.server || {};
  const tl = st.telogins || ui.teloginsData || null;
  const apiCli = st.apiClient || ui.teloginsData?.apiClient || null;
  const provMap = st.providers || {};
  const tel = st.telemetry || {};
  const honest = isHonestLiveState(st);
  const eng = getHonestEngineSummary(st, tl);
  const rawAccounts = Array.isArray(tl?.accounts) ? tl.accounts : null;
  const localGpuLive = eng.localGpuLive;

  const accounts = rawAccounts
    ? [...rawAccounts]
        .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
        .map((a, idx) => {
          const provId = a.provider || 'teci';
          const meta = DEFAULT_TELOGIN_META[provId] || { short: (a.short || provId).slice(0, 4).toUpperCase(), name: provId, cli: provId, defaultQuota: 50 };
          const p = provMap[provId] || {};
          const enabled = ui.pendingAccountToggles.get(a.id || provId)?.enabled ?? Boolean(a.enabled);
          const isApi = a.authKind === 'byok-api' || provId === 'teci';
          const detected = isApi ? (a.health === 'healthy' || localGpuLive || eng.teciApiEnabled || !honest) : Boolean(a.cliDetected);
          const verStr = fmtShortVer(a.driverVersion);
          const cliLabel = a.cliBin || meta.cli;
          const isLimited = Boolean(a.isLimited || a.health === 'rate-limited');
          const statusText = !enabled
            ? 'paused'
            : a.catalog?.status === 'unavailable' ? 'unavailable'
            : isLimited
              ? 'LIMITED'
              : isApi
                ? (localGpuLive ? 'Local GPU' : (eng.teciApiEnabled ? 'TECI Opt-In' : (tl?.teciApiKey?.configured ? 'API Key ON' : (honest ? 'Direct CLIs' : 'TECI Free'))))
                : (a.cliDetected
                    ? (verStr ? `${cliLabel} ${verStr}` : `${cliLabel} ready`)
                    : `${cliLabel} missing`);
          // Usage window (w toggles): weekly by default, 5-hour on request.
          const winKey = ui.usageWindow === '5h' ? 'fiveHour' : 'sevenDay';
          const winMap = a.catalog?.windows && typeof a.catalog.windows === 'object' ? a.catalog.windows : null;
          const hasWindows = Boolean(winMap && Object.keys(winMap).length);
          const rawQuota = hasWindows
            ? (Number.isFinite(winMap[winKey]?.remainingPct) ? winMap[winKey].remainingPct : null)
            : (a.catalog ? a.quotaRemainingPct : a.quotaRemainingPct ?? p.quotaRemainingPct);
          const quotaPct = rawQuota != null
            ? Math.max(0, Math.min(100, Math.round(Number(rawQuota))))
            : (a.catalog || honest ? null : meta.defaultQuota);
          return {
            id: a.id || provId,
            provider: provId,
            computerId: a.computerId || 'local',
            short: a.short || p.short || meta.short,
            name: a.label || p.name || meta.name,
            cli: cliLabel,
            driverVersion: verStr || null,
            driverProtocol: a.driverProtocol || null,
            profileDir: typeof a.profileDir === 'string' && a.profileDir.trim() ? a.profileDir.trim() : null,
            note: typeof a.note === 'string' ? a.note.trim() : '',
            detected,
            enabled,
            fallbackOnly: Boolean(a.fallbackOnly),
            lastResort: Boolean(a.lastResort || a.fallbackOnly),
            isLimited,
            limitedUntil: a.limitedUntil || null,
            limitedReason: a.limitedReason || null,
            limitedResetText: a.limitedResetText || null,
            health: a.health || (isLimited ? 'rate-limited' : (enabled ? 'healthy' : 'disabled')),
            priority: Number(a.priority ?? (idx + 1)),
            quotaPct,
            quotaWindowMissing: hasWindows && rawQuota == null,
            statusText,
          };
        })
    : PROVIDER_ORDER.map((provId, idx) => {
        const meta = DEFAULT_TELOGIN_META[provId] || { short: provId.slice(0, 4).toUpperCase(), name: provId, cli: provId, defaultQuota: 50 };
        const p = provMap[provId] || {};
        const enabled = ui.pendingAccountToggles.get(provId)?.enabled ?? true;
        return {
          id: provId,
          provider: provId,
          short: p.short || meta.short,
          name: p.name || meta.name,
          cli: meta.cli,
          profileDir: null,
          note: '',
          detected: true,
          enabled,
          health: enabled ? 'healthy' : 'disabled',
          priority: idx + 1,
          quotaPct: p.quotaRemainingPct != null
            ? Math.max(0, Math.min(100, Math.round(Number(p.quotaRemainingPct))))
            : (honest ? null : meta.defaultQuota),
          statusText: !enabled ? 'paused' : (provId === 'teci' ? (localGpuLive ? 'Local GPU' : (honest ? eng.shortLabel : 'TECI Free')) : `${meta.cli} ready`),
        };
      });

  const customProviders = getCustomProviders();
  const customAccounts = customProviders.map((cp, ci) => {
    const isCli = cp.kind === 'custom-cli';
    const enabled = ui.pendingAccountToggles.get(cp.id)?.enabled ?? (cp.enabled !== false);
    const statusText = !enabled
      ? 'paused'
      : isCli
        ? truncPlain(cp.command || 'custom-cli', 14)
        : (cp.hasApiKey ? (cp.apiKeyMasked || 'key set') : (cp.protocol || 'openai'));
    return {
      id: cp.id,
      provider: 'custom',
      short: isCli ? 'CLI' : 'API',
      name: cp.label || cp.id,
      cli: cp.command || cp.protocol || 'api',
      driverVersion: null,
      driverProtocol: cp.protocol || cp.kind || null,
      profileDir: isCli ? (cp.command || 'custom-cli') : (cp.model || cp.baseUrl || 'api'),
      note: isCli ? `${cp.command || ''} ${(Array.isArray(cp.argsTemplate) ? cp.argsTemplate.join(' ') : '')}`.trim() : `${cp.protocol || 'openai'} · ${cp.baseUrl || ''}`,
      detected: true,
      enabled,
      health: enabled ? 'healthy' : 'disabled',
      priority: accounts.length + ci + 1,
      quotaPct: null,
      statusText,
      isCustom: true,
      customKind: cp.kind || 'api-key',
    };
  });
  const allAccounts = [...accounts, ...customAccounts];

  const apiMode = st.apiStatus || ui.teloginsData?.apiStatus || apiCli?.status || (localGpuLive ? 'local-gpu' : (honest ? (eng.teciApiEnabled ? 'teci-api-opt-in' : 'local-only') : 'free-tier'));
  const keyObj = tl?.teciApiKey || {};
  const keyMasked = keyObj.masked || null;
  const keyConfigured = Boolean(keyObj.configured || apiCli?.hasApiKey || keyMasked);
  const endpoint = keyObj.apiUrl || apiCli?.teciApiUrl || apiCli?.apiUrl || st.offloadPolicy?.teciApiUrl || st.offloadPolicy?.apiEndpoint || 'https://toolsenabled.ai/api/v1/teci';
  const tierLabel = 'TECI · Free';
  const detectedExtraClis = Array.isArray(tl?.detectedExtraClis) ? tl.detectedExtraClis : [];

  return {
    accounts: allAccounts,
    customCount: customAccounts.length,
    detectedExtraClis,
    apiMode,
    honest,
    engine: eng,
    keyConfigured,
    keyMasked,
    keySource: keyObj.source || 'none',
    endpoint,
    tierLabel,
    localGpuLive,
    localSeats: tel.localLlmSeats ?? 256,
    localTempC: tel.localLlmTempC ?? 53,
    detectedCliCount: tl?.summary?.detectedCliCount ?? accounts.filter((a) => a.provider !== 'teci' && a.detected).length,
    enabledCount: tl?.summary?.enabledCount ?? allAccounts.filter((a) => a.enabled).length,
    hasBackendTelogins: Boolean(tl),
  };
}

function openAccountsModal() {
  ui.modal = 'accounts';
  ui.modalIdx = 0;
  ui.apiKeyEditing = false;
  ui.apiKeyDraft = '';
  fetchTelogins();
  scheduleRender();
}

function openHelpModal() {
  ui.modal = ui.modal === 'help' ? null : 'help';
  ui.modalIdx = 0;
  ui.modalQuery = '';
  scheduleRender();
}

async function toggleTeloginAccount(acct) {
  if (!acct) return;
  const nextEnabled = !acct.enabled;
  const previous = ui.pendingAccountToggles.get(acct.id)?.write || Promise.resolve();
  const payload = acct.isCustom
    ? { action: 'toggle_custom_provider', id: acct.id, enabled: nextEnabled }
    : { action: 'toggle', id: acct.id, provider: acct.provider, enabled: nextEnabled };
  const write = previous.catch(() => {}).then(() => apiCall('/api/telogins', 'POST', payload));
  ui.pendingAccountToggles.set(acct.id, { enabled: nextEnabled, write });
  scheduleRender();
  try {
    await write;
    if (ui.pendingAccountToggles.get(acct.id)?.write === write) {
      setToast(`${acct.short} (${acct.name}) → ${nextEnabled ? 'ON' : 'OFF (paused)'}`, nextEnabled ? 'mint' : 'amber', 2400);
    }
  } catch (err) {
    if (ui.pendingAccountToggles.get(acct.id)?.write === write) setToast(err.message, 'rose');
  } finally {
    if (ui.pendingAccountToggles.get(acct.id)?.write === write) ui.pendingAccountToggles.delete(acct.id);
    scheduleRender();
  }
}

async function removeCustomProviderAction(acct) {
  if (!acct || !acct.isCustom) return;
  try {
    await apiCall('/api/telogins', 'POST', { action: 'remove_custom_provider', id: acct.id });
    ui.modalIdx = Math.max(0, ui.modalIdx - 1);
    setToast(`Removed custom provider "${acct.name}"`, 'amber', 2600);
    scheduleRender();
  } catch (e) {
    setToast(`Remove failed: ${e.message}`, 'rose', 2800);
  }
}

const ADD_CLI_VENDORS = new Set(['all', 'codex', 'claude', 'gemini', 'agy', 'antigravity', 'grok', 'openai', 'anthropic', 'google', 'xai']);

async function openAddCliModal(vendor = 'all', { autoAddAll = false } = {}) {
  const cleanVendor = String(vendor || 'all').trim().toLowerCase() || 'all';
  ui.addCliState = {
    vendor: cleanVendor,
    loading: true,
    adding: false,
    candidates: [],
    addedPaths: [],
    note: '',
  };
  ui.modal = 'add-cli';
  ui.modalIdx = 0;
  scheduleRender();
  try {
    const disc = await apiCall(`/api/telogins/discover-clis?vendor=${encodeURIComponent(cleanVendor)}`);
    const candidates = Array.isArray(disc?.candidates) ? disc.candidates : [];
    if (ui.modal !== 'add-cli') return;
    ui.addCliState.loading = false;
    ui.addCliState.candidates = candidates;
    if (autoAddAll && candidates.length > 0) {
      await addAllDiscoveredClisAction(cleanVendor);
      return;
    }
    if (!candidates.length) {
      ui.addCliState.note = cleanVendor === 'all'
        ? 'No vendor CLIs found on PATH or desktop app folders.'
        : `No ${cleanVendor} CLI found on PATH or desktop app folders.`;
      setToast(ui.addCliState.note, 'amber', 3600);
    }
    scheduleRender();
  } catch (e) {
    if (ui.addCliState) {
      ui.addCliState.loading = false;
      ui.addCliState.note = `Discovery failed: ${e.message}`;
    }
    setToast(`CLI discovery failed: ${e.message}`, 'rose', 3200);
    scheduleRender();
  }
}

async function addSingleDiscoveredCliAction(item) {
  if (!item || !ui.addCliState || ui.addCliState.adding) return;
  ui.addCliState.adding = true;
  scheduleRender();
  try {
    const res = await apiCall('/api/telogins/add-cli', 'POST', {
      vendor: item.vendor,
      provider: item.provider,
      bin: item.bin,
      path: item.path,
      source: item.source,
    });
    if (res?.state) applyHubState(res.state);
    const addedList = Array.isArray(res?.added) ? res.added : [];
    const addedSet = new Set(addedList.map((a) => a.path));
    ui.addCliState.candidates = (ui.addCliState.candidates || []).map((c) => (
      addedSet.has(c.path) ? { ...c, alreadyAdded: true } : c
    ));
    ui.addCliState.addedPaths = [...new Set([...(ui.addCliState.addedPaths || []), ...addedSet])];
    ui.addCliState.note = `Added ${item.bin} (${item.source}): ${item.path}`;
    setToast(`Added ${item.bin} → ${item.path}`, 'mint', 3800);
  } catch (e) {
    ui.addCliState.note = `Add failed: ${e.message}`;
    setToast(`Add CLI failed: ${e.message}`, 'rose', 3200);
  } finally {
    if (ui.addCliState) ui.addCliState.adding = false;
    scheduleRender();
  }
}

async function addAllDiscoveredClisAction(vendor = 'all') {
  if (!ui.addCliState || ui.addCliState.adding) return;
  ui.addCliState.adding = true;
  scheduleRender();
  try {
    const res = await apiCall('/api/telogins/add-cli', 'POST', { addAll: true, vendor });
    if (res?.state) applyHubState(res.state);
    const addedList = Array.isArray(res?.added) ? res.added : [];
    const addedSet = new Set(addedList.map((a) => a.path));
    ui.addCliState.candidates = (ui.addCliState.candidates || []).map((c) => (
      addedSet.has(c.path) ? { ...c, alreadyAdded: true } : c
    ));
    ui.addCliState.addedPaths = addedList.map((a) => `${a.bin}: ${a.path}`);
    if (addedList.length > 0) {
      const summary = addedList.map((a) => `${a.bin} (${a.path})`).join(', ');
      ui.addCliState.note = `Added ${addedList.length} CLI${addedList.length === 1 ? '' : 's'}: ${summary}`;
      setToast(`Added ${addedList.length} CLI${addedList.length === 1 ? '' : 's'}: ${summary}`, 'mint', 4600);
    } else {
      ui.addCliState.note = 'No installed vendor CLIs found to add.';
      setToast(ui.addCliState.note, 'amber', 3400);
    }
  } catch (e) {
    ui.addCliState.note = `Add all failed: ${e.message}`;
    setToast(`Add all CLIs failed: ${e.message}`, 'rose', 3200);
  } finally {
    if (ui.addCliState) ui.addCliState.adding = false;
    scheduleRender();
  }
}

async function handleAddCliCommand(parts) {
  const first = String(parts?.[0] || '').trim().toLowerCase();
  if (!first) {
    await openAddCliModal('all', { autoAddAll: false });
    return;
  }
  if (first === 'all' && parts.length === 1) {
    await openAddCliModal('all', { autoAddAll: true });
    return;
  }
  if (ADD_CLI_VENDORS.has(first) && parts.length === 1) {
    await openAddCliModal(first, { autoAddAll: false });
    return;
  }
  if (parts.length === 1) {
    setToast('Use /add-cli [all|codex|claude|gemini|grok] or /add-cli <label> <command> [args]', 'amber', 3600);
    return;
  }
  await addCustomProviderFromSlash('custom-cli', parts);
}

async function addCustomProviderFromSlash(kind, parts) {
  if (kind === 'api-key') {
    const [label, baseUrl, model, apiKey] = parts;
    if (!label || !baseUrl || !model) {
      setToast('Usage: /add-api <label> <baseUrl> <model> [apiKey]', 'amber', 3200);
      return;
    }
    const protocol = /anthropic/i.test(baseUrl) ? 'anthropic' : 'openai';
    try {
      await apiCall('/api/telogins', 'POST', { action: 'add_custom_provider', kind: 'api-key', label, baseUrl, model, protocol, apiKey: apiKey || '' });
      setToast(`Added API provider "${label}" (${model}) — use Alt+M or Alt+N`, 'mint', 3200);
      scheduleRender();
    } catch (e) {
      setToast(`Add API failed: ${e.message}`, 'rose', 3200);
    }
    return;
  }
  const [label, command, ...argsRest] = parts;
  if (!label || !command) {
    setToast('Usage: /add-cli <label> <command> [args...]', 'amber', 3200);
    return;
  }
  try {
    await apiCall('/api/telogins', 'POST', {
      action: 'add_custom_provider',
      kind: 'custom-cli',
      label,
      command,
      model: command,
      argsTemplate: argsRest.length ? argsRest : ['{prompt}'],
    });
    setToast(`Added custom CLI "${label}" (${command}) — use Alt+M or Alt+N`, 'mint', 3200);
    scheduleRender();
  } catch (e) {
    setToast(`Add CLI failed: ${e.message}`, 'rose', 3200);
  }
}

async function reorderTeloginAccount(acct, direction) {
  if (!acct) return;
  if (acct.isCustom) {
    setToast('Priority order applies to built-in CLI accounts', 'sub', 2000);
    return;
  }
  const nonCustom = getTeloginsModel().accounts.filter((a) => !a.isCustom);
  const idx = nonCustom.findIndex((a) => a.id === acct.id);
  const delta = direction === 'up' ? -1 : 1;
  if (idx < 0) return;
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= nonCustom.length) {
    if (direction === 'up' && idx === 0 && (acct.lastResort || acct.fallbackOnly)) {
      try {
        await apiCall('/api/telogins', 'POST', { action: 'update', id: acct.id, lastResort: false, fallbackOnly: false });
        setToast(`Priority #1: ${acct.short} (${acct.name}) promoted from last-resort`, 'cyan', 2200);
        scheduleRender();
      } catch (e) {
        setToast(e.message, 'rose');
      }
      return;
    }
    setToast(`${acct.short} is already at ${direction === 'up' ? 'top' : 'bottom'} priority`, 'sub', 1800);
    return;
  }
  const order = nonCustom.map((a) => a.id);
  const [moved] = order.splice(idx, 1);
  order.splice(nextIdx, 0, moved);
  try {
    await apiCall('/api/telogins', 'POST', { action: 'reorder', order, id: acct.id, direction });
    ui.modalIdx = nextIdx;
    setToast(`Priority #${nextIdx + 1}: ${acct.short} (${acct.name}) saved`, 'cyan', 2200);
    scheduleRender();
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function toggleTeciApiOptIn() {
  const tl = getTeloginsModel();
  const eng = tl.engine;
  const nextEnabled = !eng.teciApiEnabled;
  try {
    await apiCall('/api/telogins', 'POST', { action: 'set_teci_api', enabled: nextEnabled, apiUrl: eng.teciApiUrl });
    const needsKey = nextEnabled && !tl.keyConfigured && /toolsenabled\.ai/i.test(String(eng.teciApiUrl || ''));
    setToast(
      needsKey
        ? 'TECI API ON (0n until key set) · press k to paste free key from toolsenabled.ai/account/#teci-api'
        : (nextEnabled ? `Opt-In TECI API ENABLED (${eng.teciApiUrl})` : 'Opt-In TECI API DISABLED · Direct CLIs only (TECI Off)'),
      needsKey ? 'amber' : (nextEnabled ? 'mint' : 'amber'),
      needsKey ? 4200 : 2600,
    );
    scheduleRender();
  } catch (err) {
    setToast(err.message, 'rose');
  }
}

async function testTeloginAccounts() {
  try {
    const data = await apiCall('/api/telogins', 'POST', { action: 'test' });
    setToast(`Re-probed local CLIs & GPU pool (${data.apiStatus || 'ok'})`, 'mint', 2400);
    scheduleRender();
  } catch (e) {
    setToast(e.message, 'rose');
  }
}

async function saveTeciApiKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return;
  try {
    const data = await apiCall('/api/telogins', 'POST', { action: 'set_api_key', teciApiKey: key });
    const masked = data.telogins?.teciApiKey?.masked || 'configured';
    setToast(`TECI_API_KEY saved (${masked}) · stored locally`, 'mint', 3000);
    scheduleRender();
  } catch (e) {
    setToast(`Save API key failed: ${e.message}`, 'rose');
  }
}

async function clearTeciApiKey() {
  try {
    await apiCall('/api/telogins', 'POST', { action: 'clear_api_key' });
    setToast('TECI_API_KEY cleared (0n on hosted TECI) · free key: toolsenabled.ai/account/#teci-api', 'amber', 3200);
    scheduleRender();
  } catch (e) {
    setToast(`Clear API key failed: ${e.message}`, 'rose');
  }
}

async function clearTeloginLimit(acct) {
  if (!acct || acct.isCustom) return;
  try {
    await apiCall('/api/telogins', 'POST', { action: 'clear_limit', id: acct.id });
    setToast(`Cleared rate limit on ${acct.short} (${acct.name}) ✓`, 'mint', 2600);
    scheduleRender();
  } catch (e) {
    setToast(`Clear limit failed: ${e.message}`, 'rose', 2800);
  }
}

// One attempt per composer draft, with its frozen endpoint and request body.
const promptAttempts = new Map();
const reloadChannel = hasFlag('--hot-reload') && process.env.TEHARNESS_TUI_RELOAD_IPC === '1' && typeof process.send === 'function';

function captureReloadSession() {
  const drafts = new Map(savedDrafts);
  if (ui.draft) drafts.set(draftLeadId, { text: ui.draft, cursor: ui.cursor });
  const attempts = [];
  for (const [id, attempt] of promptAttempts) {
    // A request may already be durable when its response is still in flight.
    if (attempt.pending && !drafts.has(id)) drafts.set(id, { text: attempt.rawText, cursor: attempt.rawText.length });
    if (drafts.get(id)?.text === attempt.rawText) {
      attempts.push([id, { rawText: attempt.rawText, endpoint: attempt.endpoint, body: attempt.body }]);
    }
  }
  return { version: 1, target: ui.composerTarget, current: draftLeadId, sideOpen: ui.showSideChats,
    drafts: [...drafts], attempts, away: away.capture(),
    queue: ui.modal === 'queue' && queueDialog ? { leadId: queueDialog.leadId, index: ui.modalIdx } : null };
}

let reloadedSession = null;
async function restoreReloadSession() {
  if (!reloadChannel || !process.connected) return;
  const session = await new Promise((resolve) => {
    const finish = (value) => {
      process.off('message', receive);
      process.off('disconnect', disconnected);
      resolve(value);
    };
    const receive = (message) => { if (message?.type === 'tui:restore') finish(message.session); };
    const disconnected = () => finish(null);
    process.on('message', receive);
    process.once('disconnect', disconnected);
    process.send({ type: 'tui:ready' }, (err) => { if (err) disconnected(); });
  });
  if (session?.version !== 1) return;
  ui.composerTarget = session.target;
  ui.showSideChats = session.sideOpen;
  draftLeadId = session.current;
  for (const [id, draft] of session.drafts) savedDrafts.set(id, draft);
  const current = savedDrafts.get(draftLeadId);
  ui.draft = current?.text || '';
  ui.cursor = current?.cursor || 0;
  savedDrafts.delete(draftLeadId);
  for (const [id, attempt] of session.attempts) promptAttempts.set(id, attempt);
  reloadedSession = session;
}

async function sendPrompt(rawText, busyAction = 'steer', opts = {}) {
  const text = stripCaretGlyphs(String(rawText || '')).trim();
  if (!text) return;
  const board = /^\/board\s+/.test(text);
  const signIn = !opts.nativeSlash && /^\/(?:sign-in|reset-password|form-completion)(?:\s|$)/i.test(text);
  const looksLikeSlashCmd = /^\/\/?[a-zA-Z0-9:._-]+(?:\s|$)/.test(text);
  if (!opts.nativeSlash && looksLikeSlashCmd && !board && !signIn && !text.includes('\n')) {
    return handleSlashCommand(text);
  }

  const lead = targetLeadForComposer();
  if (!lead && !board) {
    setToast(ui.composerTarget !== 'main' ? SIDE_CHAT_CHANGED : 'No active leads · press Alt+N or /new to spawn a lead', 'amber', 2600);
    return;
  }
  const attemptKey = lead?.id ?? null;
  const endpoint = board ? '/api/board' : `/api/leads/${lead.id}/message`;
  const retained = promptAttempts.get(attemptKey);
  if (retained?.pending || [...promptAttempts.values()].some(attempt => attempt.pending && attempt.endpoint === endpoint)) {
    setToast('Waiting for the previous send to finish', 'amber');
    return;
  }
  const attempt = retained?.rawText === rawText && retained.endpoint === endpoint
    ? retained : { rawText, endpoint, body: board ? {
    requestId: randomUUID(), author: 'User', kind: 'note', tag: 'NOTE', text: text.slice('/board'.length).trim(),
  } : {
    requestId: randomUUID(), text: signIn ? stripCaretGlyphs(String(rawText || '')) : text, mode: lead.mode, effort: lead.effort, speed: lead.speed, busyAction,
    expectedReplyId: lead.messages?.findLast(message => message.streaming)?.id,
    parallelism: getLeadParallelism(lead), speedTier: getLeadSpeedTier(lead),
    allowAutoRoute: !opts.nativeSlash && !signIn && Boolean(ui.server?.autoManageLeads),
    ...(opts.nativeSlash ? { nativeSlash: true } : {}),
  } };
  attempt.pending = true;
  away.dismiss();
  promptAttempts.set(attemptKey, attempt);
  if (ui.composerTarget !== 'main' && sideLeads()[0]?.id === lead?.id) {
    ui.sideScrollOffset = 0;
    ui.sideHasNewOutput = false;
  } else {
    ui.scrollOffset = 0;
    ui.mainHasNewOutput = false;
  }
  ui.justSwitchedLead = false;
  try {
    const receipt = await apiCall(attempt.endpoint, 'POST', attempt.body);
    promptAttempts.delete(attemptKey);
    syncComposerDraft();
    if (draftLeadId === attemptKey && ui.draft === rawText) {
      ui.draft = '';
      ui.cursor = 0;
      ui.slashIdx = 0;
    } else if (savedDrafts.get(attemptKey)?.text === rawText) {
      savedDrafts.delete(attemptKey);
    }
    if (receipt.delivery === 'steered') setToast(receipt.forced ? 'Interrupted current turn · sending steer now' : 'Current turn received your message', 'mint');
    else if (receipt.delivery === 'unconfirmed') setToast('Message saved · provider delivery unconfirmed', 'amber', 6500);
    else if (receipt.delivery === 'refused') setToast('Message saved · provider declined delivery', 'rose', 6500);
    else if (board) setToast('Posted to shared board ✓', 'mint', 2400);
    else if (receipt.queued) {
      const recipient = ui.server?.leads?.find((item) => item.id === receipt.leadId)?.name || receipt.leadId || lead.name;
      // A retry returns the original disposition, even if this turn has since run.
      const message = receipt.replayed ? `Already accepted by ${recipient}` : `Queued for ${recipient} · position ${receipt.position}`;
      setToast(message, 'mint', 2600);
    }
  } catch (e) {
    // Keep the original request ID after a lost acknowledgement. The composer
    // stays editable during the request and only clears on a matching receipt.
    if (e.status && e.status < 500 && e.status !== 409) promptAttempts.delete(attemptKey);
    const message = e.status === 409 ? `HTTP 409 · ${e.message}` : e.message;
    setToast(`${board ? 'Board post' : 'Send'} failed: ${message}`, 'rose');
  } finally {
    attempt.pending = false;
    scheduleRender();
  }
}

async function interruptLeadAction(explicitLead = null) {
  const lead = explicitLead || targetLeadForComposer();
  if (!lead) {
    setToast(ui.composerTarget !== 'main' ? SIDE_CHAT_CHANGED : 'No active leads · press Alt+N or /new to spawn a lead', 'amber', 2200);
    return;
  }
  try {
    const data = await apiCall(`/api/leads/${lead.id}/interrupt`, 'POST', { reason: 'Interrupted from TEHarness TUI' });
    if (data.interrupted) {
      setToast(`■ Stopped "${lead.name}"${data.killedPid ? ` (pid ${data.killedPid})` : ''}`, 'amber', 2600);
    } else {
      setToast(`"${lead.name}" is already idle`, 'sub', 2000);
    }
  } catch (e) {
    setToast(`Stop failed: ${e.message}`, 'rose');
  }
}

async function closeLeadAction(explicitLead = null) {
  const lead = explicitLead || activeLead();
  if (!lead) {
    setToast('No active leads to close', 'amber', 2200);
    return;
  }
  try {
    await apiCall(`/api/leads/${lead.id}`, 'DELETE');
    if (ui.composerTarget === lead.id) ui.composerTarget = 'main';
    ui.scrollOffset = 0;
    ui.selectedDiffIdx = 0;
    ui.selectedWorkerIdx = 0;
    setToast(`Closed "${lead.name}" · use /resume to restore`, 'amber', 2800);
  } catch (e) {
    if (e.message === 'last_lead_protected') {
      setToast('Cannot close the last remaining lead (minimum 1 lead required)', 'amber', 3200);
    } else {
      setToast(`Close lead failed: ${e.message}`, 'rose', 2800);
    }
  }
}

async function forkLeadAction(explicitLead = null, { name = null, pinToSide = false } = {}) {
  const lead = explicitLead || activeLead();
  if (!lead) {
    setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
    return;
  }
  if (!getAllowedWorkerComputersForLead(lead).some(c => c.id === (lead.computerId || 'local')))
    return setToast('No worker computer available for this fork', 'amber');
  const trimmedName = typeof name === 'string' && name.trim() ? name.trim() : null;
  try {
    const data = await apiCall(`/api/leads/${lead.id}/fork`, 'POST', {
      workspaceId: lead.workspaceId,
      ...(trimmedName ? { name: trimmedName } : {}),
      pinToSide: Boolean(pinToSide),
    });
    const forked = data?.lead;
    if (pinToSide) {
      ui.showSideChats = true;
      if (!data.state && forked?.id && ui.server) {
        ui.server.sideLeadIds = [forked.id];
        ui.server.sideChatsExplicit = true;
      }
    } else {
      if (!data.state && forked?.id && ui.server) {
        ui.server.activeLeadId = forked.id;
      }
      ui.composerTarget = 'main';
      ui.histIdx = -1;
      ui.histDraftBackup = '';
      ui.scrollOffset = 0;
      ui.selectedDiffIdx = 0;
      ui.selectedWorkerIdx = 0;
    }
    mainViewMemo.key = '';
    setToast(
      `Forked "${lead.name}" → "${forked?.name || `${lead.name} (fork)`}"${pinToSide ? ' (Side Chat)' : ''}`,
      'mint',
      3000
    );
    scheduleRender();
  } catch (e) {
    setToast(`Fork failed: ${e.message}`, 'rose', 2800);
  }
}

async function runDoctorAction(action = 'wake') {
  const isDiag = action === 'diagnose';
  const isClear = action === 'clear-cooldowns' || action === 'clear';
  const ep = isClear ? '/api/doctor/clear-cooldowns' : (isDiag ? '/api/doctor/diagnose' : '/api/doctor/wake');
  const reason = isClear
    ? 'Manual clear-cooldowns from TEHarness TUI'
    : (isDiag ? 'Manual diagnostic pass from TEHarness TUI' : 'Manual wake from TEHarness TUI');
  try {
    const data = await apiCall(ep, 'POST', { reason });
    if (!data.state && data.doctor && ui.server) ui.server.doctor = data.doctor;
    scheduleRender();
    setToast(
      isClear
        ? 'Doctor provider cooldowns cleared ✓'
        : (isDiag ? 'Doctor diagnostic pass completed ✓' : 'Doctor wake executed ✓'),
      'mint',
      2800
    );
  } catch (e) {
    setToast(`Doctor ${action} failed: ${e.message}`, 'rose', 2800);
  }
}

let queueDialog = null;
let queueEditRequestSeq = 0;
let queueEditLoadingLeadId = null;
let queueEditPendingUpSteps = 0;

function toggleEnterBusyMode() {
  ui.enterBusyMode = ui.enterBusyMode === 'queue' ? 'steer' : 'queue';
  setToast(
    ui.enterBusyMode === 'queue'
      ? 'Enter while busy → Queue (Alt+Q for Steer)'
      : 'Enter while busy → Steer (Alt+Q for Queue)',
    ui.enterBusyMode === 'queue' ? 'amber' : 'cyan',
    2400
  );
  scheduleRender();
}

function loadQueuedItemIntoComposer(leadId, items, index, { preserveSavedDraft = false, draftsByQueueId = null } = {}) {
  if (!Array.isArray(items) || !items.length) return false;
  const clamped = Math.max(0, Math.min(items.length - 1, index));
  const item = items[clamped];
  const prev = ui.editingQueue;
  const savedDraft = preserveSavedDraft && prev ? prev.savedDraft : ui.draft;
  const savedCursor = preserveSavedDraft && prev ? prev.savedCursor : ui.cursor;
  const draftMap = draftsByQueueId || (preserveSavedDraft && prev?.draftsByQueueId) || new Map();
  const textToShow = draftMap.has(item.id) ? draftMap.get(item.id) : String(item.text || '');
  ui.editingQueue = {
    leadId,
    queueId: item.id,
    index: clamped,
    total: items.length,
    items,
    originalText: String(item.text || ''),
    savedDraft,
    savedCursor,
    draftsByQueueId: draftMap,
    saving: false,
  };
  ui.modal = null;
  queueDialog = null;
  ui.draft = textToShow;
  ui.cursor = ui.draft.length;
  ui.slashIdx = 0;
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  const navHint = items.length > 1 ? ' · ↑/↓ prev/next' : '';
  setToast(`Editing queued #${clamped + 1}/${items.length}${navHint} · Enter save · Esc cancel`, 'amber', 3200);
  scheduleRender();
  return true;
}

async function startEditingQueuedMessage(lead, { index = null } = {}) {
  if (!lead || !(lead.queue?.count > 0)) return false;
  if (queueEditLoadingLeadId === lead.id && index === null) {
    queueEditPendingUpSteps += 1;
    return true;
  }
  const seq = ++queueEditRequestSeq;
  queueEditLoadingLeadId = lead.id;
  queueEditPendingUpSteps = 0;
  try {
    const { items } = await apiCall(`/api/leads/${encodeURIComponent(lead.id)}/queue`);
    if (seq !== queueEditRequestSeq) return false;
    queueEditLoadingLeadId = null;
    const extraUp = queueEditPendingUpSteps;
    queueEditPendingUpSteps = 0;
    if (!Array.isArray(items) || !items.length) {
      setToast('No queued messages to edit', 'amber', 2200);
      return false;
    }
    const targetIdx = Number.isInteger(index) ? index : Math.max(0, items.length - 1 - extraUp);
    return loadQueuedItemIntoComposer(lead.id, items, targetIdx);
  } catch (err) {
    if (seq !== queueEditRequestSeq) return false;
    queueEditLoadingLeadId = null;
    queueEditPendingUpSteps = 0;
    setToast(`Queue edit failed · ${err.message}`, 'rose', 2800);
    return false;
  }
}

function stepEditingQueuedMessage(delta) {
  const eq = ui.editingQueue;
  if (!eq || !Array.isArray(eq.items) || !eq.items.length) return false;
  const draftMap = eq.draftsByQueueId || new Map();
  if (ui.draft !== eq.originalText) draftMap.set(eq.queueId, ui.draft);
  else draftMap.delete(eq.queueId);
  const nextIdx = eq.index + delta;
  if (nextIdx >= eq.items.length) {
    cancelEditingQueuedMessage({ announce: false });
    setToast('Back to composer', 'sub', 1500);
    return true;
  }
  if (nextIdx < 0) {
    setToast(`At first queued message (#1/${eq.items.length}) · ↓ next · Enter save`, 'amber', 2000);
    scheduleRender();
    return true;
  }
  return loadQueuedItemIntoComposer(eq.leadId, eq.items, nextIdx, { preserveSavedDraft: true, draftsByQueueId: draftMap });
}

function cancelEditingQueuedMessage({ announce = true } = {}) {
  const eq = ui.editingQueue;
  if (!eq) return false;
  ui.editingQueue = null;
  ui.draft = eq.savedDraft || '';
  ui.cursor = Math.max(0, Math.min(ui.draft.length, eq.savedCursor ?? ui.draft.length));
  ui.slashIdx = 0;
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  if (announce) setToast('Cancelled queued edit', 'sub', 1800);
  scheduleRender();
  return true;
}

async function saveEditingQueuedMessage() {
  const eq = ui.editingQueue;
  if (!eq || eq.saving) return;
  const text = ui.draft.trim();
  if (!text) {
    setToast('Queued message cannot be empty · Esc cancel or /queue to remove', 'amber', 3200);
    return;
  }
  eq.saving = true;
  scheduleRender();
  try {
    await apiCall(`/api/leads/${encodeURIComponent(eq.leadId)}/queue/${encodeURIComponent(eq.queueId)}`, 'PATCH', { text });
    if (ui.editingQueue !== eq) return;
    ui.editingQueue = null;
    ui.draft = eq.savedDraft || '';
    ui.cursor = Math.max(0, Math.min(ui.draft.length, eq.savedCursor ?? ui.draft.length));
    ui.slashIdx = 0;
    setToast(`Updated queued message #${eq.index + 1}`, 'mint', 2400);
    scheduleRender();
  } catch (err) {
    if (ui.editingQueue !== eq) return;
    eq.saving = false;
    if (err.code === 'queue_item_not_found') {
      ui.editingQueue = null;
      setToast('Queued message already started — kept your text in composer', 'amber', 3600);
    } else {
      const message = err.code === 'lead_unavailable' ? 'lead unavailable' : err.message;
      setToast(`Queue edit failed · ${message}`, 'rose', 3200);
    }
    scheduleRender();
  }
}

function openQueueDialog(leadId, index = 0) {
  queueDialog = { leadId, summary: null, request: 0, loading: true };
  ui.queueItems = [];
  ui.modal = 'queue';
  ui.modalIdx = index;
  scheduleRender();
  return refreshQueueDialog();
}

async function refreshQueueDialog() {
  const view = queueDialog;
  const lead = ui.server?.leads.find(item => item.id === view.leadId);
  if (!lead) {
    queueDialog = null;
    ui.modal = null;
    setToast('Queue unavailable · lead removed', 'amber');
    return;
  }
  const summary = JSON.stringify(lead.queue || {});
  if (view.summary === summary) return;
  view.summary = summary;
  const request = ++view.request;
  try {
    const { items } = await apiCall(`/api/leads/${encodeURIComponent(lead.id)}/queue`);
    if (ui.modal !== 'queue' || view !== queueDialog || request !== view.request) return;
    if (!Array.isArray(items)) throw new Error('Could not read the message queue');
    ui.queueItems = items;
    view.loading = false;
    scheduleRender();
  } catch (err) {
    if (ui.modal !== 'queue' || view !== queueDialog || request !== view.request) return;
    ui.modal = null;
    queueDialog = null;
    setToast(`Queue failed · ${err.message}`, 'rose');
  }
}

async function handleQueueCommand(cmd, arg) {
  const lead = targetLeadForComposer();
  if (!lead) {
    setToast('No active lead for /queue', 'amber');
    return;
  }
  const remove = cmd === '/queue remove';
  const edit = cmd === '/queue edit';
  if (edit) {
    const m = String(arg || '').trim().match(/^([1-9]\d*)(?:\s+([\s\S]+))?$/);
    if (!m) {
      setToast('Use /queue edit <n> [new text] (or press ↑)', 'amber');
      return;
    }
    const pos = Number(m[1]);
    const newText = (m[2] || '').trim();
    const leadId = encodeURIComponent(lead.id);
    try {
      const { items } = await apiCall(`/api/leads/${leadId}/queue`);
      const item = items[pos - 1];
      if (!item) {
        setToast(`Queue position ${pos} does not exist`, 'amber');
        return;
      }
      if (!newText) {
        loadQueuedItemIntoComposer(lead.id, items, pos - 1);
        return;
      }
      await apiCall(`/api/leads/${leadId}/queue/${encodeURIComponent(item.id)}`, 'PATCH', { text: newText });
      setToast(`Updated queued message #${pos}`, 'mint');
    } catch (err) {
      const message = err.code === 'queue_item_not_found' ? 'message left the queue'
        : err.code === 'lead_unavailable' ? 'lead unavailable' : err.message;
      setToast(`Queue edit failed · ${message}`, 'rose');
    }
    return;
  }
  const position = Number(arg);
  if (remove ? !(/^[1-9]\d*$/.test(arg) && Number.isSafeInteger(position)) : arg) {
    setToast('Use /queue, /queue edit <n> [text], /queue remove <n>, or /queue clear', 'amber');
    return;
  }
  const leadId = encodeURIComponent(lead.id);
  try {
    if (cmd === '/queue') return openQueueDialog(lead.id);
    if (cmd === '/queue clear') {
      const { removed } = await apiCall(`/api/leads/${leadId}/queue/clear`, 'POST', {});
      setToast(`Cleared ${removed} queued message${removed === 1 ? '' : 's'}`);
      return;
    }
    const visibleId = lead.queue?.previews?.[position - 1]?.id ??
      (queueDialog?.leadId === lead.id ? ui.queueItems[position - 1]?.id : null);
    const { items } = await apiCall(`/api/leads/${leadId}/queue`);
    const item = items[position - 1];
    if (!item) {
      setToast(`Queue position ${position} does not exist`, 'amber');
      return;
    }
    if (visibleId && visibleId !== item.id) {
      setToast('Queue changed · run /queue again', 'amber');
      return;
    }
    await apiCall(`/api/leads/${leadId}/queue/${encodeURIComponent(item.id)}`, 'DELETE');
    setToast(`Removed queued message ${position}`);
  } catch (err) {
    const message = err.code === 'queue_item_not_found' ? 'message left the queue'
      : err.code === 'lead_unavailable' ? 'lead unavailable' : err.message;
    setToast(`Queue failed · ${message}`, 'rose');
  }
}

let focusedNeed = null;

function openNeeds() {
  ui.modal = 'needs';
  ui.modalIdx = 0;
  scheduleRender();
}

async function openNeedsItem(item) {
  if (!item) return;
  focusedNeed = item;
  away.dismiss();
  await selectLead(item.leadId);
  if (activeLead()?.id !== item.leadId) return;
  const workerIndex = (activeLead().workers || []).findIndex(worker => worker.id === item.workerId);
  ui.view = workerIndex === -1 ? 'leads' : 'workers';
  if (workerIndex !== -1) ui.selectedWorkerIdx = workerIndex;
  mainViewMemo.key = '';
  ui.modal = item.kind === 'ask' ? null : 'needs-item';
  scheduleRender();
}

async function handleNeedsCommand(arg) {
  if (!arg) return openNeeds();
  if (arg === 'bell on' || arg === 'bell off') {
    const enabled = arg === 'bell on';
    try {
      saveNeedsBell(enabled);
      needsTerminal.setBell(enabled);
      setToast(`Needs you bell ${enabled ? 'on' : 'off'}`, 'mint');
    } catch {
      setToast('Could not save the Needs you bell setting', 'rose');
    }
    return;
  }
  const items = needsAttention(ui.server);
  const item = /^\d+$/.test(arg) ? items[Number(arg) - 1] : null;
  if (item) await openNeedsItem(item);
  else setToast('Use /needs, /needs <number>, or /needs bell on/off', 'amber');
}

async function handleSlashCommand(raw) {
  const [command, ...rest] = raw.trim().split(/\s+/);
  const head = /^\/(?:sign-in|reset-password|form-completion|quit)$/i.test(command) ? command.toLowerCase() : command;
  const cmd = head === '/queue' && ['remove', 'clear', 'edit'].includes(rest[0]) ? `${head} ${rest.shift()}` : head;
  const arg = rest.join(' ');
  if (cmd === '/quit') {
    ui.draft = '';
    ui.cursor = 0;
    ui.slashIdx = 0;
    cleanupAndExit(0);
    return;
  }
  if (cmd === '/sign-in' || cmd === '/reset-password' || cmd === '/form-completion') return sendPrompt(raw, ui.enterBusyMode);
  if (cmd === '/board') {
    if (arg) return sendPrompt(raw);
    ui.draft = '';
    ui.cursor = 0;
    ui.slashIdx = 0;
    openBoardModal();
    return;
  }
  if (cmd === '/native') {
    const restText = arg.trim();
    if (!restText) {
      ui.draft = '/native /';
      ui.cursor = ui.draft.length;
      ui.slashIdx = 0;
      setToast('Usage: /native /<command> [args] — pass verbatim to active CLI', 'cyan', 3200);
      scheduleRender();
      return;
    }
    const lead = targetLeadForComposer();
    if (!lead || !NATIVE_CLI_PROVIDER_TAGS[lead.provider]) {
      setToast('Select a native CLI lead (Antigravity, Claude, Codex, or Grok) for /native', 'amber', 3200);
      return;
    }
    const passText = restText.startsWith('/') ? restText : `/${restText}`;
    return sendPrompt(passText, 'steer', { nativeSlash: true });
  }
  if (head.startsWith('//') && head.length > 2) {
    const lead = targetLeadForComposer();
    if (!lead || !NATIVE_CLI_PROVIDER_TAGS[lead.provider]) {
      setToast('Select a native CLI lead (Antigravity, Claude, Codex, or Grok) to pass native commands', 'amber', 3200);
      return;
    }
    const passText = raw.trim().slice(1);
    return sendPrompt(passText, 'steer', { nativeSlash: true });
  }
  const isOwnedCommand = SLASH_COMMANDS.some((c) => c.cmd.toLowerCase() === cmd.toLowerCase())
    || ['/new', '/interrupt', '/delete', '/telogins', '/parallelism', '/rail', '/workspaces', '/live', '/offload', '/fleet', '/setup', '/start'].includes(cmd.toLowerCase());
  if (!isOwnedCommand) {
    const lead = targetLeadForComposer();
    if (lead && NATIVE_CLI_PROVIDER_TAGS[lead.provider]) {
      const matched = resolveNativeCmdForProvider(lead.provider, cmd);
      if (matched) {
        const passText = arg ? `${matched.cmd} ${arg}` : matched.cmd;
        return sendPrompt(passText, 'steer', { nativeSlash: true });
      }
      const others = findOtherProvidersForNativeCmd(cmd, lead.provider);
      if (others.length > 0) {
        const provNames = others.map((o) => NATIVE_CLI_PROVIDER_NAMES[o.provider] || o.provider).join(' / ');
        const firstProv = others[0].provider;
        setToast(`${cmd} is native to ${provNames} (active: ${NATIVE_CLI_PROVIDER_NAMES[lead.provider]}). Use /use ${firstProv} or /native ${cmd}`, 'amber', 4800);
        return;
      }
      // Unknown custom skill/command on an active CLI lead: pass through verbatim!
      return sendPrompt(raw.trim(), 'steer', { nativeSlash: true });
    }
  }
  ui.draft = '';
  ui.cursor = 0;
  ui.slashIdx = 0;
  if (cmd === '/help') {
    openHelpModal();
  } else if (cmd === '/goal' || cmd === '/loop' || cmd === '/scheduler' || cmd === '/sheduler') {
    const lead = targetLeadForComposer();
    if (!lead) {
      setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
      return;
    }
    const endpoint = cmd === '/goal'
      ? `/api/leads/${lead.id}/goal`
      : (cmd === '/loop' ? `/api/leads/${lead.id}/loop` : `/api/leads/${lead.id}/scheduler`);
    try {
      const res = await apiCall(endpoint, 'POST', { command: raw.trim(), mode: lead.mode, effort: lead.effort });
      setToast(res?.message || `${cmd} updated`, 'mint', 3400);
    } catch (err) {
      setToast(err.message, 'rose', 3200);
    }
  } else if (cmd === '/queue' || cmd === '/queue edit' || cmd === '/queue remove' || cmd === '/queue clear') {
    return handleQueueCommand(cmd, arg);
  } else if (cmd === '/accounts' || cmd === '/telogins') {
    openAccountsModal();
  } else if (cmd === '/computer') {
    const lead = activeLead();
    openComputerCard(lead && leadMessagesWithHistory(lead).findLast(message => computerCardId(message)));
  } else if (cmd === '/vault') {
    await handleVaultCommand(rest);
  } else if (cmd === '/logins') {
    await handleLoginsCommand(rest);
  } else if (cmd === '/rename') {
    const lead = activeLead();
    if (!lead || !arg) return setToast(lead ? 'Usage: /rename <name>' : 'Select a lead to rename', 'amber');
    try {
      await apiCall(`/api/leads/${lead.id}`, 'PATCH', { name: arg });
    } catch (err) {
      setToast(err.message, 'rose');
    }
  } else if (cmd === '/model' || cmd === '/use') {
    const lead = activeLead();
    if (!lead) {
      setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
      return;
    }
    if (arg) {
      const { items } = getAllModelPickerItems(lead);
      const qRaw = arg.trim();
      const q = qRaw.toLowerCase();
      const tuiProvAliases = {
        agy: 'antigravity', gemini: 'antigravity', gem: 'antigravity', google: 'antigravity', antigravity: 'antigravity',
        cld: 'claude', anthropic: 'claude', claude: 'claude',
        cdx: 'codex', openai: 'codex', codex: 'codex',
        grk: 'grok', xai: 'grok', grok: 'grok',
        teci: 'teci', te: 'te',
      };
      const matchesProvToken = (it, tok) => {
        const mapped = tuiProvAliases[tok] || tok;
        return it.provider.toLowerCase() === mapped
          || it.provider.toLowerCase().startsWith(mapped)
          || it.providerShort.toLowerCase() === tok
          || it.providerName.toLowerCase().includes(tok);
      };
      const tuiModelAliases = {
        'gemini-4-neon-xhigh': 'gemini-4-neon',
        'gemini-4-pro': 'gemini-4-carbon',
        'gemini-3.8-pro': 'gemini-4-carbon',
        'gemini-3-1-pro': 'gemini-4-carbon',
        'gemini-3.1-pro': 'gemini-4-carbon',
        'gemini-3.8-flash': 'gemini-4-hydrogen',
        'gemini-3-flash': 'gemini-4-hydrogen',
        'gemini-3.0-flash': 'gemini-4-hydrogen',
        'gemini-4-flash': 'gemini-4-hydrogen',
        'gemini-pro-orchestrator-carbon': 'gemini-pro-orchestrator',
        'grok-4.7-code': 'grok-4.7',
        'grok-4.7-fast': 'grok-4.7-build-fast',
        'gpt-5.3-codex': 'gpt-6.2-sol',
        'gpt-5.3-codex-spark': 'gpt-6.2-astra',
        'gpt-5.2-codex': 'gpt-6.1-sol',
        'claude-opus-4-6': 'claude-opus-5-5',
        'claude-sonnet-4-6': 'claude-sonnet-5-5',
        'claude-haiku-4-5': 'claude-haiku-5-5',
        'teci-2b-moe-v2.6': 'teci-preview',
      };
      const findModelItem = (pool, query) => {
        if (!query) return pool[0] || null;
        const aliasedQuery = tuiModelAliases[query] || query;
        const direct = pool.find((it) =>
          it.modelId.toLowerCase() === aliasedQuery
          || it.modelId.toLowerCase() === query
          || it.modelId.toLowerCase().includes(aliasedQuery)
          || it.short.toLowerCase().includes(query)
          || it.label.toLowerCase().includes(query)
        );
        if (direct) return direct;
        const parsedAgy = parseAgyEffortSuffixUi(query);
        if (parsedAgy) {
          const baseLow = (tuiModelAliases[parsedAgy.base.toLowerCase()] || parsedAgy.base).toLowerCase();
          const agyHit = pool.find((it) => it.provider === 'antigravity' && it.modelId.toLowerCase() === baseLow);
          if (agyHit) {
            const mEntry = getProviderModels('antigravity').find((m) => m.id === agyHit.modelId);
            const validEff = !Array.isArray(mEntry?.efforts) || !mEntry.efforts.length || mEntry.efforts.includes(parsedAgy.effort);
            return validEff ? { ...agyHit, inferredEffort: parsedAgy.effort } : agyHit;
          }
        }
        return null;
      };
      let match = null;
      if (q.includes(':')) {
        const [pPart, mPart] = q.split(':', 2);
        const pNorm = pPart.trim();
        const mNorm = (mPart || '').trim();
        match = findModelItem(items.filter((it) => matchesProvToken(it, pNorm)), mNorm);
      } else if (cmd === '/use') {
        const [pTok, ...mRest] = q.split(/\s+/);
        const mSub = mRest.join(' ');
        match = findModelItem(items.filter((it) => matchesProvToken(it, pTok)), mSub);
      } else {
        // First match current provider (fast same-vendor switch), then search across ALL providers + custom!
        const sameProv = items.filter((it) => it.provider === lead.provider && (it.customProviderId || null) === (lead.customProviderId || null));
        match = findModelItem(sameProv, q)
          || findModelItem(items, q)
          || items.find((it) => matchesProvToken(it, q));
      }
      if (match) {
        await selectLeadTarget(lead, match);
      } else {
        openModelModal(lead);
        setToast(`No agent/model matching "${arg}" — pick from list`, 'amber', 2200);
      }
    } else {
      openModelModal(lead);
    }
  } else if (cmd === '/add-api') {
    await addCustomProviderFromSlash('api-key', rest);
  } else if (cmd === '/add-cli') {
    await handleAddCliCommand(rest);
  } else if (cmd === '/setup' || cmd === '/start') {
    setToast('1) /add-cli all  ·  2) /accounts (free key: toolsenabled.ai/account/#teci-api)  ·  3) prompt or /spawn', 'white', 6000);
  } else if (cmd === '/stop' || cmd === '/interrupt') {
    await interruptLeadAction(targetLeadForComposer());
  } else if (cmd === '/close' || cmd === '/delete') {
    await closeLeadAction(activeLead());
  } else if (cmd === '/resume') {
    await handleResumeCommand(rest);
  } else if (cmd === '/fork') {
    let pinToSide = false;
    const nameParts = [];
    for (const tok of rest) {
      if (tok === '--side' || tok === '-s') pinToSide = true;
      else nameParts.push(tok);
    }
    await forkLeadAction(activeLead(), { name: nameParts.join(' ') || null, pinToSide });
  } else if (cmd === '/unpin') {
    await unpinSideChat();
  } else if (cmd === '/pin') {
    const q = arg.trim().toLowerCase();
    if (!q) {
      await togglePinActiveOrNext();
    } else if (q === 'off' || q === 'none' || q === 'clear') {
      await unpinSideChat();
    } else {
      const leads = orderedLeadsForNav();
      const match = leads.find((l) =>
        String(l.id || '').toLowerCase() === q
        || String(l.name || '').toLowerCase().includes(q)
        || String(l.provider || '').toLowerCase() === q
      );
      if (match) {
        await pinLeadToSide(match, { restoreMainId: ui.prevMainLeadId });
      } else {
        setToast(`No lead matching "${arg}" — use /pin <name> or Alt+P`, 'amber', 2400);
      }
    }
  } else if (cmd === '/live' || cmd === '/mode') {
    const reqMode = arg === 'preview' || arg === 'live-cli' ? arg : (arg === 'live' ? 'live-cli' : null);
    await toggleExecMode(reqMode);
  } else if (cmd === '/theme') {
    const tArg = arg.trim().toLowerCase();
    if (!tArg) {
      await setThemeAction(null);
    } else if (tArg === 'dark' || tArg === 'light') {
      await setThemeAction(tArg);
    } else {
      setToast('Usage: /theme [dark|light]', 'amber', 2200);
    }
  } else if (cmd === '/effort') {
    const lead = targetLeadForComposer();
    if (!lead) {
      setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
      return;
    }
    const efforts = getLeadEfforts(lead);
    if (!efforts.length) {
      setToast(`${resolveLeadModel(lead).label} uses fixed default effort (no selectable levels)`, 'sub', 3000);
      return;
    }
    const eArg = arg.trim().toLowerCase();
    if (!eArg) {
      await stepLeadEffort(lead, 1);
    } else {
      const norm = eArg === 'med' ? 'medium' : (eArg === 'min' ? 'minimal' : eArg);
      if (efforts.includes(norm)) {
        await patchTargetLead({ effort: norm }, `Effort → ${EFFORT_LABELS[norm] || norm}`);
      } else {
        setToast(`Supported efforts for ${resolveLeadModel(lead).short}: ${efforts.join(' | ')}`, 'amber', 3200);
      }
    }
  } else if (cmd === '/size' || cmd === '/parallel' || cmd === '/parallelism') {
    const pArg = arg.trim().toLowerCase();
    if (!pArg) {
      await cycleLeadParallelism(1);
    } else {
      await setFleetSelection(pArg);
    }
  } else if (cmd === '/fast' || cmd === '/ultrafast') {
    const lead = targetLeadForComposer();
    if (!lead) {
      setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
      return;
    }
    const tier = cmd.slice(1);
    if (!getLeadSupportedSpeedTiers(lead).includes(tier)) {
      setToast(`${resolveLeadModel(lead).label} does not support ${tier === 'fast' ? 'Fast' : 'Ultrafast'}`, 'amber', 3600);
      return;
    }
    const option = arg.toLowerCase();
    const current = getLeadSpeedTier(lead);
    if (!option) {
      await setLeadSpeedTier(lead, current === tier ? 'standard' : tier);
    } else if (option === 'on' || option === tier) {
      await setLeadSpeedTier(lead, tier);
    } else if (option === 'off') {
      if (current === tier) await setLeadSpeedTier(lead, 'standard');
    } else if (['standard', 'std', 'normal'].includes(option)) {
      await setLeadSpeedTier(lead, 'standard');
    } else {
      setToast(`Use ${cmd} [on|off]${cmd === '/fast' ? ' · /ultrafast selects Ultrafast' : ''}`, 'amber', 3000);
    }
  } else if (cmd === '/tx') {
    await cycleTxPreset();
  } else if (cmd === '/hero') {
    ui.view = ui.view === 'hero' ? 'leads' : 'hero';
    scheduleRender();
  } else if (cmd === '/spawn' || cmd === '/new') {
    openSpawnModal(null, arg || '');
  } else if (cmd === '/sidebar' || cmd === '/rail') {
    toggleLeftSidebar();
  } else if (cmd === '/side') {
    toggleRightSideChat();
  } else if (cmd === '/copy') {
    const mode = (rest[0] || '').toLowerCase();
    copyLeadContent(mode === 'code' || mode === 'all' ? mode : 'last');
  } else if (cmd === '/messages') {
    openMessageChoices();
  } else if (cmd === '/select') {
    toggleMouseSelectMode();
  } else if (cmd === '/trace') {
    toggleToolTrace();
  } else if (cmd === '/away') {
    ui.view = 'leads';
    void away.open(arg);
  } else if (cmd === '/needs') {
    await handleNeedsCommand(arg);
  } else if (cmd === '/offload') {
    const want = (rest[0] || '').toLowerCase();
    if (want === 'on' || want === 'off') await setOffloadMode(want);
    else await toggleTeciApi();
  } else if (cmd === '/computers') {
    if (!arg) {
      await openComputersModal();
    } else {
      const tokens = rest.filter(Boolean);
      const modeToken = tokens.length >= 2 ? tokens[tokens.length - 1].toLowerCase() : '';
      const wantsWork = ['work', 'worker', 'workers', 'on', 'true', 'enable', 'enabled'].includes(modeToken);
      const wantsViewer = ['viewer', 'viewer-only', 'thin', 'off', 'false', 'disable', 'disabled'].includes(modeToken);
      if (wantsWork || wantsViewer) {
        const query = tokens.slice(0, -1).join(' ').toLowerCase();
        const [fleetRes, connRes] = await Promise.all([
          apiCall('/api/fleet', 'GET').catch(() => null),
          apiCall('/api/connected-computers').catch(() => null),
        ]);
        const rows = buildComputersModalRows(fleetRes?.fleet || null, connRes?.devices || null);
        const match = rows.find((r) =>
          r.name.toLowerCase() === query || r.id.toLowerCase() === query || r.computerId.toLowerCase() === query
        ) || rows.find((r) =>
          r.name.toLowerCase().includes(query) || r.id.toLowerCase().includes(query)
        );
        if (!match) {
          setToast(`No computer matched "${tokens.slice(0, -1).join(' ')}" · use /computers to list`, 'amber', 3200);
        } else {
          await toggleComputerWorkerMode(match, wantsWork);
        }
      } else {
        await openComputersModal();
      }
    }
  } else if (cmd === '/passkey') {
    const sub = (rest[0] || '').toLowerCase();
    if (!sub) {
      await openPasskeyModal();
    } else if (sub === 'on' || sub === 'off') {
      await mutatePasskeySharing({ action: 'set-enabled', enabled: sub === 'on' }, `Passkey sharing → ${sub.toUpperCase()}`);
    } else if (sub === 'mode' || sub === 'scope') {
      const m = (rest[1] || '').toLowerCase();
      if (!m || m === 'toggle') {
        await mutatePasskeySharing({ action: 'toggle-scope-mode' });
      } else {
        const scopeMode = m.startsWith('workspace') ? 'workspaces' : 'computers';
        await mutatePasskeySharing({ action: 'set-scope-mode', scopeMode }, `Passkey scope → ${scopeMode === 'workspaces' ? 'Per workspace' : 'Per computer'}`);
      }
    } else if (sub === 'share') {
      const m = (rest[1] || '').toLowerCase();
      toggleLocalViewPasskeyShare(m === 'on' ? true : (m === 'off' ? false : null));
    } else if (sub === 'source' && rest[1]) {
      await mutatePasskeySharing({ action: 'set-source', sourceComputerId: rest[1] }, `Passkey source → ${rest[1]}`);
    } else if (sub === 'target' && rest[1]) {
      const m = (rest[2] || '').toLowerCase();
      const explicit = m === 'on' ? true : (m === 'off' ? false : undefined);
      await mutatePasskeySharing({ action: 'toggle-target', computerId: rest[1], ...(explicit !== undefined ? { enabled: explicit } : {}) });
    } else if ((sub === 'workspace' || sub === 'ws') && rest[1]) {
      const m = (rest[2] || '').toLowerCase();
      const explicit = m === 'on' ? true : (m === 'off' ? false : undefined);
      await mutatePasskeySharing({ action: 'toggle-workspace', workspaceId: rest[1], ...(explicit !== undefined ? { enabled: explicit } : {}) });
    } else {
      await openPasskeyModal();
    }
  } else if (cmd === '/teci') {
    await setTeciNodesSelection(arg);
  } else if (cmd === '/fleet') {
    const fArg = arg.trim().toLowerCase();
    if (fArg && !['sync', 'reconcile'].includes(fArg)) {
      await setFleetSelection(fArg);
      return;
    }
    try {
      if (fArg === 'sync' || fArg === 'reconcile') {
        const synced = await apiCall('/api/fleet', 'POST', { action: 'reconcile' });
        const f = synced?.fleet || {};
        setToast(`Fleet FRA synced · ${f.computersCount || 1} computer(s), ${f.windowsWorkerCount || 0} Windows worker(s)`, 'mint', 3200);
        scheduleRender();
      } else {
        await openComputersModal();
      }
    } catch (err) {
      setToast(`Fleet check failed: ${err.message}`, 'rose', 3000);
    }
  } else if (cmd === '/doctor') {
    if (arg === 'wake') {
      await runDoctorAction('wake');
    } else if (arg === 'diagnose' || arg === 'diag') {
      await runDoctorAction('diagnose');
    } else if (arg === 'clear' || arg === 'clear-cooldowns') {
      await runDoctorAction('clear-cooldowns');
    } else {
      ui.view = 'system';
      const d = ui.server?.doctor || {};
      const r = d.activeRoute || {};
      setToast(`Doctor ${d.enabled === false ? 'PAUSED' : 'ALIVE'} · ${r.provider || 'claude'}:${r.model || 'claude-opus-5-5'} (${r.effort || 'xhigh'})`, 'mint', 2800);
      scheduleRender();
    }
  } else if (cmd === '/settings') {
    const [k, v] = rest;
    if (!k) {
      ui.modal = 'settings';
      ui.settingsIdx = 0;
      scheduleRender();
    } else if (k === 'preview' || k === 'live-cli' || k === 'live') {
      await toggleExecMode(k === 'live' ? 'live-cli' : k);
    } else if (k === 'act' || k === 'actPermission') {
      const nextAct = ['ask', 'accept-edits', 'full'].includes(v) ? v : 'accept-edits';
      await patchSettingsAction({ actPermission: nextAct }, `ACT Permission → ${nextAct}`);
    } else if (k === 'timeout' || k === 'turnTimeoutSec' || k === 'limit') {
      const raw = rest.slice(1).join(' ');
      const secs = parseTurnTimeoutSec(raw);
      if (!raw || secs === undefined) {
        setToast('Usage: /settings timeout <unlimited | 45m | 3h | 2d | seconds>', 'amber', 3600);
        scheduleRender();
      } else {
        await patchSettingsAction({ turnTimeoutSec: secs }, `Turn time limit → ${formatDurationSec(secs)}`);
      }
    } else if (k === 'continue' || k === 'continuations' || k === 'cont' || k === 'turns') {
      const n = parseMaxContinuations(v ?? '');
      if (n === undefined) {
        setToast('Usage: /settings continue <0 | 1 | 2 | … | unlimited>', 'amber', 3600);
        scheduleRender();
      } else {
        await patchSettingsAction({ maxTurnTimeoutContinuations: n }, `Automatic continuations → ${n}`);
      }
    } else if (k === 'fleet') {
      const rawLvl = String(rest[1] || '').trim().toLowerCase();
      const lvl = resolveParallelismAlias(rawLvl);
      const rawVal = rest[2];
      const parsed = lvl ? parseFleetLimitValue(lvl, rawVal) : undefined;
      if (!lvl || rawVal === undefined || parsed === undefined) {
        setToast('Usage: /settings fleet <standard|efficient-fast|max-ship> <f(x)|auto|1..512>', 'amber', 3800);
        scheduleRender();
      } else {
        const shown = parsed === null ? 'f(x)' : String(parsed);
        await patchSettingsAction({ fleetLimits: { [lvl]: parsed } }, `Fleet ${PARALLEL_LABELS[lvl] || lvl} cap → ${shown}`);
      }
    } else {
      ui.modal = 'settings';
      ui.settingsIdx = 0;
      scheduleRender();
    }
  } else if (cmd === '/feedback') {
    await submitFeedbackAction(arg);
  } else if (cmd === '/connect') {
    await connectThisComputerAction(arg);
  } else if (cmd === '/files') {
    openFolderPicker();
  } else if (cmd === '/workspace' || cmd === '/workspaces') {
    if (rest[0] === 'add') {
      openWorkspaceEditor(null, {name: rest[1], path: rest[2], computerId: rest[3], mode: rest[4] === 'new' ? 'new' : 'existing'});
      if (rest[1] && rest[2]) await saveWorkspace(ui.workspaceDraft);
    } else {
      openWorkspaceList();
    }
  } else if (cmd === '/isolation') {
    await handleIsolationCommand(arg);
  } else if (cmd === '/worker') {
    const lead = activeLead();
    if (!lead) {
      setToast('No active leads · press Alt+N or /new to spawn a lead', 'amber', 2400);
      return;
    }
    const comps = getAllowedDispatchWorkerComputersForLead(lead);
    const args = [...rest];
    const target = args.length && comps.find(c => c.id === args[0] || c.name?.toLowerCase() === args[0]?.toLowerCase());
    if (target) args.shift();
    let provider;
    if (args[0] === '--provider') {
      args.shift();
      provider = args.shift();
      if (!provider) return setToast('Enter a vendor after --provider', 'amber');
    }
    ui.view = 'workers';
    await dispatchWorker('local', {
      computerId: target?.id,
      provider,
      objective: args.join(' ') || `Check ${workspaceBasename(lead.workspace)}`,
    });
  } else if (cmd === '/pr') {
    await stagePrAction();
  } else if (cmd === '/native') {
    ui.draft = '/native /';
    ui.cursor = ui.draft.length;
    scheduleRender();
  } else {
    setToast(`Unknown command ${cmd} (try /help, /native, /settings, /worker, /workspace, /feedback, /doctor clear)`, 'amber');
  }
}

function cycleComposerTarget() {
  const sLead = sideLeads()[0] || null;
  if (!ui.showSideChats) {
    ui.showSideChats = true;
    ui.view = 'leads';
    ui.histIdx = -1;
    ui.histDraftBackup = '';
    mainViewMemo.key = '';
    if (sLead) {
      ui.composerTarget = sLead.id;
      ui.sideEmptyFocused = false;
      if (sLead.unread > 0) clearLeadUnread(sLead);
      setToast(`Side Chat opened → ${sLead.name} · Shift+←/→ walks panes`, 'cyan', 2400);
    } else {
      ui.composerTarget = 'main';
      ui.sideEmptyFocused = true;
      setToast('Side Chat opened · press Alt+P to pin a lead', 'white', 2400);
    }
    scheduleRender(true);
    return;
  }
  if (!sLead) {
    ui.showSideChats = false;
    ui.composerTarget = 'main';
    ui.sideEmptyFocused = false;
    ui.histIdx = -1;
    ui.histDraftBackup = '';
    mainViewMemo.key = '';
    setToast('Side Chat hidden · Tab or Alt+V to open', 'sub', 2200);
    scheduleRender(true);
    return;
  }
  ui.view = 'leads';
  ui.sideEmptyFocused = false;
  ui.composerTarget = ui.composerTarget === 'main' ? sLead.id : 'main';
  ui.histIdx = -1;
  ui.histDraftBackup = '';
  const tgt = targetLeadForComposer();
  if (tgt && tgt.unread > 0) clearLeadUnread(tgt);
  setToast(
    ui.composerTarget === 'main'
      ? `Composer → Main Lead: ${tgt?.name}`
      : `Composer → Side Chat: ${tgt?.name}`,
    ui.composerTarget === 'main' ? 'mint' : 'cyan',
    2200
  );
}

function walkLeadsVertical(delta = 1) {
  const leads = orderedLeadsForNav();
  if (leads.length <= 1) return;
  const idx = Math.max(0, leads.findIndex((l) => l.id === activeLead()?.id));
  const next = leads[(idx + delta + leads.length) % leads.length];
  if (next) selectLead(next.id);
}

function walkHorizontalPanes(delta = 1) {
  const stops = VIEWS.map(({ id }) => id === 'leads' ? 'leads:main' : id);
  if (ui.showSideChats) stops.splice(stops.indexOf('leads:main') + 1, 0, 'leads:side');
  const curStop = ui.view === 'leads'
    ? (ui.showSideChats && (ui.composerTarget !== 'main' || ui.sideEmptyFocused) ? 'leads:side' : 'leads:main')
    : ui.view;
  const idx = Math.max(0, stops.indexOf(curStop));
  const next = stops[(idx + delta + stops.length) % stops.length];
  ui.scrollOffset = 0;
  if (next === 'leads:side') {
    ui.view = 'leads';
    const sLead = sideLeads()[0] || null;
    if (sLead) {
      ui.composerTarget = sLead.id;
      ui.sideEmptyFocused = false;
      if (sLead.unread > 0) clearLeadUnread(sLead);
      setToast(`Side Chat → ${sLead.name}`, 'cyan', 1800);
    } else {
      ui.composerTarget = 'main';
      ui.sideEmptyFocused = true;
      setToast('Side Chat (unpinned · Alt+P to pin)', 'white', 1800);
    }
    ui.histIdx = -1;
    ui.histDraftBackup = '';
  } else if (next === 'leads:main') {
    ui.view = 'leads';
    ui.composerTarget = 'main';
    ui.sideEmptyFocused = false;
    ui.histIdx = -1;
    ui.histDraftBackup = '';
  } else {
    ui.view = next;
    ui.composerTarget = 'main';
    ui.sideEmptyFocused = false;
  }
  mainViewMemo.key = '';
  scheduleRender(true);
}

// ---------------------------------------------------------------------------
// Rendering — Top Chrome (Serene Single Row + Glowing Underline Rail)
// ---------------------------------------------------------------------------
function renderTopChrome(W) {
  const st = ui.server;
  const isHero = ui.view === 'hero';
  const honest = !isHero && isHonestLiveState(st);
  const rows = [];

  // Brand wordmark: mint "TE" + white "Harness" (13 cells with its margins).
  let left = `${C.bgBar}  ${C.mintBr}${BOLD}TE${RST}${C.bgBar}${C.white}${BOLD}Harness${RST}${C.bgBar}  `;
  let col = 14;
  let activeStart = 14;
  let activeLen = 7;

  // Tab names always show whole. A terminal too narrow for the usual row loses the gaps between tabs first, then
  // the wordmark shrinks to "TE", then it is left out. Narrower still, the row shows the tabs around the open one
  // and marks the tabs off either edge with ‹ ›.
  const tabCells = VIEWS.map((t) => ({ t, text: ` ${t.label} `, w: t.label.length + 2 }));
  const tabsW = (gapW) => tabCells.reduce((acc, c) => acc + c.w + gapW, 0);
  let tabGap = 1;
  let shownTabs = tabCells;
  let moreLeft = false;
  let moreRight = false;
  if (13 + tabsW(1) > W) {
    tabGap = 0;
    if (13 + tabsW(0) > W) {
      const shortBrand = 6 + tabsW(0) <= W;
      left = shortBrand ? `${C.bgBar}  ${C.mintBr}${BOLD}TE${RST}${C.bgBar}  ` : `${C.bgBar}`;
      col = shortBrand ? 7 : 1;
      if (!shortBrand && tabsW(0) > W) {
        const openIdx = Math.max(0, tabCells.findIndex((c) => c.t.id === ui.view));
        let lo = openIdx;
        let hi = openIdx;
        let used = tabCells[openIdx].w;
        const fits = (extra, l, h) => used + extra + (l > 0 ? 1 : 0) + (h < tabCells.length - 1 ? 1 : 0) <= W;
        for (;;) {
          if (hi + 1 < tabCells.length && fits(tabCells[hi + 1].w, lo, hi + 1)) { hi += 1; used += tabCells[hi].w; continue; }
          if (lo > 0 && fits(tabCells[lo - 1].w, lo - 1, hi)) { lo -= 1; used += tabCells[lo].w; continue; }
          break;
        }
        shownTabs = tabCells.slice(lo, hi + 1);
        moreLeft = lo > 0;
        moreRight = hi < tabCells.length - 1;
      }
    }
  }

  const inactiveTabCol = isHero ? C.muted : RD.muted;
  if (moreLeft) { left += `${C.bgBar}${inactiveTabCol}‹`; col += 1; }
  for (const { t, text: textPlain, w } of shownTabs) {
    const active = ui.view === t.id;
    if (active) { activeStart = col; activeLen = w; }
    registerHit(1, col, col + w - 1, () => { ui.view = t.id; ui.scrollOffset = 0; scheduleRender(); }, t.label);
    left += active
      ? `${C.bgCardHi}${C.white}${BOLD}${textPlain}${RST}${C.bgBar}${' '.repeat(tabGap)}`
      : `${C.bgBar}${inactiveTabCol}${textPlain}${RST}${C.bgBar}${' '.repeat(tabGap)}`;
    col += w + tabGap;
  }
  if (moreRight) left += `${C.bgBar}${inactiveTabCol}›`;

  // Serene Top Bar: Collective white offload pill (or honest live-engine pill in live-cli) + primary white + New CTA + Live status
  const m = st?.offloadPolicy?.metrics || {};
  let offloadPlain;
  if (honest) {
    const eng = getHonestEngineSummary(st);
    const realSaved = Number(m.dollarsSavedToday ?? m.savedUsd ?? 0);
    const topPct = typeof m.todayQuotaSavedPct === 'number'
      ? m.todayQuotaSavedPct
      : (typeof m.quotaSavedPct === 'number' ? m.quotaSavedPct : (m.offloadPct ?? 0));
    const cliTotal = Math.max(
      (Number(st?.savings?.cliTokensIn) || 0) + (Number(st?.savings?.cliTokensOut) || 0),
      Number(m.frontierTokensTotal) || 0,
      (Number(m.cliTokensIn) || 0) + (Number(m.cliTokensOut) || 0),
    );
    if (realSaved > 0) {
      offloadPlain = ` ◈ ${topPct}% · ${fmtSavedUsd(realSaved)} `;
    } else if (cliTotal > 0) {
      offloadPlain = ` ◈ ${fmtTokenCount(cliTotal)} · ${eng.shortLabel} `;
    } else {
      offloadPlain = ` ◈ ${eng.shortLabel} `;
    }
  } else {
    offloadPlain = ` ◈ ${m.offloadPct ?? 0}% · ${fmtSavedUsd(m.dollarsSavedToday ?? 0)} `;
  }
  const offloadStyled = `${C.bgLit}${C.white}${BOLD}${offloadPlain}${RST}`;

  const spawnPlain = ' + New ';
  const spawnStyled = `${C.bgPrimary}${C.inkDark}${BOLD}${spawnPlain}${RST}`;

  let statusPlain;
  let statusStyled;
  if (isHero) {
    // Keep Hero frame 100% bit-identical to scripts/hero-lock.json
    statusPlain = ui.connected ? ' ● Live ' : ' ○ Offline ';
    statusStyled = ui.connected ? `${C.bgBar}${C.white}${statusPlain}` : `${C.bgBar}${C.rose}${statusPlain}`;
  } else if (!ui.connected) {
    statusPlain = ' ○ Offline ';
    statusStyled = `${C.bgBar}${C.rose}${statusPlain}`;
  } else if (getExecMode() === 'live-cli') {
    statusPlain = ' ● Live CLI ';
    statusStyled = `${C.bgBar}${C.white}${BOLD}${statusPlain}${RST}`;
  } else {
    statusPlain = ' ○ Preview ';
    statusStyled = `${C.bgBar}${RD.sub}${statusPlain}`;
  }

  const leftW = cellLen(left);
  let pieces = [
    { plain: offloadPlain, styled: offloadStyled, action: () => { ui.view = 'offload'; scheduleRender(); }, label: 'Offload', prio: 0 },
    { plain: spawnPlain, styled: spawnStyled, action: () => openSpawnModal(), label: 'SpawnLead', prio: 1 },
    { plain: statusPlain, styled: statusStyled, action: null, label: 'Status', prio: 2 },
  ];
  const needsCount = isHero ? 0 : needsAttention(st).length;
  const needsPlain = ` Needs you ${needsCount} `;
  if (needsCount) {
    pieces.unshift({ plain: needsPlain, styled: `${C.bgBar}${C.amber}${BOLD}${needsPlain}${RST}`,
      action: openNeeds, label: 'Needs you', prio: 3 });
  }

  // Drop lowest-priority pill gracefully only on very narrow terminals
  while (pieces.length > 1) {
    const rw = pieces.reduce((acc, p) => acc + cellLen(p.plain) + 1, 0);
    if (leftW + 1 + rw <= W) break;
    let dropIdx = 0;
    for (let i = 1; i < pieces.length; i++) {
      if (pieces[i].prio < pieces[dropIdx].prio) dropIdx = i;
    }
    pieces.splice(dropIdx, 1);
  }
  // The last pill left is shown whole or not at all (a "Needs you" count then gets its own row below).
  if (pieces.length === 1 && leftW + 1 + cellLen(pieces[0].plain) + 1 > W) pieces = [];

  const rightW = pieces.reduce((acc, p) => acc + cellLen(p.plain) + 1, 0);
  const gap = Math.max(1, W - leftW - rightW);
  let rCol = leftW + gap + 1;
  let rightStr = '';
  for (const p of pieces) {
    const pw = cellLen(p.plain);
    if (p.action && rCol + pw - 1 <= W) {
      registerHit(1, rCol, rCol + pw - 1, p.action, p.label);
    }
    rightStr += `${p.styled}${C.bgBar} `;
    rCol += pw + 1;
  }

  rows.push(padCell(`${left}${C.bgBar}${' '.repeat(gap)}${rightStr}`, W, C.bgBar));

  // Row 2: Hairline divider with lit collective white active-tab accent bar
  const pre = Math.min(W, Math.max(0, activeStart - 1));
  const lit = Math.max(0, Math.min(activeLen, W - pre));
  const post = Math.max(0, W - pre - lit);
  rows.push(`${C.bgMain}${C.borderLo}${'─'.repeat(pre)}${C.white}${BOLD}${'━'.repeat(lit)}${RST}${C.bgMain}${C.borderLo}${'─'.repeat(post)}${RST}`);
  if (needsCount && leftW + 2 + cellLen(needsPlain) > W) {
    rows.push(padCell(`${C.amber}${BOLD}${needsPlain}`, W, C.bgBar));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Rendering — Left Column: Workspace-Grouped Leads Rail + Auto-Manage + Quota
// ---------------------------------------------------------------------------
function computeRailLeadWindow(groups, topLeadIdx, availListRows) {
  const flat = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const grp = groups[gi];
    for (const lead of grp.leads) {
      flat.push({ grp, gi, lead, leadIdx: flat.length });
    }
  }
  if (!flat.length) {
    return { startIdx: 0, endIdx: -1, items: [], hiddenAbove: 0, hiddenBelow: 0, total: 0 };
  }
  const startIdx = Math.max(0, Math.min(flat.length - 1, topLeadIdx || 0));
  // Reserve a constant 1 row at the bottom for the scroll indicator so advancing topIdx by 1
  // always scrolls the sidebar by 1 lead without budget oscillation.
  const listBudget = Math.max(3, availListRows - 1);
  const items = [];
  let used = 0;
  let prevGi = -1;
  for (let i = startIdx; i < flat.length; i++) {
    const entry = flat[i];
    const needHdr = items.length === 0 || entry.gi !== prevGi;
    const cost = (needHdr ? 1 : 0) + 2;
    if (used + cost > listBudget && items.length > 0) break;
    items.push(entry);
    used += cost;
    prevGi = entry.gi;
  }
  const endIdx = startIdx + items.length - 1;
  return {
    startIdx,
    endIdx,
    items,
    hiddenAbove: startIdx,
    hiddenBelow: Math.max(0, flat.length - 1 - endIdx),
    total: flat.length,
  };
}

function renderLeftRail(railW, H, startRow) {
  const lines = [];
  const availW = railW - 1; // columns inside rail left of │ divider
  const innerW = railW - 2; // 1 col right margin before │
  const st = ui.server;
  const isHero = ui.view === 'hero';
  const honest = !isHero && isHonestLiveState(st);
  // Keep Hero rail 100% bit-identical to scripts/hero-lock.json; brighten working views with RD.*
  const rText = isHero ? C.text : RD.text;
  const rSub = isHero ? C.sub : RD.sub;
  const rMuted = isHero ? C.muted : RD.muted;
  const rDim = isHero ? C.dim : RD.muted;
  const rRule = isHero ? C.borderLo : RD.borderLo;
  const leads = st?.leads || [];
  const mainId = activeLead()?.id;
  const pinnedSet = new Set(sideLeads({ forHeroLock: isHero }).map((l) => l.id));

  const pushRow = (content, bgFill = C.bgRail) => {
    lines.push(`${padCell(content, availW, bgFill)}${C.bgMain}${rRule}│${RST}`);
  };

  // Header
  const r0 = startRow + lines.length;
  const hdrLeft = `${C.bgRail} ${C.white}${BOLD}LEADS${RST}${C.bgRail} ${rDim}(${leads.length})`;
  const newBtn = `${C.bgPill}${C.white}${BOLD} + New ${RST}`;
  const sp = Math.max(1, innerW - cellLen(hdrLeft) - cellLen(newBtn));
  registerHit(r0, railW - 8, railW - 2, () => openSpawnModal(), 'NewLead');
  pushRow(`${hdrLeft}${C.bgRail}${' '.repeat(sp)}${newBtn}`);
  pushRow(`${C.bgRail} ${rRule}${'─'.repeat(Math.max(4, innerW - 1))}`);

  // Workspace-Grouped Leads List: Workspace -> (Topic + Mind Hue Vendor + Model)
  const footerRows = isHero ? 6 : 4;
  const maxListEnd = Math.max(lines.length, H - footerRows);
  const availListRows = Math.max(0, maxListEnd - lines.length);
  const groups = groupLeadsByWorkspace(leads);
  const totalCompactRows = groups.reduce((acc, g) => acc + 1 + g.leads.length * 2, 0);
  const useGroupSpacer = groups.length > 1 && (lines.length + totalCompactRows + (groups.length - 1) <= maxListEnd);

  const pushGroupHeader = (grp) => {
    const hdrRowY = startRow + lines.length;
    const plusPlain = ' + ';
    const plusBtn = `${C.bgCard}${C.white}${BOLD}${plusPlain}${RST}`;
    const wsCompTag = (!isHero && grp.computerId && grp.computerId !== 'local')
      ? ` @${truncPlain(computerDisplayName(grp.computerId), 7)}`
      : '';
    const labelBudget = Math.max(6, innerW - 3 - cellLen(plusPlain) - cellLen(wsCompTag));
    const lblFitted = truncPlain(grp.label, labelBudget);
    const gitTag = (!wsCompTag && grp.isGitRepo && cellLen(lblFitted) + 4 <= labelBudget) ? ` ${rMuted}git` : '';
    const wsLeft = `${C.bgRail} ${rMuted}◇ ${rSub}${BOLD}${lblFitted}${RST}${C.bgRail}${wsCompTag ? `${rMuted}${wsCompTag}` : gitTag}`;
    const wsGap = Math.max(0, innerW - cellLen(wsLeft) - cellLen(plusPlain));
    registerHit(hdrRowY, railW - 4, innerW, () => openSpawnModal(grp.workspace, '', null, grp.id, grp.computerId), `SpawnIn:${grp.label}`);
    pushRow(`${wsLeft}${C.bgRail}${' '.repeat(wsGap)}${plusBtn}`, C.bgRail);
  };

  const pushLeadRows = (lead) => {
    const isMain = lead.id === mainId;
    const isPinned = pinnedSet.has(lead.id);
    const prov = isHero ? (st?.providers?.[lead.provider] || { short: 'AGY' }) : resolveLeadProviderInfo(lead);
    const pCol = PROV_COLOR[lead.provider] || C.white;
    const hasAsk = (lead.asks || []).some((a) => !a.resolved);
    const reachActive = !isHero && activeReachWorker(lead);
    // Collective rule: lead dot is its mind hue; amber = needs you; rose = failed
    const dot = hasAsk
      ? `${C.amber}▲`
      : lead.status === 'failed' || lead.status === 'error'
        ? `${C.rose}✗`
        : (lead.status === 'working' || reachActive)
          ? `${pCol}${SPINNER[ui.spinFrame % SPINNER.length]}`
          : `${pCol}●`;

    const rowBg = isMain ? C.bgCardHi : C.bgRail;
    const rowY = startRow + lines.length;
    registerHit(rowY, 1, availW, () => selectLead(lead.id), `Lead:${lead.name}`);
    registerHit(rowY + 1, 1, availW, () => selectLead(lead.id), `Lead:${lead.name}`);
    if (!isHero && !isMain) {
      registerHit(rowY, Math.max(2, availW - 2), availW, () => pinLeadToSide(lead), `PinSide:${lead.name}`);
    }

    const leadBar = isMain ? `${pCol}┃` : ' ';
    const compSuffix = (!isHero && lead.computerId && lead.computerId !== 'local')
      ? `@${truncPlain(computerDisplayName(lead.computerId), 7)}`
      : '';
    const pinSym = isPinned && lead.unread > 0
      ? '•║'
      : (isPinned ? '║' : (lead.unread > 0 ? '•' : ''));
    const pinStyled = isPinned && lead.unread > 0
      ? `${C.amber}•${rSub}║`
      : (isPinned ? `${rMuted}║` : (lead.unread > 0 ? `${C.amber}•` : ''));
    const rightPlain = compSuffix ? (pinSym ? `${compSuffix} ${pinSym}` : compSuffix) : pinSym;
    const rightStyled = compSuffix ? (pinSym ? `${rMuted}${compSuffix} ${pinStyled}` : `${rMuted}${compSuffix}`) : pinStyled;
    const titleBudget = Math.max(6, innerW - 3 - (rightPlain ? cellLen(rightPlain) + 1 : 0));
    const title = truncPlain(lead.name, titleBudget);
    const r1Gap = rightPlain ? Math.max(1, innerW - 3 - cellLen(title) - cellLen(rightPlain)) : 0;
    pushRow(
      `${rowBg}${leadBar}${dot} ${isMain ? `${BOLD}${C.white}` : rText}${title}${RST}${rowBg}${rightPlain ? `${' '.repeat(r1Gap)}${rightStyled}` : ''}`,
      rowBg
    );

    // Calm mind-hue vendor short + full model + honest token/offload metric
    const badgeW = cellLen(prov.short);
    const leadTok = getLeadTokensUsed(lead);
    const pctTxt = honest
      ? (leadTok > 0 ? fmtTokenCount(leadTok, true) : (lead.offloadPct ? `${lead.offloadPct}%` : ''))
      : `${lead.offloadPct ?? 0}%`;
    const resolved = resolveLeadModel(lead);
    const modelAreaW = Math.max(5, innerW - 3 - badgeW);
    const modelBudget = pctTxt ? Math.max(4, modelAreaW - pctTxt.length - 1) : modelAreaW;
    const modelTxt = truncPlain(resolved.short, modelBudget);
    const mGap = pctTxt ? Math.max(1, modelAreaW - cellLen(modelTxt) - pctTxt.length) : 0;
    pushRow(
      `${rowBg}${leadBar} ${pCol}${BOLD}${prov.short}${RST}${rowBg} ${rSub}${modelTxt}${pctTxt ? `${' '.repeat(mGap)}${rDim}${pctTxt}` : ''}`,
      rowBg
    );
  };

  let renderedLeads = 0;
  let overflowed = false;
  if (!isHero && totalCompactRows > availListRows && leads.length > 0) {
    const orderedLeads = groups.flatMap((g) => g.leads);
    const selectedIdx = orderedLeads.findIndex((l) => l.id === mainId);
    let topIdx = Math.max(0, Math.min(orderedLeads.length - 1, ui.railScrollLeadIdx || 0));
    if (ui.railLastSelectedLeadId !== mainId) {
      ui.railLastSelectedLeadId = mainId;
      if (selectedIdx >= 0) {
        if (selectedIdx < topIdx) {
          topIdx = selectedIdx;
        } else {
          let probeWin = computeRailLeadWindow(groups, topIdx, availListRows);
          while (selectedIdx > probeWin.endIdx && topIdx < selectedIdx) {
            topIdx += 1;
            probeWin = computeRailLeadWindow(groups, topIdx, availListRows);
          }
        }
      }
    }
    while (topIdx > 0 && computeRailLeadWindow(groups, topIdx - 1, availListRows).endIdx >= orderedLeads.length - 1) {
      topIdx -= 1;
    }
    ui.railScrollLeadIdx = topIdx;
    const win = computeRailLeadWindow(groups, topIdx, availListRows);
    let lastGi = -1;
    for (const item of win.items) {
      if (item.gi !== lastGi) {
        pushGroupHeader(item.grp);
        lastGi = item.gi;
      }
      pushLeadRows(item.lead);
      renderedLeads += 1;
    }
    if ((win.hiddenAbove > 0 || win.hiddenBelow > 0) && lines.length < maxListEnd) {
      const indRowY = startRow + lines.length;
      registerHit(indRowY, 1, availW, () => {
        ui.railScrollLeadIdx = win.hiddenBelow > 0 ? topIdx + 1 : 0;
        scheduleRender();
      }, 'RailScrollIndicator');
      const indTxt = win.hiddenAbove > 0 && win.hiddenBelow > 0
        ? `↑${win.hiddenAbove} · ↓${win.hiddenBelow} more (Alt+↑/↓)`
        : (win.hiddenBelow > 0
          ? `↓ +${win.hiddenBelow} more (Alt+↑/↓)`
          : `↑ ${win.hiddenAbove} above (Alt+↑/↓)`);
      pushRow(`${C.bgRail}  ${rDim}${truncPlain(indTxt, innerW - 1)}`);
    }
  } else {
    if (!isHero) {
      ui.railScrollLeadIdx = 0;
      ui.railLastSelectedLeadId = mainId || null;
    }
    for (let gi = 0; gi < groups.length; gi++) {
      const grp = groups[gi];
      if (gi > 0 && useGroupSpacer && lines.length + 1 < maxListEnd) {
        pushRow('');
      }
      if (lines.length + 3 > maxListEnd) {
        overflowed = true;
        break;
      }
      pushGroupHeader(grp);
      for (const lead of grp.leads) {
        const remainingAfter = leads.length - renderedLeads - 1;
        const reserveMore = remainingAfter > 0 ? 1 : 0;
        if (lines.length + 2 + reserveMore > maxListEnd) {
          overflowed = true;
          break;
        }
        renderedLeads += 1;
        pushLeadRows(lead);
      }
      if (overflowed) break;
    }
  }

  if (!isHero && leads.length === 0 && lines.length + 2 <= maxListEnd) {
    pushRow(`${C.bgRail} ${rSub}${truncPlain('◎ No active leads', innerW)}`);
    pushRow(`${C.bgRail} ${rDim}${truncPlain('Alt+N or + New', innerW)}`);
  }

  if (overflowed && lines.length < maxListEnd) {
    const hidden = Math.max(1, leads.length - renderedLeads);
    pushRow(`${C.bgRail}  ${rDim}${truncPlain(`… +${hidden} more (↑/↓)`, innerW - 1)}`);
  }

  // Generous breathing room before bottom Collective Quota / Live Engine Card
  while (lines.length < maxListEnd) {
    pushRow('');
  }

  // Hero keeps its expanded summary. Working tabs share the heading and meter.
  const m = st?.offloadPolicy?.metrics || {};
  const offPct = Number(m.offloadPct ?? 0) || 0;
  const railBarPct = (st?.execMode === 'live-cli' && typeof m.todayQuotaSavedPct === 'number')
    ? m.todayQuotaSavedPct
    : offPct;
  const railOffloaded = (st?.execMode === 'live-cli' && typeof m.todayOffloadedContracts === 'number')
    ? m.todayOffloadedContracts
    : (m.offloadedContracts ?? 0);
  const railTotal = (st?.execMode === 'live-cli' && typeof m.todayTotalContracts === 'number')
    ? m.todayTotalContracts
    : (m.totalContracts ?? 0);
  pushRow(`${C.bgRail} ${rRule}${'─'.repeat(Math.max(4, innerW - 1))}`);
  const qRow = startRow + lines.length;
  registerHit(qRow, 1, availW, () => { ui.view = 'offload'; scheduleRender(); }, 'QuotaCard');
  registerHit(qRow + 1, 1, availW, () => { ui.view = 'offload'; scheduleRender(); }, 'QuotaCard');
  pushRow(`${C.bgCard} ${C.white}${BOLD}${truncPlain('◈ QUOTA SAVED TODAY', innerW)}${RST}`, C.bgCard);
  if (isHero) {
    const savedStr = fmtSavedUsd(m.dollarsSavedToday ?? 0);
    const railMult = (st?.execMode === 'live-cli' && typeof m.todayQuotaMultiplierX === 'number')
      ? m.todayQuotaMultiplierX
      : m.quotaMultiplierX;
    const multStr = fmtQuotaMult(railMult);
    const reachSuffix = innerW >= 22 ? `${multStr} reach` : `${multStr} ext`;
    pushRow(`${C.bgCard} ${C.white}${BOLD}${savedStr}${RST}${C.bgCard} ${rSub}· ${reachSuffix}`, C.bgCard);
  }
  pushRow(`${C.bgCard} ${meterBar(railBarPct / 100, Math.max(5, innerW - 8), C.white)}${C.bgCard} ${C.white}${railBarPct}%`, C.bgCard);
  if (isHero) {
    const railTokStr = (st?.execMode === 'live-cli' && typeof m.todayTeciTokens === 'number')
      ? (m.todayTeciTokens > 0 ? fmtTokenCount(m.todayTeciTokens) : '0 tok')
      : fmtSavedTokens(m);
    const railFoot = (m.kvSpeedupX != null && Number(m.kvSpeedupX) > 0)
      ? `${m.activeParamsB ?? 0.35}B · ${m.kvSpeedupX}x KV`
      : `${railTokStr} · ${railOffloaded}/${railTotal}`;
    pushRow(`${C.bgCard} ${rDim}${truncPlain(railFoot, innerW)}`, C.bgCard);
  }
  const acctRowY = startRow + lines.length;
  registerHit(acctRowY, 1, availW, () => openAccountsModal(), 'RailAccounts');
  pushRow(`${C.bgRail} ${rDim}${truncPlain('/accounts · /help', innerW)}`);

  while (lines.length < H) pushRow('');
  return lines.slice(0, H);
}

// ---------------------------------------------------------------------------
// Rendering — Right Column: ONE Full-Height Side Chat Pane (Clean & Spacious!)
// ---------------------------------------------------------------------------
function renderSideMarkdownLines(rawText, maxW) {
  const out = [];
  const rawLines = stripAnsi(rawText || '').replace(/\r\n?/g, '\n').split('\n');
  let inCode = false;
  let closeRe = null;
  for (let li = 0; li < rawLines.length; li++) {
    const rl = rawLines[li];
    const trimmed = rl.trim();
    const tbl = inCode ? null : mdTableAt(rawLines, li);
    if (tbl) {
      for (const tl of renderMdTable(tbl, Math.max(8, maxW - 2), C.bgSide, RD.sub)) out.push(`  ${RD.border}┃${RST}${C.bgSide} ${tl}`);
      li = tbl.next - 1;
      continue;
    }
    if (!inCode) {
      const fenceOpen = trimmed.match(/^(`{3,}|~{3,})([a-zA-Z0-9_.+-]*)(?:\s+.*)?$/);
      if (fenceOpen) {
        inCode = true;
        closeRe = new RegExp(`^${fenceOpen[1][0]}{${fenceOpen[1].length},}$`);
        if (fenceOpen[2]) out.push(`  ${RD.border}┃${RST}${C.bgSide} ${RD.muted}${fenceOpen[2].toLowerCase()}`);
        continue;
      }
    } else if (closeRe && closeRe.test(trimmed)) {
      inCode = false;
      closeRe = null;
      continue;
    }
    if (inCode) {
      for (const wl of wrapCodeLine(rl, Math.max(1, maxW - 4))) {
        out.push(`  ${RD.border}┃${RST}${C.bgSide} ${RD.code}${wl}`);
      }
      continue;
    }
    if (!trimmed) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(`  ${RD.border}┃${RST}${C.bgSide} ${RD.borderLo}${'─'.repeat(Math.max(6, maxW - 4))}${RST}`);
      continue;
    }
    const body = trimmed.replace(/^#{1,4}\s+/, '').replace(/^[-*]\s+/, '▸ ');
    const clean = tokenizeInlineMd(body).map(span => span.text).join('');
    const isHeading = /^#{1,4}\s+/.test(trimmed);
    const col = isHeading ? `${C.white}${BOLD}` : RD.sub;
    for (const wl of wrapWords(clean, Math.max(8, maxW - 2))) {
      out.push(`  ${RD.border}┃${RST}${C.bgSide} ${col}${wl}${isHeading ? RST : ''}`);
    }
  }
  return out;
}

let sideTranscript = { key: null, rows: [], vaultRows: [] };
const sideScrollAnchor = { leadId: null, firstMsgId: null, tailSig: '', totalLines: 0 };

function queuedTurnSummary(lead) {
  const count = lead?.queue?.count;
  if (!Number.isSafeInteger(count) || count < 1) return '';
  const first = String(lead.queue.previews?.[0]?.preview ?? '');
  const preview = stripVTControlCharacters(first).replace(/[\x00-\x20\x7f-\x9f]+/g, ' ').trim();
  return `Queued (${count})${preview ? ` · ${preview}` : ''}`;
}

function renderSideLeadsColumn(sideW, H, startRow) {
  const lines = [];
  // Generous 2-cell left & right horizontal padding so text NEVER slams into borders!
  const innerW = Math.max(14, sideW - 5);
  const st = ui.server;
  const honest = isHonestLiveState(st);
  const lead = sideLeads()[0] || null;
  const localHits = [];

  const pushRow = (content, bgFill = C.bgSide, leftSep = null) => {
    const sep = leftSep || `${C.bgMain}${RD.borderLo}│${RST}`;
    lines.push(`${sep}${padCell(content, sideW - 1, bgFill)}`);
  };

  // Single Side Chat Header with clickable [Tab], [×] unpin (when pinned), and [+] quick-spawn-to-side
  const hdrRowY = startRow + lines.length;
  const title = `${C.bgBar}  ${C.white}${BOLD}║ SIDE CHAT${RST}`;
  const plusPlain = ' + ';
  const plusBtn = `${C.bgPill}${C.white}${BOLD}${plusPlain}${RST}`;
  localHits.push({
    row: hdrRowY,
    lx1: sideW - cellLen(plusPlain),
    lx2: sideW - 1,
    action: () => openSpawnModal(null, '', true),
    label: 'QuickSpawnSide',
  });

  if (lead) {
    const unpinPlain = ' × ';
    const unpinBtn = `${C.bgPillLo}${RD.sub}${unpinPlain}${RST}`;
    const focusPlain = ' Tab ';
    const focusHint = `${C.bgPill}${RD.sub}${focusPlain}${RST}`;
    const rightBtnsW = cellLen(focusPlain) + 1 + cellLen(unpinPlain) + 1 + cellLen(plusPlain);
    const gap = Math.max(1, sideW - 2 - cellLen(title) - rightBtnsW);
    const unpinX2 = sideW - 5;
    const unpinX1 = unpinX2 - cellLen(unpinPlain) + 1;
    const tabX2 = unpinX1 - 2;
    const tabX1 = tabX2 - cellLen(focusPlain) + 1;
    localHits.push({ row: hdrRowY, lx1: unpinX1, lx2: unpinX2, action: () => unpinSideChat(), label: 'UnpinSideChat' });
    localHits.push({ row: hdrRowY, lx1: tabX1, lx2: tabX2, action: () => cycleComposerTarget(), label: 'CycleTarget' });
    pushRow(`${title}${C.bgBar}${' '.repeat(gap)}${focusHint}${C.bgBar} ${unpinBtn}${C.bgBar} ${plusBtn}`, C.bgBar);
  } else {
    const gap = Math.max(1, sideW - 2 - cellLen(title) - cellLen(plusPlain));
    pushRow(`${title}${C.bgBar}${' '.repeat(gap)}${plusBtn}`, C.bgBar);
  }

  if (!lead) {
    const emptySep = ui.sideEmptyFocused ? `${C.bgMain}${C.white}${BOLD}┃${RST}` : `${C.bgMain}${RD.borderLo}│${RST}`;
    pushRow('', C.bgSide, emptySep);
    pushRow(`  ${ui.sideEmptyFocused ? `${C.white}${BOLD}` : RD.sub}◎ No side chat pinned${RST}`, C.bgSide, emptySep);
    pushRow('', C.bgSide, emptySep);
    for (const wl of wrapWords('Press Alt+P or /pin <lead> (or click ║ on any project lead) to pin one here.', innerW)) {
      pushRow(`  ${RD.muted}${wl}`, C.bgSide, emptySep);
    }
    pushRow('', C.bgSide, emptySep);
    for (const wl of wrapWords('Or click [+] / Alt+N to spawn a new lead into Side Chat.', innerW)) {
      pushRow(`  ${RD.muted}${wl}`, C.bgSide, emptySep);
    }
    while (lines.length < H) pushRow('', C.bgSide, emptySep);
    return { lines: lines.slice(0, H), localHits };
  }

  const paneH = Math.max(8, H - 1);
  const paneStartIdx = lines.length;
  const isTargeted = ui.composerTarget === lead.id;
  const prov = resolveLeadProviderInfo(lead);
  const pCol = PROV_COLOR[lead.provider] || C.white;
  const paneSep = isTargeted ? `${C.bgMain}${pCol}${BOLD}┃${RST}` : `${C.bgMain}${RD.borderLo}│${RST}`;
  const borderCol = isTargeted ? C.borderHi : RD.border;
  const hdrBg = isTargeted ? C.bgCardHi : C.bgCardTop;
  const isRead = lead.mode === 'READ';
  const hasAsk = (lead.asks || []).some((a) => !a.resolved);

  const topY = startRow + lines.length;
  const sideReach = activeReachWorker(lead);
  const dot = hasAsk
    ? `${C.amber}▲`
    : lead.status === 'failed' || lead.status === 'error'
      ? `${C.rose}✗`
      : (lead.status === 'working' || sideReach)
        ? `${pCol}${SPINNER[ui.spinFrame % SPINNER.length]}`
        : `${pCol}●`;
  const modePlain = isRead ? ' Ask ' : ' ✦W ';
  const modeTag = isRead ? `${C.bgPill}${RD.sub}${modePlain}${RST}` : `${C.bgLit}${C.white}${BOLD}${modePlain}${RST}`;
  const swapPlain = ' ⇄ ';
  const swapTag = `${C.bgPill}${RD.sub}${swapPlain}${RST}`;
  const ctrlW = cellLen(modePlain) + 1 + cellLen(swapPlain);
  const nameBudget = Math.max(6, (sideW - 3) - (6 + cellLen(prov.short)) - 1 - ctrlW);
  const nameTxt = truncPlain(lead.name, nameBudget);
  const hdrL = `${hdrBg}  ${dot} ${pCol}${BOLD}${prov.short}${RST}${hdrBg} ${BOLD}${C.white}${nameTxt}${RST}`;
  const hdrGap = Math.max(1, (sideW - 2) - cellLen(hdrL) - ctrlW);

  const swapStart = sideW - cellLen(swapPlain);
  const modeStart = swapStart - 1 - cellLen(modePlain);
  const focusSideLead = () => {
    ui.composerTarget = lead.id;
    clearLeadUnread(lead);
    setToast(`Typing into Side Chat: ${lead.name}`, 'white', 2000);
  };
  localHits.push({ row: topY, lx1: 1, lx2: Math.max(2, modeStart - 1), action: focusSideLead, label: `FocusSide:${lead.name}` });
  localHits.push({ row: topY, lx1: modeStart, lx2: swapStart - 2, action: () => apiCall(`/api/leads/${lead.id}`, 'PATCH', { mode: isRead ? 'ACT' : 'READ' }).then(() => setToast(`${lead.name} → ${isRead ? 'Work' : 'Ask'}`, 'white', 1800)).catch(() => {}), label: `ModeSide:${lead.name}` });
  localHits.push({ row: topY, lx1: swapStart, lx2: sideW - 1, action: () => swapSideToMain(lead.id), label: `Swap:${lead.name}` });

  pushRow(`${hdrL}${hdrBg}${' '.repeat(hdrGap)}${modeTag}${hdrBg} ${swapTag}`, hdrBg, paneSep);

  const sideModelShort = truncPlain(resolveLeadModel(lead).short, Math.max(8, Math.min(14, sideW - 22)));
  const sideFleetShort = parallelismText(getLeadParallelism(lead), true, getLeadFleetCustomLimit(lead));
  const leadTok = getLeadTokensUsed(lead);
  const pctStr = honest
    ? (leadTok > 0 ? fmtTokenCount(leadTok, true) : (lead.offloadPct ? `${lead.offloadPct}%` : ''))
    : `${lead.offloadPct ?? 0}%`;
  const compStr = (lead.computerId && lead.computerId !== 'local')
    ? `@${truncPlain(computerDisplayName(lead.computerId), 8)}`
    : '';
  const unreadPlain = lead.unread ? ` ${lead.unread} new ` : '';
  const unreadStr = lead.unread ? ` ${C.bgAmber}${C.amber}${BOLD}${unreadPlain}${RST}` : '';
  const unreadW = unreadPlain ? 1 + cellLen(unreadPlain) : 0;
  const queued = lead.queue?.count ? ` ${lead.queue.count} queued ` : '';
  const queuedW = queued ? cellLen(queued) + 1 : 0;
  const pctTailW = pctStr ? 3 + cellLen(pctStr) : 0;
  const compTailW = compStr ? 3 + cellLen(compStr) : 0;
  const sideFleetTailW = 3 + cellLen(sideFleetShort);
  const showSideFleet = (2 + cellLen(sideModelShort) + sideFleetTailW + compTailW + pctTailW + unreadW + queuedW) <= (sideW - 2);
  const baseUsedW = 2 + cellLen(sideModelShort) + (showSideFleet ? sideFleetTailW : 0) + compTailW + pctTailW + unreadW + queuedW;
  const branchBudget = (sideW - 2) - baseUsedW - 3;
  const branchPart = branchBudget >= 6
    ? `${RD.muted} · ${RD.sub}${truncPlain(lead.branch || 'main', branchBudget)}`
    : '';
  const queueBadge = queued ? `${C.bgPill}${RD.sub}${queued}${RST}${C.bgSide} ` : '';
  const sideFleetPart = showSideFleet ? `${RD.muted} · ${RD.sub}${sideFleetShort}` : '';
  const metaSub = `  ${queueBadge}${RD.text}${sideModelShort}${sideFleetPart}${compStr ? `${RD.muted} · ${RD.sub}${compStr}` : ''}${branchPart}${pctStr ? `${RD.muted} · ${C.white}${pctStr}` : ''}${unreadStr}`;
  localHits.push({ row: topY + 1, lx1: 1, lx2: sideW - 1, action: focusSideLead, label: `FocusSideMeta:${lead.name}` });
  pushRow(metaSub, C.bgSide, paneSep);
  const queueSummary = queuedTurnSummary(lead);
  pushRow(queueSummary ? `  ${RD.sub}${composerHead(queueSummary, sideW - 4)}` : `${C.bgSide}${borderCol}${'─'.repeat(sideW - 1)}`, C.bgSide, paneSep);

  // Generous Full-Height Live Chat History for this ONE Side Chat!
  const msgAreaH = Math.max(4, paneH - 4);
  const sideMessages = leadMessagesWithHistory(lead);
  const spinning = sideMessages.some(msg => msg.steps?.some(step => step.status === 'running'));
  const waiting = sideMessages.some(msg => msg.turnStatus === 'waiting-for-reset');
  const providerLabels = Object.entries(st?.providers || {}).map(([id, provider]) => [id, provider.short]);
  const customKinds = getCustomProviders().map(provider => [provider.id, provider.kind]);
  const renderKey = JSON.stringify([lead.id, lead.workspaceId, lead.provider, prov.short, sideW, innerW, activePaletteMode,
    providerLabels, customKinds, spinning ? ui.spinFrame : null, sideMessages]);
  if (waiting || sideTranscript.key !== renderKey) {
    const chatRows = [];
    const sideVaultRows = [];
    sideMessages.forEach((msg, mi) => {
      if (msg.kind === 'handoff' || (msg.role === 'system' && msg.kind === 'handoff')) {
        const rawTxt = String(msg.text || 'Switched lead · context handed off').replace(/^Switched lead\s*(?:→|->)?\s*/i, '⇄ ');
        const fitted = truncPlain(rawTxt, Math.max(8, innerW - 6));
        const sideD = Math.max(1, Math.floor((innerW - cellLen(fitted) - 2) / 2));
        chatRows.push(`  ${RD.muted}${'─'.repeat(sideD)} ${C.white}${fitted} ${RD.muted}${'─'.repeat(Math.max(1, innerW - sideD - cellLen(fitted) - 2))}`);
        if (mi < sideMessages.length - 1) chatRows.push('');
        return;
      }
      if (msg.kind === 'worker-result') {
        chatRows.push(`  ${RD.muted}${BOLD}Worker result${RST}${C.bgSide} ${fmtClock(msg.at)}`);
        for (const line of renderMarkdownLines(msg.text, Math.max(8, innerW - 3), C.bgSide)) {
          chatRows.push(`  ${RD.text}${line}`);
        }
        if (mi < sideMessages.length - 1) chatRows.push('');
        return;
      }
      if (msg.role === 'user') {
        const wrapped = wrapWords(msg.text, Math.max(8, innerW - 5));
        wrapped.forEach((wl, wi) => {
          chatRows.push(wi === 0 ? `  ${C.white}${BOLD}You${steeringLabel(msg)}:${RST}${C.bgSide} ${RD.text}${wl}` : `       ${RD.text}${wl}`);
        });
        if (mi < sideMessages.length - 1) chatRows.push('');
      } else {
        const msgProvId = msg.provider || lead.provider;
        const msgProv = msg.provider ? resolveLeadProviderInfo({ provider: msg.provider, providerLabel: msg.providerLabel, customProviderId: msg.customProviderId }) : prov;
        const msgCol = PROV_COLOR[msgProvId] || pCol;
        const modelChip = msg.modelLabel ? ` ${RD.muted}${truncPlain(msg.modelLabel, 14)}` : '';
        chatRows.push(`  ${msgCol}${BOLD}● ${msgProv.short}${RST}${C.bgSide}${modelChip}`);
        const runningStep = Array.isArray(msg.steps) ? msg.steps.find((s) => s.status === 'running') : null;
        if (runningStep) {
          chatRows.push(`  ${C.amber}${SPINNER[ui.spinFrame % SPINNER.length]} ${truncPlain(runningStep.label, innerW - 2)}`);
        }
        if (msg.turnStatus === 'waiting-for-reset' || msg.limitInfo || msg.contract?.limitReached) {
          const limTxt = msg.turnStatus === 'waiting-for-reset'
            ? subscriptionWake(messageSubscriptionWait(lead, msg))
            : msg.limitInfo?.resetsAtText ? `limit · resets ${msg.limitInfo.resetsAtText}` : 'subscription limit reached';
          chatRows.push(`  ${C.amber}${BOLD}▲ ${truncPlain(limTxt, innerW - 2)}${RST}`);
        }
        const sideTrace = summarizeToolTrace(msg);
        if (sideTrace.events.length > 0) {
          const stBadge = sideTrace.running
            ? `${C.amber}◦ ${truncPlain(cleanTraceLine(sideTrace.running.name || 'tool'), Math.max(8, innerW - 2))}`
            : `${sideTrace.errCount > 0 ? C.rose : RD.sub}▸ ${truncPlain(`${sideTrace.events.length} ${sideTrace.events.length === 1 ? 'tool' : 'tools'}${sideTrace.errCount > 0 ? ` · ${sideTrace.errCount} err` : ''}`, Math.max(8, innerW - 2))}`;
          chatRows.push(`  ${stBadge}${RST}`);
        } else if (sideTrace.thinking) {
          const sideHead = msg.streaming ? latestThinkingHeading(sideTrace.thinking) : '';
          const sideSec = ` (${sideTrace.thinkingSec}s)`;
          const sideHeadFit = sideHead ? truncPlain(sideHead, Math.max(6, innerW - 2 - cellLen(`Thinking: ${sideSec}`))) : '';
          chatRows.push(`  ${RD.muted}▸ ${truncPlain(sideHeadFit ? `Thinking: ${sideHeadFit}${sideSec}` : `Thinking${sideSec}`, Math.max(8, innerW - 2))}${RST}`);
        }
        const mdLines = renderSideMarkdownLines(computerCardId(msg) ? computerReplyText(msg) : msg.text || (isDoneNote(msg) ? `✓ ${emptyReplyNote(msg)}` : emptyReplyNote(msg)), innerW);
        for (const ml of mdLines) {
          chatRows.push(ml);
        }
        if (computerCardId(msg)) {
          for (const line of computerCardLines(innerW - 2, msg)) {
            sideVaultRows.push({ line: chatRows.length, kind: 'computer', message: msg });
            chatRows.push('  ' + line);
          }
        }
        const sideVaultKind = messageVaultRequestKind(lead, msg);
        if (sideVaultKind) {
          const boxW = Math.max(16, Math.min(innerW, sideW - 5));
          const boxIn = Math.max(10, boxW - 4);
          const saved = sideVaultKind === 'card' ? msg.vaultCardSaved : msg.vaultLoginSaved;
          const borderCol = saved ? C.mint : C.borderHi;
          const badge = saved
            ? `${C.mint}${BOLD}✓ TEVAULT · SAVED${RST}`
            : `${C.mint}${BOLD}◆ TEVAULT · ${sideVaultKind === 'card' ? 'OPAQUE CARD' : 'LOGIN'}${RST}`;
          const subTxt = sideVaultKind === 'card'
            ? (saved
              ? `${msg.vaultCard.title} · ${saved.fieldCount} encrypted`
              : `${msg.vaultCard.title} (${(msg.vaultCard.fields || []).length} fields)`)
            : (saved ? `${msg.vaultLoginSite} · saved` : msg.vaultLoginSite);
          const actTxt = saved ? 'Click / Alt+K · update' : 'Click / Alt+K · fill opaquely';
          const cardLines = [
            `  ${borderCol}╭${'─'.repeat(boxW - 2)}╮${RST}`,
            `  ${borderCol}│${C.bgCardTop} ${padCell(badge, boxIn, C.bgCardTop)}${C.bgCardTop} ${borderCol}│${RST}`,
            `  ${borderCol}│${C.bgCard} ${padCell(`${C.white}${truncPlain(cleanTraceLine(subTxt), boxIn)}`, boxIn, C.bgCard)}${C.bgCard} ${borderCol}│${RST}`,
            `  ${borderCol}│${C.bgCard} ${padCell(`${RD.muted}${truncPlain(actTxt, boxIn)}`, boxIn, C.bgCard)}${C.bgCard} ${borderCol}│${RST}`,
            `  ${borderCol}╰${'─'.repeat(boxW - 2)}╯${RST}`,
          ];
          for (const cl of cardLines) {
            sideVaultRows.push({ line: chatRows.length, kind: sideVaultKind, message: msg });
            chatRows.push(cl);
          }
        }
        const sideSignIn = signInCardRows(lead, msg, Math.max(16, Math.min(innerW, sideW - 5)));
        for (const { line, action } of sideSignIn || []) {
          sideVaultRows.push({ line: chatRows.length, kind: action ? 'signin:' + action : 'signin', message: msg });
          chatRows.push('  ' + line);
        }
        if (msg.streaming && msg.text && msg.statusLine) {
          const elapsedTag = msg.elapsedSec ? ` (${msg.elapsedSec}s)` : '';
          chatRows.push(`  ${RD.muted}${ITAL}◦ ${truncPlain(`${msg.statusLine}${elapsedTag}`, Math.max(8, innerW - 2))}${RST}`);
        }
        if (msg.contract && !msg.contract.limitReached) {
          const compactPlace = String(msg.contract.placement || '')
            .replace(/\b(\d+)-node\b/gi, '$1n')
            .replace(/\s+(?:verifier|check|tree)\b/gi, '')
            .trim();
          const saveSuffix = msg.contract.savedTokensK > 0 ? ` · -${msg.contract.savedTokensK}K tok` : '';
          const maxPlaceW = Math.max(8, innerW - 3 - cellLen(saveSuffix));
          chatRows.push(`  ${quorumGlyph(16, 16)} ${C.white}${truncPlain(compactPlace, maxPlaceW)}${RD.sub}${saveSuffix}`);
        }
        if (!msg.streaming) {
          const sideCompleted = fmtClock(completionTimestamp(msg));
          const sideDur = msg.elapsedSec ? (fmtDuration(Number(msg.elapsedSec) * 1000) || `${msg.elapsedSec}s`) : '';
          const sideFoot = [sideCompleted, sideDur].filter(Boolean).join(' · ');
          if (sideFoot) chatRows.push(`  ${RD.muted}${sideFoot}${RST}`);
        }
        if (mi < sideMessages.length - 1) chatRows.push('');
      }
    });
    sideTranscript = { key: renderKey, rows: chatRows, vaultRows: sideVaultRows };
  }
  const { rows: chatRows, vaultRows: sideVaultRows } = sideTranscript;

  // Auto-follow vs manual scroll pause anchoring for Side Chat
  const sFirstId = sideMessages[0]?.id || null;
  const sLast = sideMessages[sideMessages.length - 1] || null;
  const sTailSig = transcriptTailSignature(lead, sLast);
  if (sideScrollAnchor.leadId === lead.id) {
    if (ui.sideScrollOffset > 0) {
      if (sFirstId === sideScrollAnchor.firstMsgId && chatRows.length > sideScrollAnchor.totalLines) {
        ui.sideScrollOffset += (chatRows.length - sideScrollAnchor.totalLines);
      }
      if (sTailSig !== sideScrollAnchor.tailSig) {
        ui.sideHasNewOutput = true;
      }
    } else {
      ui.sideHasNewOutput = false;
    }
  } else {
    ui.sideScrollOffset = 0;
    ui.sideHasNewOutput = false;
  }
  sideScrollAnchor.leadId = lead.id;
  sideScrollAnchor.firstMsgId = sFirstId;
  sideScrollAnchor.tailSig = sTailSig;
  sideScrollAnchor.totalLines = chatRows.length;

  const sideMaxScroll = Math.max(0, chatRows.length - msgAreaH);
  const history = olderMessagesByLead.get(lead.id);
  if (history && ui.sideScrollOffset > 0 && ui.sideScrollOffset + msgAreaH >= sideMaxScroll) {
    void fetchOlderMessages(lead.id, history);
  }
  let sideVisStart = 0;
  let sideVisEnd = 0;
  const sideChatStartIdx = lines.length;
  if (ui.sideScrollOffset > 0 && sideMaxScroll > 0) {
    const viewRows = Math.max(3, msgAreaH - 1);
    const effMax = Math.max(1, chatRows.length - viewRows);
    ui.sideScrollOffset = Math.max(0, Math.min(effMax, ui.sideScrollOffset));
    const sEnd = chatRows.length - ui.sideScrollOffset;
    const sStart = Math.max(0, sEnd - viewRows);
    sideVisStart = sStart;
    sideVisEnd = sEnd;
    const visibleChat = chatRows.slice(sStart, sEnd);
    for (const r of visibleChat) pushRow(r, C.bgSide, paneSep);
    while (lines.length - paneStartIdx < paneH - 2) pushRow('', C.bgSide, paneSep);
    const indRowY = startRow + lines.length;
    const pillPlain = ui.sideHasNewOutput ? ' ↓ New output · End ' : ' ↓ Bottom · End ';
    const pillStyled = ui.sideHasNewOutput
      ? `${C.bgLit}${C.white}${BOLD}${pillPlain}${RST}`
      : `${C.bgPill}${RD.sub}${pillPlain}${RST}`;
    const leftHint = `  ${RD.muted}▲ ${ui.sideScrollOffset}L`;
    const indGap = Math.max(1, (sideW - 2) - cellLen(leftHint) - cellLen(pillPlain));
    localHits.push({
      row: indRowY,
      lx1: Math.max(2, sideW - cellLen(pillPlain)),
      lx2: sideW - 1,
      action: () => { ui.sideScrollOffset = 0; ui.sideHasNewOutput = false; scheduleRender(); },
      label: 'JumpSideBottom',
    });
    pushRow(`${leftHint}${C.bgSide}${' '.repeat(indGap)}${pillStyled}`, C.bgSide, paneSep);
  } else {
    ui.sideScrollOffset = 0;
    ui.sideHasNewOutput = false;
    sideVisEnd = chatRows.length;
    sideVisStart = Math.max(0, sideVisEnd - msgAreaH);
    const visibleChat = chatRows.slice(sideVisStart, sideVisEnd);
    for (const r of visibleChat) pushRow(r, C.bgSide, paneSep);
    while (lines.length - paneStartIdx < paneH - 1) pushRow('', C.bgSide, paneSep);
  }
  for (const { line, kind, message } of sideVaultRows) {
    if (line >= sideVisStart && line < sideVisEnd) {
      localHits.push({
        row: startRow + sideChatStartIdx + (line - sideVisStart),
        lx1: 2,
        lx2: sideW - 2,
        action: () => kind.startsWith('signin') ? runSignInCardAction(lead, kind.slice(7))
          : (kind === 'computer' ? openComputerCard(message) : (kind === 'card' ? openVaultCard({ lead, request: message }) : openVaultLogin({ lead, request: message }))),
        label: kind.startsWith('signin') ? 'SideSignInCard' : kind === 'computer' ? 'OpenSideComputer' : kind === 'card' ? 'OpenSideVaultCard' : 'OpenSideVaultLogin',
      });
    }
  }

  // Full-Height Side Chat Status / Click-to-Chat Bar at bottom
  const inputRow = startRow + lines.length;
  localHits.push({ row: inputRow, lx1: 1, lx2: sideW - 1, action: focusSideLead, label: `InputSide:${lead.name}` });
  const barBudget = Math.max(10, sideW - 5);
  // The bar names the side lead whole: its wording gets shorter before the name does.
  const barText = (isTargeted
    ? [`▸ TARGETED · type below → ${lead.name}`, `▸ TARGETED → ${lead.name}`]
    : [`▸ Click / Tab · chat w/ ${lead.name}`, `▸ Tab · chat w/ ${lead.name}`, `▸ Tab → ${lead.name}`]
  ).find((txt) => cellLen(txt) <= barBudget);
  const barFallback = isTargeted ? `▸ TARGETED → ${lead.name}` : `▸ Tab → ${lead.name}`;
  const promptHint = isTargeted
    ? `${C.bgLit}  ${C.white}${BOLD}${barText || truncPlain(barFallback, barBudget)}${RST}`
    : `${C.bgCard}  ${RD.muted}${barText || truncPlain(barFallback, barBudget)}${RST}`;
  pushRow(promptHint, isTargeted ? C.bgLit : C.bgCard, paneSep);

  while (lines.length < H) pushRow('', C.bgSide);
  return { lines: lines.slice(0, H), localHits };
}

// ---------------------------------------------------------------------------
// Rendering — Center Stage Views (Leads Chat, Workers DAG, Diffs, Offload, System)
// ---------------------------------------------------------------------------
// A row that does not fit ends with … so a cut is never read as the whole text. Rows that only run over with
// trailing blanks are clipped as before.
function fitRowEllipsis(ansiStr, width) {
  if (cellLen(ansiStr) <= width) return ansiStr;
  if (cellLen(stripAnsi(ansiStr).trimEnd()) <= width) return truncAnsi(ansiStr, width);
  return `${truncAnsi(ansiStr, Math.max(0, width - 1))}…`;
}

// Joins as many whole parts as fit the width, so a list of facts never stops mid-fact. A trailing … marks parts
// that were left out when there is room for it.
function joinFitting(parts, sep, width) {
  const sepW = cellLen(sep);
  let out = '';
  let used = 0;
  let shown = 0;
  for (const part of parts) {
    const need = (shown ? sepW : 0) + cellLen(part);
    if (used + need > width) break;
    out += (shown ? sep : '') + part;
    used += need;
    shown += 1;
  }
  if (!shown) return parts.length ? fitRowEllipsis(parts[0], width) : '';
  if (shown < parts.length && used + 2 <= width) out += ' …';
  return out;
}

// Cell-aware padEnd for plain text (String.padEnd counts UTF-16 units, which misaligns wide characters).
function padPlain(str, width) {
  const s = String(str ?? '');
  return s + ' '.repeat(Math.max(0, width - cellLen(s)));
}

function renderCard(W, titleAnsi, rightAnsi, bodyRows, margin = 2, borderCol = C.border) {
  const cardW = Math.max(28, W - margin * 2);
  const innerW = cardW - 4;
  const padM = ' '.repeat(margin);
  const tW = cellLen(titleAnsi);
  const rW = cellLen(rightAnsi || '');
  const hdr = (rightAnsi && tW + 1 + rW <= innerW)
    ? `${titleAnsi}${C.bgCardTop}${' '.repeat(innerW - tW - rW)}${rightAnsi}`
    : (outsideHero ? fitRowEllipsis(titleAnsi, innerW) : truncAnsi(titleAnsi, innerW));
  const out = [
    padCell(`${padM}${borderCol}╭${'─'.repeat(cardW - 2)}╮`, W, C.bgMain),
    padCell(`${padM}${borderCol}│${C.bgCardTop} ${padCell(hdr, innerW, C.bgCardTop)}${C.bgCardTop} ${C.bgMain}${borderCol}│`, W, C.bgMain),
    padCell(`${padM}${borderCol}├${C.borderLo}${'─'.repeat(cardW - 2)}${borderCol}┤`, W, C.bgMain),
  ];
  for (const r of bodyRows) {
    const row = outsideHero ? fitRowEllipsis(r, innerW) : r;
    out.push(padCell(`${padM}${borderCol}│${C.bgCard} ${padCell(row, innerW, C.bgCard)}${C.bgCard} ${C.bgMain}${borderCol}│`, W, C.bgMain));
  }
  out.push(padCell(`${padM}${borderCol}╰${'─'.repeat(cardW - 2)}╯`, W, C.bgMain));
  return out;
}

function renderInlineVaultCardMain(msg, kind, innerW, msgCol, W) {
  if (kind === 'computer') return computerCardLines(innerW, msg).map(line =>
    padCell(`  ${msgCol}┃${C.bgReply} ${padCell(line, innerW, C.bgReply)}${C.bgReply}  `, W, C.bgMain));
  const cardW = Math.max(26, Math.min(innerW, 74));
  const cIn = cardW - 4;
  const saved = kind === 'card' ? msg.vaultCardSaved : msg.vaultLoginSaved;
  const borderCol = saved ? C.mint : C.borderHi;
  const badgeText = saved
    ? '✓ TEVAULT · SAVED OPAQUELY'
    : (kind === 'card'
      ? (msg.vaultCard?.kind === 'answers' ? '◆ TEVAULT · OPAQUE ANSWERS' : '◆ TEVAULT · OPAQUE CAPTURE')
      : '◆ TEVAULT · PROTECTED LOGIN');
  const pillPlain = saved ? ' Alt+K · Update ' : ' Alt+K · Fill ';
  const pillStyled = saved
    ? `${C.bgPill}${C.mint}${BOLD}${pillPlain}${RST}`
    : `${C.bgPrimary}${C.inkDark}${BOLD}${pillPlain}${RST}`;
  const hdrL = `${C.mint}${BOLD}${truncPlain(badgeText, Math.max(12, cIn - cellLen(pillPlain) - 1))}${RST}`;
  const hdrGap = Math.max(1, cIn - cellLen(hdrL) - cellLen(pillPlain));
  const hdrLine = cellLen(hdrL) + 1 + cellLen(pillPlain) <= cIn
    ? `${hdrL}${C.bgCardTop}${' '.repeat(hdrGap)}${pillStyled}`
    : hdrL;

  const bodyRows = [];
  if (kind === 'card') {
    const card = msg.vaultCard;
    const titleLine = card.site
      ? `${C.white}${BOLD}${cleanTraceLine(card.title)}${RST}${C.bgCard} ${RD.muted}· ${RD.sub}${cleanTraceLine(card.site)}`
      : `${C.white}${BOLD}${cleanTraceLine(card.title)}${RST}`;
    bodyRows.push(truncAnsi(titleLine, cIn));
    if (saved) {
      const refLine = `${C.mint}✓${C.bgCard} ${RD.text}${saved.fieldCount} encrypted ${saved.fieldCount === 1 ? 'field' : 'fields'}${RD.muted} · ref ${saved.ref}`;
      bodyRows.push(truncAnsi(refLine, cIn));
    } else {
      if (card.note) {
        bodyRows.push(`${RD.sub}${truncPlain(cleanTraceLine(card.note), cIn)}`);
      }
      const fieldSummary = (card.fields || []).map(f => {
        const lbl = cleanTraceLine(f.label);
        if (f.type === 'select' && Array.isArray(f.options)) return `${lbl} [${f.options.slice(0, 3).join('|')}${f.options.length > 3 ? '|…' : ''}]`;
        return f.secret ? `${lbl} ••••` : lbl;
      }).join('  ·  ');
      bodyRows.push(`${RD.muted}Fields: ${RD.text}${truncPlain(fieldSummary, Math.max(8, cIn - 8))}`);
    }
  } else {
    const siteTxt = cleanTraceLine(msg.vaultLoginSite);
    bodyRows.push(`${C.white}${BOLD}${truncPlain(siteTxt, cIn)}${RST}`);
    if (saved) {
      bodyRows.push(`${C.mint}✓${C.bgCard} ${RD.text}${truncPlain('Credentials encrypted in TEVault · ready for opaque sign-in', cIn - 2)}`);
    } else {
      bodyRows.push(`${RD.muted}Fields: ${RD.text}${truncPlain('Username  ·  Password ••••', Math.max(8, cIn - 8))}`);
    }
  }
  const footerTxt = saved
    ? 'Zero values stored in chat or state · click or Alt+K to update'
    : 'Encrypted in TEVault · chat & model never see values · click or Alt+K';
  bodyRows.push(`${RD.muted}${truncPlain(footerTxt, cIn)}`);

  const wrap = (inner) => padCell(`  ${msgCol}┃${C.bgReply} ${padCell(inner, innerW, C.bgReply)}${C.bgReply}  `, W, C.bgMain);
  return [
    wrap(`${borderCol}╭${'─'.repeat(cardW - 2)}╮${RST}`),
    wrap(`${borderCol}│${C.bgCardTop} ${padCell(hdrLine, cIn, C.bgCardTop)}${C.bgCardTop} ${borderCol}│${RST}`),
    wrap(`${borderCol}├${RD.borderLo}${'─'.repeat(cardW - 2)}${borderCol}┤${RST}`),
    ...bodyRows.map(r => wrap(`${borderCol}│${C.bgCard} ${padCell(r, cIn, C.bgCard)}${C.bgCard} ${borderCol}│${RST}`)),
    wrap(`${borderCol}╰${'─'.repeat(cardW - 2)}╯${RST}`),
  ];
}

let mainViewMemo = { key: '', res: null };
const mainTranscriptCache = new Map();
const mainScrollAnchor = { leadId: null, firstMsgId: null, tailSig: '', totalLines: 0 };

function awayBannerRow(W) {
  const hint = ' — /away';
  const summary = truncPlain(` While you were away: ${away.banner}`, W - cellLen(hint));
  return padCell(`${DIM}${RD.muted}${summary}${hint}`, W, C.bgMain);
}

function renderMainLeadsView(W, H, startRow, colOffset) {
  const lead = activeLead();
  const st = ui.server;
  const localHits = [];
  if (!lead) {
    if (!ui.connected) {
      const lines = Array.from({ length: H }, () => padCell('', W, C.bgMain));
      const mid = Math.max(0, Math.floor(H / 2) - 1);
      const connTxt = truncPlain('◎ Connecting to TEHarness…', Math.max(12, W - 4));
      const padL = Math.max(1, Math.floor((W - cellLen(connTxt)) / 2));
      lines[mid] = padCell(`${' '.repeat(padL)}${RD.muted}${connTxt}`, W, C.bgMain);
      return { lines, localHits };
    }
    const railChevron = ui.showLeftRail ? '◂' : '▸';
    const sideBtnTxt = W >= 66
      ? (ui.showSideChats ? ' ║ Side Chat: ON ' : ' ║ Side Chat: OFF ')
      : (ui.showSideChats ? ' ║ Side: ON ' : ' ║ Side: OFF ');
    const sideBtn = ui.showSideChats ? `${C.bgLit}${C.white}${BOLD}${sideBtnTxt}${RST}` : `${C.bgPill}${RD.muted}${sideBtnTxt}${RST}`;
    const sideStart = colOffset + W - cellLen(sideBtnTxt);
    localHits.push({ row: startRow, x1: sideStart, x2: colOffset + W - 1, action: () => toggleRightSideChat(), label: 'ToggleSideChats' });
    localHits.push({ row: startRow, x1: colOffset + 1, x2: colOffset + 3, action: () => toggleLeftSidebar(), label: 'ToggleLeftRail' });
    const h1 = ` ${RD.muted}${railChevron}${C.bgCard} ${RD.muted}◎ ${C.white}${BOLD}${truncPlain('No active leads', Math.max(8, W - cellLen(sideBtnTxt) - 8))}${RST}`;
    const gap1 = Math.max(1, W - cellLen(h1) - cellLen(sideBtnTxt) - 1);
    const lines = [
      padCell(`${h1}${C.bgCard}${' '.repeat(gap1)}${sideBtn} `, W, C.bgCard),
      padCell(`${RD.borderLo}${'─'.repeat(W)}`, W, C.bgMain),
    ];
    if (away.banner) lines.push(awayBannerRow(W));
    const cardInnerW = Math.max(28, W - 4) - 4;
    const spawnBtnPlain = ' + New Lead (Alt+N) ';
    const spawnBtn = `${C.bgPrimary}${C.inkDark}${BOLD}${spawnBtnPlain}${RST}`;
    const emptyTitle = `${C.white}◎ ${BOLD}NO ACTIVE LEADS`;
    const showSpawnBtn = cellLen(emptyTitle) + 1 + cellLen(spawnBtnPlain) <= cardInnerW;
    const gsLines = [
      `${C.white}${BOLD}${truncPlain('Getting Started', cardInnerW)}${RST}`,
      `${C.white}1. ${BOLD}Add installed CLIs:${RST} ${C.cyan}${truncPlain('/add-cli all (or /add-cli codex|claude|gemini|grok)', Math.max(12, cardInnerW - 22))}`,
      `${C.white}2. ${BOLD}Free ToolsEnabled API key (TECI + TE Orch):${RST} ${RD.sub}${truncPlain('/accounts (Alt+A / Esc then a) → toolsenabled.ai/account/#teci-api', Math.max(12, cardInnerW - 46))}`,
      `${C.white}3. ${BOLD}Spawn your first lead:${RST} ${RD.sub}${truncPlain('type a prompt or /spawn (teharness --update anytime)', Math.max(12, cardInnerW - 25))}`,
    ];
    const cardLines = renderCard(
      W,
      emptyTitle,
      showSpawnBtn ? spawnBtn : `${RD.sub}Alt+N`,
      gsLines,
      2,
      C.borderHi
    );
    const remH = Math.max(0, H - lines.length);
    const topPad = remH > cardLines.length ? Math.max(1, Math.floor((remH - cardLines.length) / 2)) : 0;
    for (let i = 0; i < topPad && lines.length < H; i++) lines.push(padCell('', W, C.bgMain));
    if (showSpawnBtn && lines.length + 1 < H) {
      const hdrY = startRow + lines.length + 1;
      const rightEnd = colOffset + W - 4;
      localHits.push({ row: hdrY, x1: rightEnd - cellLen(spawnBtnPlain) + 1, x2: rightEnd, action: () => openSpawnModal(), label: 'SpawnEmptyLead' });
    }
    for (const cl of cardLines) {
      if (lines.length < H) lines.push(cl);
    }
    while (lines.length < H) lines.push(padCell('', W, C.bgMain));
    return { lines: lines.slice(0, H), localHits };
  }
  const prov = resolveLeadProviderInfo(lead);
  const pCol = PROV_COLOR[lead.provider] || C.white;
  const isTargeted = ui.composerTarget === 'main';
  const pendingAsks = (lead.asks || []).filter(ask => !ask.resolved && !ask.resolvedAt);
  const pendingAsk = pendingAsks.find(ask => focusedNeed?.leadId === lead.id
    && focusedNeed.kind === 'ask' && ask.id === focusedNeed.id) || pendingAsks[0];
  const queued = queuedTurnSummary(lead);
  const queue = lead.queue;
  const queueSignature = queue?.count ? JSON.stringify([queue.count, queue.previews]) : '';
  const msgs = leadMessagesWithHistory(lead);
  const lastMsg = msgs[msgs.length - 1];
  const anySpin = msgs.some(msg =>
    msg.streaming || msg.steps?.some(step => step.status === 'running') ||
    msg.toolEvents?.some(event => event?.status === 'running'));
  const honest = isHonestLiveState(st);
  const leadTok = getLeadTokensUsed(lead);
  const messagesKey = JSON.stringify(msgs);
  const providerPresentation = JSON.stringify([
    prov.name, prov.short,
    Object.entries(st?.providers || {}).map(([id, provider]) => [id, provider.name, provider.short]),
    getCustomProviders().map(provider => [provider.id, provider.label, provider.kind]),
  ]);
  const hasWaitingMessage = msgs.some(msg => msg.turnStatus === 'waiting-for-reset');
  const goalLoopKey = (lead.goal || lead.loop || lead.scheduler) ? JSON.stringify([lead.goal || null, lead.loop || null, lead.scheduler || null]) : '';
  const buildMemoKey = () => [
    W, H, startRow, colOffset, lead.id, lead.name, lead.provider, lead.customProviderId || '', lead.computerId || '', lead.model, lead.modelLabel,
    lead.branch, lead.status, getLeadParallelism(lead), getLeadFleetCustomLimit(lead) || '', lead.offloadPct, lead.tokensSavedK, leadTok, lead.workspace, queued, goalLoopKey,
    (lead.workers || []).length, (lead.workers || []).filter((w) => w.status === 'running').length,
    JSON.stringify(pendingAsk || null), away.banner || '', lead.workspaceId, providerPresentation, messagesKey, anySpin ? ui.spinFrame : 0,
    ui.expandToolTrace ? 1 : 0, queueSignature,
    ui.scrollOffset, ui.mainHasNewOutput ? 1 : 0, ui.showLeftRail ? 1 : 0, ui.showSideChats ? 1 : 0, isTargeted ? 1 : 0, honest ? 1 : 0, activePaletteMode,
    (() => { const rw = activeReachWorker(lead); return rw ? `${rw.id}:${rw.status}:${ui.spinFrame}` : ''; })(),
  ].join('|');
  const memoKey = buildMemoKey();
  if (!hasWaitingMessage && mainViewMemo.key === memoKey && mainViewMemo.res) {
    return mainViewMemo.res;
  }

  const fixedTop = [];
  // Compact Active Lead Header Strip (2 rows) — preserves unclipped branch header rule (tui_header_patch.py)
  const isWorking = lead.status === 'working';
  const stopBtnTxt = isWorking ? ' ■ Stop ' : '';
  const stopBtn = isWorking ? `${C.bgRose}${C.rose}${BOLD}${stopBtnTxt}${RST}` : '';
  const sideBtnTxt = (W >= 66 && (!isWorking || W >= 88))
    ? (ui.showSideChats ? ' ║ Side Chat: ON ' : ' ║ Side Chat: OFF ')
    : (ui.showSideChats ? ' ║ Side: ON ' : ' ║ Side: OFF ');
  const sideBtn = ui.showSideChats ? `${C.bgLit}${C.white}${BOLD}${sideBtnTxt}${RST}` : `${C.bgPill}${RD.muted}${sideBtnTxt}${RST}`;
  const rightCtrlsW = (isWorking ? cellLen(stopBtnTxt) + 1 : 0) + cellLen(sideBtnTxt);
  const provBadgeTxt = `${prov.name}`;
  const railChevron = ui.showLeftRail ? '◂' : '▸';
  // Row 1 is identity and actions: clickable sidebar ◂/▸ + mind-hue dot + lead name + calm provider text
  const h1FixedW = 6 + 2 + cellLen(provBadgeTxt) + 1 + rightCtrlsW + 1;
  const leadNameFitted = truncPlain(lead.name, Math.max(8, W - h1FixedW));
  const wsBase = workspaceBasename(lead.workspace) || '';
  const wsTagFits = colOffset === 0 && wsBase && (h1FixedW + cellLen(leadNameFitted) + 2 + cellLen(wsBase) + 1 <= W);
  const h1 = ` ${RD.muted}${railChevron}${C.bgCard} ${isTargeted ? `${pCol}●` : `${RD.muted}○`} ${BOLD}${C.white}${leadNameFitted}${RST}${C.bgCard}  ${pCol}${BOLD}${provBadgeTxt}${RST}${C.bgCard}${wsTagFits ? `  ${RD.sub}${wsBase}` : ''}`;
  const gap1 = Math.max(1, W - cellLen(h1) - rightCtrlsW - 1);
  const sideStart = colOffset + W - cellLen(sideBtnTxt);
  localHits.push({ row: startRow, x1: sideStart, x2: colOffset + W - 1, action: () => toggleRightSideChat(), label: 'ToggleSideChats' });
  let leftHitEnd = sideStart - 1;
  if (isWorking) {
    const stopStart = sideStart - cellLen(stopBtnTxt) - 1;
    localHits.push({ row: startRow, x1: stopStart, x2: sideStart - 2, action: () => interruptLeadAction(lead), label: 'StopActiveLead' });
    leftHitEnd = stopStart - 1;
  }
  localHits.push({ row: startRow, x1: colOffset + 4, x2: Math.max(colOffset + 4, leftHitEnd), action: () => { ui.composerTarget = 'main'; setToast(`Composer → Main Lead: ${lead.name}`, 'white', 1800); }, label: 'FocusMain' });
  localHits.push({ row: startRow, x1: colOffset + 1, x2: colOffset + 3, action: () => toggleLeftSidebar(), label: 'ToggleLeftRail' });
  const rightCtrls = isWorking ? `${stopBtn}${C.bgCard} ${sideBtn}` : sideBtn;
  fixedTop.push(padCell(`${h1}${C.bgCard}${' '.repeat(gap1)}${rightCtrls} `, W, C.bgCard));

  const wRunning = (lead.workers || []).filter((w) => w.status === 'running').length;
  const wDone = (lead.workers || []).filter((w) => w.status === 'done').length;
  const resolvedModel = resolveLeadModel(lead);
  const modelTxt = String(resolvedModel.label || prov.model || prov.name || '');
  const modelDisplay = `${modelTxt} ▾`;
  const savedK = lead.tokensSavedK ?? 0;
  const offPct = lead.offloadPct ?? 0;
  const wsFull = String(lead.workspace || '');
  // Honest live-backend metrics: show real lead.tokensUsed when present, never noisy "0% (-0K)" in live mode
  const verboseOff = honest
    ? (leadTok > 0
        ? `${fmtTokenCount(leadTok)} used${offPct > 0 ? ` · ${offPct}% offloaded` : ''}`
        : (offPct > 0 ? `${offPct}% offloaded` : 'local CLI'))
    : `${offPct}% offloaded (-${savedK}K tok)`;
  const compactOff = honest
    ? (leadTok > 0 ? fmtTokenCount(leadTok) : (offPct > 0 ? `${offPct}% off` : 'local'))
    : `${offPct}% (-${savedK}K)`;
  const verboseWrk = `${wDone}✓ ${wRunning} running`;
  const compactWrk = `${wDone}✓ ${wRunning} run`;
  const fleetTag = `Fleet ${parallelismText(getLeadParallelism(lead), true, getLeadFleetCustomLimit(lead))}`;
  // Row 2 is detail: model, the full branch name, then per-lead Fleet mode, offload/usage and workers while they fit.
  // The branch is clipped only after everything optional has been dropped.
  const branchFull = String(lead.branch || 'main');
  const h2Head = 4 + cellLen(modelDisplay) + 3 + 2;
  const tails = [
    { w: 3 + cellLen(fleetTag) + 3 + cellLen(verboseOff) + 3 + cellLen(verboseWrk), flt: fleetTag, off: verboseOff, wrk: 'running' },
    { w: 3 + cellLen(fleetTag) + 3 + cellLen(compactOff) + 3 + cellLen(compactWrk), flt: fleetTag, off: compactOff, wrk: 'run' },
    { w: 3 + cellLen(fleetTag) + 3 + cellLen(compactOff), flt: fleetTag, off: compactOff, wrk: null },
    { w: 3 + cellLen(fleetTag), flt: fleetTag, off: null, wrk: null },
    { w: 3 + cellLen(compactOff), flt: null, off: compactOff, wrk: null },
    { w: 0, flt: null, off: null, wrk: null },
  ];
  const tail = tails.find((t) => h2Head + cellLen(branchFull) + t.w + 2 <= W) || tails[tails.length - 1];
  const branchFitted = truncPlain(branchFull, Math.max(6, W - 2 - h2Head - tail.w));
  const wrkStyled = tail.wrk
    ? `${C.white}${wDone}✓ ${wRunning ? `${C.amber}${wRunning} ${tail.wrk}` : `${RD.muted}0 ${tail.wrk}`}`
    : '';
  const wsRoom = W - 2 - (h2Head + cellLen(branchFitted) + tail.w) - 3;
  const wsFitted = wsFull && wsRoom >= cellLen(wsFull) ? wsFull : '';
  localHits.push({
    row: startRow + 1,
    x1: colOffset + 5,
    x2: colOffset + 4 + cellLen(modelDisplay),
    action: () => openModelModal(lead),
    label: 'SwitchModel',
  });
  const h2 = `    ${C.white}${modelTxt}${RD.muted} ▾ · ${RD.sub}◇ ${branchFitted}`
    + (tail.flt ? `${RD.muted} · ${RD.sub}${tail.flt}` : '')
    + (tail.off ? `${RD.muted} · ${RD.sub}${tail.off}` : '')
    + (wrkStyled ? `${RD.muted} · ${wrkStyled}` : '')
    + (wsFitted ? `${RD.muted} · ${RD.sub}${wsFitted}` : '');
  fixedTop.push(padCell(h2, W, C.bgMain));
  fixedTop.push(padCell(queued ? `  ${RD.sub}${composerHead(queued, W - 4)}` : `${RD.borderLo}${'─'.repeat(W)}`, W, C.bgMain));

  const activeReach = activeReachWorker(lead);
  if (activeReach && !isWorking) {
    const targetName = activeReach.computerName || computerDisplayName(activeReach.computerId || 'remote');
    const waitDetail = activeReach.status === 'waiting-for-resources'
      ? (activeReach.statusLine || 'waiting for CPU/RAM capacity on target workstation')
      : 'running cross-computer step (result will resume this lead automatically)';
    const spinGlyph = SPINNER[ui.spinFrame % SPINNER.length];
    const prefixPlain = `  ${spinGlyph} REACHING ${targetName}: `;
    const detailTxt = truncPlain(waitDetail, Math.max(8, W - cellLen(prefixPlain) - 2));
    fixedTop.push(padCell(`  ${C.cyan}${BOLD}${spinGlyph} REACHING ${targetName}${RST}${C.bgMain}${RD.sub}: ${C.white}${detailTxt}`, W, C.bgMain));
  }
  const activeGoalBanner = lead.goal && ['active', 'paused', 'blocked'].includes(lead.goal.status) ? lead.goal : null;
  if (activeGoalBanner) {
    const modeTag = activeGoalBanner.mode === 'provider' && activeGoalBanner.providerStyle ? activeGoalBanner.providerStyle : 'std';
    const turnTag = activeGoalBanner.maxTurns ? `${activeGoalBanner.turnsCompleted || 0}/${activeGoalBanner.maxTurns}t` : `${activeGoalBanner.turnsCompleted || 0}t`;
    const gColor = activeGoalBanner.status === 'blocked' ? C.amber : (activeGoalBanner.status === 'paused' ? RD.sub : C.mint);
    const prefixPlain = `  ◎ GOAL ${activeGoalBanner.status.toUpperCase()} (${modeTag} · ${turnTag}): `;
    const objTxt = truncPlain(activeGoalBanner.objective || '', Math.max(8, W - cellLen(prefixPlain) - 2));
    fixedTop.push(padCell(`  ${gColor}${BOLD}◎ GOAL ${activeGoalBanner.status.toUpperCase()}${RST}${C.bgMain} ${RD.muted}(${modeTag} · ${turnTag})${RD.sub}: ${C.white}${objTxt}`, W, C.bgMain));
  }
  const activeLoopBanner = lead.loop && ['active', 'paused'].includes(lead.loop.status) ? lead.loop : null;
  if (activeLoopBanner) {
    const schedTag = activeLoopBanner.cronExpr ? `cron ${activeLoopBanner.cronExpr}` : `every ${activeLoopBanner.intervalLabel || '10m'}`;
    const turnTag = activeLoopBanner.maxTurns ? `${activeLoopBanner.turnsCompleted || 0}/${activeLoopBanner.maxTurns}t` : `${activeLoopBanner.turnsCompleted || 0}t`;
    const lColor = activeLoopBanner.status === 'paused' ? RD.sub : C.cyan;
    const prefixPlain = `  ↻ LOOP ${activeLoopBanner.status.toUpperCase()} (${schedTag} · ${turnTag}): `;
    const prmTxt = truncPlain(activeLoopBanner.prompt || '', Math.max(8, W - cellLen(prefixPlain) - 2));
    fixedTop.push(padCell(`  ${lColor}${BOLD}↻ LOOP ${activeLoopBanner.status.toUpperCase()}${RST}${C.bgMain} ${RD.muted}(${schedTag} · ${turnTag})${RD.sub}: ${C.white}${prmTxt}`, W, C.bgMain));
  }
  const activeSchedulerBanner = lead.scheduler && ['active', 'paused', 'blocked'].includes(lead.scheduler.status) ? lead.scheduler : null;
  if (activeSchedulerBanner) {
    const turnTag = activeSchedulerBanner.maxTurns ? `${activeSchedulerBanner.turnsCompleted || 0}/${activeSchedulerBanner.maxTurns}t` : `${activeSchedulerBanner.turnsCompleted || 0}t`;
    const limTag = activeSchedulerBanner.maxDurationLabel ? `max ${activeSchedulerBanner.maxDurationLabel}` : 'no limit';
    let wakeTag = '';
    if (activeSchedulerBanner.status === 'active' && activeSchedulerBanner.nextWakeAt) {
      const dt = new Date(activeSchedulerBanner.nextWakeAt);
      if (Number.isFinite(dt.getTime())) {
        wakeTag = ` · wake ${dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      }
    }
    const sColor = activeSchedulerBanner.status === 'blocked' ? C.amber : (activeSchedulerBanner.status === 'paused' ? RD.sub : C.mint);
    const metaPlain = `${turnTag} · ${limTag}${wakeTag}`;
    const prefixPlain = `  ⏱ SCHEDULER ${activeSchedulerBanner.status.toUpperCase()} (${metaPlain}): `;
    const objTxt = truncPlain(activeSchedulerBanner.objective || '', Math.max(8, W - cellLen(prefixPlain) - 2));
    fixedTop.push(padCell(`  ${sColor}${BOLD}⏱ SCHEDULER ${activeSchedulerBanner.status.toUpperCase()}${RST}${C.bgMain} ${RD.muted}(${metaPlain})${RD.sub}: ${C.white}${objTxt}`, W, C.bgMain));
  }

  // Pending Worker Ask Banner — Amber (needs you!) + Primary White Approve CTA
  if (pendingAsk) {
    const askRowY = startRow + fixedTop.length;
    const approvePlain = ' ✓ Approve ';
    const approveBtn = `${C.bgPrimary}${C.inkDark}${BOLD}${approvePlain}${RST}`;
    // Worker name and summary share the room left of the button; on a narrow terminal the name is shortened too.
    const askRoom = W - 8 - 2 - cellLen(approvePlain) - 4;
    const askWorker = String(pendingAsk.worker ?? '');
    const askWorkerW = Math.min(cellLen(askWorker), Math.max(6, askRoom - 12));
    const sumBudget = Math.max(0, askRoom - askWorkerW);
    const askTxt = `  ${C.amber}${BOLD}▲ ASK${RST}${C.bgAmber} ${C.white}${truncPlain(askWorker, askWorkerW)}:${RD.text} ${truncPlain(pendingAsk.summary, sumBudget)}`;
    const agap = Math.max(1, W - cellLen(askTxt) - cellLen(approvePlain) - 2);
    localHits.push({
      row: askRowY,
      x1: colOffset + W - cellLen(approvePlain) - 1,
      x2: colOffset + W - 2,
      action: () => resolveAsk(lead.id, pendingAsk.id, pendingAsk.options?.[0] || 'Approved'),
      label: 'ResolveAsk',
    });
    fixedTop.push(padCell(`${askTxt}${C.bgAmber}${' '.repeat(agap)}${approveBtn}  `, W, C.bgAmber));
  }

  if (away.banner) fixedTop.push(awayBannerRow(W));

  // Render just the visible tail on cold opens. A scrollback request builds the complete transcript.
  const availBody = Math.max(3, H - fixedTop.length);
  const innerW = Math.max(24, W - 7); // 2 left + '┃' + 1 space + innerW + 2 right = W - 1 breathing room
  const mainTrKey = [
    W, innerW, activePaletteMode, lead.id, lead.workspaceId, lead.provider, providerPresentation,
    ui.expandToolTrace ? 1 : 0, honest ? 1 : 0, anySpin ? ui.spinFrame : 0, messagesKey,
  ].join('|');
  const needFullTranscript = ui.scrollOffset > 0;
  const tailBudget = availBody + 2;
  let mainTr = mainTranscriptCache.get(lead.id);
  if (hasWaitingMessage || !mainTr || mainTr.key !== mainTrKey || (needFullTranscript && mainTr.partial) || (mainTr.partial && mainTr.minRows < tailBudget)) {
    const builtMsgLines = [];
    const builtVaultRows = [];
    const blankRow = padCell('', W, C.bgMain);
    const buildMsgEntry = (msg) => {
      const rows = [];
      const vOffsets = [];
      // Calm Collective Handoff Divider when lead switched vendor/model mid-conversation
      if (msg.kind === 'handoff' || (msg.role === 'system' && msg.kind === 'handoff')) {
        const label = truncPlain(String(msg.text || 'Switched lead · context handed off'), Math.max(16, W - 12));
        const dashBudget = Math.max(4, W - 6 - cellLen(label));
        const dLeft = Math.floor(dashBudget / 2);
        const dRight = dashBudget - dLeft;
        rows.push(padCell(`  ${RD.muted}${'─'.repeat(dLeft)}  ${C.white}${label}  ${RD.muted}${'─'.repeat(dRight)}`, W, C.bgMain));
      } else if (msg.kind === 'worker-result' || msg.role === 'user') {
        const isWorkerResult = msg.kind === 'worker-result';
        const modePill = msg.mode === 'READ' ? `${RD.sub}◎ Ask` : `${C.white}✦ Work`;
        const header = isWorkerResult
          ? `  ${RD.muted}${BOLD}Worker result${RST}${C.bgMain} ${RD.muted}${fmtClock(msg.at)}`
          : `  ${C.bgUser}${C.white}${BOLD} You ${RST}${C.bgMain}  ${modePill}${RD.muted} · ${msg.effort || 'high'} · ${fmtClock(msg.at)}${steeringLabel(msg)}`;
        rows.push(padCell(header, W, C.bgMain));
        for (const wl of renderMarkdownLines(msg.text, innerW, C.bgMain)) {
          rows.push(padCell(`  ${C.borderHi}┃${RST}${C.bgMain} ${wl}`, W, C.bgMain));
        }
      } else {
        // Per-message provider/model snapshot: switching leads mid-chat preserves earlier turns' original author!
        const msgProvId = msg.provider || lead.provider;
        const msgProv = msg.provider
          ? resolveLeadProviderInfo({ provider: msg.provider, providerLabel: msg.providerLabel, customProviderId: msg.customProviderId })
          : prov;
        const msgCol = PROV_COLOR[msgProvId] || pCol;
        const isLimited = Boolean(msg.limitInfo || msg.contract?.limitReached);
        const badge = msg.streaming
          ? `${C.bgAmber}${C.amber}${BOLD} ${SPINNER[ui.spinFrame % SPINNER.length]} ${msgProv.short} ${RST}`
          : `${msgCol}${BOLD}● ${msg.providerLabel || msgProv.name}${RST}`;
        const timingStr = msg.elapsedSec ? `  ${RD.muted}▸ ${fmtDuration(Number(msg.elapsedSec) * 1000) || `${msg.elapsedSec}s`}` : '';
        const badgeW = cellLen(badge);
        const metaRightW = cellLen(timingStr);
        const routeBudget = Math.max(0, W - 4 - badgeW - metaRightW - 4);
        const routeDisplay = msg.routeBadge || msg.modelLabel || '';
        const routeTag = (routeDisplay && routeBudget >= 10)
          ? `  ${RD.muted}· ${RD.sub}${truncPlain(routeDisplay, routeBudget)}`
          : '';
        rows.push(padCell(`  ${badge}${routeTag}${timingStr}`, W, C.bgMain));

        // Subscription Limit Banner (COMPUTERS.md §7 — amber stopped status, NEVER a white checkmark!)
        const waiting = msg.turnStatus === 'waiting-for-reset';
        if (waiting || isLimited) {
          const lim = msg.limitInfo || {};
          const limMsg = waiting ? subscriptionWake(messageSubscriptionWait(lead, msg))
            : lim.reason || (lim.resetsAtText ? `Subscription limit reached · resets ${lim.resetsAtText}` : 'Stopped: subscription limit reached');
          rows.push(padCell(`  ${C.amber}┃${C.bgAmber} ${C.amber}${BOLD}▲ ${waiting ? 'WAITING' : 'STOPPED'}${RST}${C.bgAmber} ${C.white}${truncPlain(limMsg, Math.max(16, innerW - 12))} `, W, C.bgMain));
        }

        const trace = summarizeToolTrace(msg);
        // The turn in the order it happened: each response, then the tool calls made after it (web/turn-timeline.js).
        const timeline = turnTimeline(computerCardId(msg) ? { ...msg, text: computerReplyText(msg) } : msg);
        const expandedTrace = Boolean(ui.expandToolTrace);
        const pushBodyRow = (content, bgCol = C.bgReply) => {
          rows.push(padCell(`  ${msgCol}┃${bgCol} ${padCell(content, innerW, bgCol)}${bgCol}  `, W, C.bgMain));
        };

        // The steps[] ribbon is detail: shown with the trace expanded (Ctrl+O). A step that did not finish never shows ✓.
        if (expandedTrace && Array.isArray(msg.steps) && msg.steps.length > 0) {
          const compactStepLabel = (raw) => {
            const s = String(raw || '');
            if (/preflight/i.test(s)) return 'Preflight';
            if (/activation gate|t\(x\)/i.test(s)) return 't(x) Gate';
            if (/receipt/i.test(s)) return 'Receipt';
            return s.replace(/^Execute\s+(?:on\s+)?/i, '').replace(/\s+Tree$/i, '').slice(0, 18);
          };
          const buildRibbon = (useCompact) => msg.steps.map((s) => {
            const lbl = useCompact ? compactStepLabel(s.label) : s.label;
            if (s.status === 'done') return `${C.white}✓ ${RD.sub}${lbl}`;
            if (s.status === 'running') return `${C.amber}${BOLD}${SPINNER[ui.spinFrame % SPINNER.length]} ${lbl}${RST}${C.bgCardTop}`;
            if (s.status === 'failed') return `${C.rose}${BOLD}✕${RST}${C.bgCardTop} ${RD.sub}${lbl}`;
            if (s.status === 'stopped') return `${C.amber}▲ ${RD.sub}${lbl}`;
            return `${RD.muted}○ ${lbl}`;
          }).join(`${RD.dim} · `);
          const fullRibbon = buildRibbon(false);
          const stepBadges = cellLen(fullRibbon) <= innerW ? fullRibbon : buildRibbon(true);
          rows.push(padCell(`  ${msgCol}┃${C.bgCardTop} ${padCell(stepBadges, innerW, C.bgCardTop)}${C.bgCardTop}  `, W, C.bgMain));
        }

        // While the turn runs, one live headline: the running tool, or what the lead is thinking about now.
        if (trace.hasTrace && msg.streaming && !expandedTrace) {
            const hintPlain = innerW >= 40 ? '(Ctrl+O)' : '';
            const hintW = hintPlain ? cellLen(hintPlain) + 2 : 0;
            const leftMax = Math.max(12, innerW - hintW);
            let leftStyled = '';
            if (msg.streaming && trace.running) {
              const runName = cleanTraceLine(trace.running.name || 'tool');
              const runBody = truncPlain(`Running ${runName} · ${trace.doneCount}/${trace.events.length} tools`, Math.max(8, leftMax - 2));
              leftStyled = `${C.amber}${BOLD}◦${RST}${C.bgCardTop} ${C.white}${runBody}`;
            } else {
              const neutralParts = [];
              if (trace.events.length > 0) neutralParts.push(`${trace.events.length} tool ${trace.events.length === 1 ? 'call' : 'calls'}`);
              if (trace.editCount > 0) neutralParts.push(`${trace.editCount} ${trace.editCount === 1 ? 'edit' : 'edits'}`);
              // While the reply streams, say what the lead is thinking about (newest summary heading), first.
              const headPart = trace.thinking && msg.streaming ? latestThinkingHeading(trace.thinking) : '';
              if (trace.thinking && !headPart) neutralParts.push(`Thinking (${trace.thinkingSec}s)`);
              if (trace.totalDurMs > 0 && innerW >= 54) neutralParts.push(fmtTraceDuration(trace.totalDurMs));
              const errPlain = trace.errCount > 0 ? ` · ${trace.errCount} err` : '';
              const bodyBudget = Math.max(8, leftMax - 2 - cellLen(errPlain));
              let bodyTxt = truncPlain(neutralParts.join(' · '), bodyBudget);
              if (headPart) {
                // The time, tool count and errors always stay on the row; the heading keeps up to 24 cells before the edit
                // count and duration give way, and only then is the heading itself shortened.
                const sec = ` (${trace.thinkingSec}s)`;
                const roomFor = (parts) => bodyBudget - cellLen(`Thinking: ${sec}${parts.length ? ` · ${parts.join(' · ')}` : ''}`);
                const parts = [...neutralParts];
                while (parts.length > 1 && roomFor(parts) < Math.min(cellLen(headPart), 24)) parts.pop();
                const rest = parts.length ? ` · ${parts.join(' · ')}` : '';
                bodyTxt = truncPlain(`Thinking: ${truncPlain(headPart, Math.max(6, roomFor(parts)))}${sec}${rest}`, bodyBudget);
              }
              leftStyled = `${trace.errCount > 0 ? C.rose : C.white}▸ ${RD.sub}${bodyTxt}${trace.errCount > 0 ? `${RD.dim} · ${C.rose}${BOLD}${trace.errCount} err${RST}${C.bgCardTop}` : ''}`;
            }
            const gapW = hintPlain ? Math.max(1, innerW - cellLen(leftStyled) - cellLen(hintPlain)) : 0;
            const summaryRow = hintPlain
              ? `${leftStyled}${C.bgCardTop}${' '.repeat(gapW)}${RD.muted}${hintPlain}`
              : leftStyled;
            rows.push(padCell(`  ${msgCol}┃${C.bgCardTop} ${padCell(summaryRow, innerW, C.bgCardTop)}${C.bgCardTop}  `, W, C.bgMain));
          rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${' '.repeat(innerW)}  `, W, C.bgMain));
        } else if (expandedTrace && trace.hasTrace) {
            const pushTraceRow = (content, bgCol = C.bgCard) => {
              rows.push(padCell(`  ${msgCol}┃${bgCol} ${padCell(content, innerW, bgCol)}${bgCol}  `, W, C.bgMain));
            };
            const collapseHint = innerW >= 46 ? 'Ctrl+O collapse' : '';
            if (trace.thinking) {
              const thLeft = `${C.white}▾ ${BOLD}Thinking${RST}${C.bgCardTop} ${RD.muted}(${trace.thinkingSec}s)`;
              const thGap = collapseHint ? Math.max(1, innerW - cellLen(thLeft) - cellLen(collapseHint)) : 0;
              pushTraceRow(
                collapseHint ? `${thLeft}${C.bgCardTop}${' '.repeat(thGap)}${RD.muted}${collapseHint}` : thLeft,
                C.bgCardTop
              );
              const rawThLines = trace.thinking.split(/\r?\n/).map((l) => cleanTraceLine(l).replace(/\*\*/g, '')).filter(Boolean);
              const shownTh = thinkingTailRows(rawThLines, Math.max(10, innerW - 4));
              for (const tl of shownTh) {
                pushTraceRow(`  ${RD.muted}${ITAL}${tl}${RST}`, C.bgCard);
              }
            }
            if (!trace.thinking) {
              const evLeft = `${C.white}▾ ${BOLD}Trace${RST}${C.bgCardTop} ${RD.muted}(tool calls shown in full)`;
              const evGap = collapseHint ? Math.max(1, innerW - cellLen(evLeft) - cellLen(collapseHint)) : 0;
              pushTraceRow(collapseHint ? `${evLeft}${C.bgCardTop}${' '.repeat(evGap)}${RD.muted}${collapseHint}` : evLeft, C.bgCardTop);
            }
          rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${' '.repeat(innerW)}  `, W, C.bgMain));
        }

        // One tool call: "  └ ✓ Bash  grep -n … server/lib  0.4s" (the input once, cut to the row).
        const toolCallRow = (te) => {
          const st = te.status === 'running'
            ? `${C.amber}${BOLD}${SPINNER[ui.spinFrame % SPINNER.length]}${RST}${C.bgReply}`
            : (te.status === 'error' ? `${C.rose}${BOLD}✕${RST}${C.bgReply}` : `${C.white}✓`);
          const kindTag = te.kind === 'notice'
            ? `${C.amber}[notice]${C.bgReply} `
            : (te.kind === 'permission' ? `${C.violet}[perm]${C.bgReply} ` : '');
          const tName = String(te.name ?? '').replace(/\s+/g, ' ').trim();
          const inpRaw = String(te.input ?? '').replace(/\s+/g, ' ').trim();
          const repeats = traceInputRepeatsName(tName, inpRaw);
          const inpClean = repeats ? '' : inpRaw;
          // A shell command recorded as the name is shown once, whole, as the detail; its program is the short name.
          const wholeCommand = repeats ? (tName.length >= inpRaw.length ? tName : inpRaw) : (/\s/.test(tName) ? tName : '');
          const detail = cleanTraceLine(inpClean || wholeCommand);
          const nameTxt = shortToolName(tName);
          const durTxt = te.status === 'running' ? '…' : fmtDuration(te.durationMs);
          const durPlain = durTxt ? `  ${durTxt}` : '';
          const lead = `  ${RD.dim}└ ${st} ${kindTag}${C.white}${BOLD}${truncPlain(nameTxt, 24)}${RST}${C.bgReply}`;
          const room = innerW - cellLen(lead) - cellLen(durPlain) - 2;
          const detailTxt = detail && room >= 6 ? `  ${RD.sub}${truncPlain(detail, room)}` : '';
          const gap = Math.max(0, innerW - cellLen(lead) - cellLen(detailTxt) - cellLen(durPlain));
          return `${lead}${detailTxt}${' '.repeat(gap)}${RD.muted}${durPlain}`;
        };
        // Several calls in one line: "  └ ✓ 7 tool calls · Bash ×4 · Read ×2 · Edit  12s".
        const toolGroupRow = (events, label = null) => {
          const sum = toolSummary(events);
          const st = sum.errors ? `${C.rose}${BOLD}✕${RST}${C.bgReply}` : `${C.white}✓`;
          const head = label || `${sum.total} tool call${sum.total === 1 ? '' : 's'}`;
          const errTxt = sum.errors ? ` ${RD.dim}· ${C.rose}${sum.errors} failed${C.bgReply}` : '';
          const durPlain = sum.durationMs > 0 ? `  ${fmtDuration(sum.durationMs)}` : '';
          const lead = `  ${RD.dim}└ ${st} ${C.white}${head}${errTxt}`;
          const names = toolNamesLine(sum);
          const room = innerW - cellLen(lead) - cellLen(durPlain) - 3;
          const namesTxt = names && room >= 6 ? ` ${RD.dim}· ${RD.sub}${truncPlain(names, room)}` : '';
          const gap = Math.max(0, innerW - cellLen(lead) - cellLen(namesTxt) - cellLen(durPlain));
          return `${lead}${namesTxt}${' '.repeat(gap)}${RD.muted}${durPlain}`;
        };
        const LIVE_CALL_ROWS = 3;
        let prevEntry = null;
        for (const entry of timeline.entries) {
          if (entry.type === 'say') {
            // Back-to-back responses keep a short separator; a response after tool calls starts on a new paragraph.
            if (prevEntry === 'say') pushBodyRow(`${RD.dim}${'─'.repeat(Math.min(12, innerW))}`);
            else if (prevEntry === 'tools') pushBodyRow('');
            for (const r of renderMarkdownLines(entry.text, innerW, C.bgReply)) pushBodyRow(r);
          } else {
            const evs = entry.events;
            if (expandedTrace) {
              for (const te of evs) {
                pushBodyRow(toolCallRow(te));
                const outLines = String(te.output || '').trim().split(/\r?\n/).map(cleanTraceLine).filter(Boolean);
                const preview = [];
                for (const ol of outLines) {
                  for (const wl of wrapWords(ol, Math.max(10, innerW - 9))) {
                    preview.push(wl);
                    if (preview.length >= 2) break;
                  }
                  if (preview.length >= 2) break;
                }
                for (const pl of preview) pushBodyRow(`      ${RD.dim}│ ${RD.muted}${pl}`);
              }
            } else if (entry.live) {
              // The calls happening now: the newest few in full, the earlier ones of this step in one line.
              const shown = evs.slice(-LIVE_CALL_ROWS);
              if (evs.length > shown.length) {
                const earlier = evs.slice(0, evs.length - shown.length);
                pushBodyRow(toolGroupRow(earlier, `${earlier.length} earlier call${earlier.length === 1 ? '' : 's'}`));
              }
              for (const te of shown) pushBodyRow(toolCallRow(te));
            } else if (evs.length <= 2) {
              for (const te of evs) pushBodyRow(toolCallRow(te));
            } else {
              pushBodyRow(toolGroupRow(evs));
            }
          }
          prevEntry = entry.type;
        }
        const outcome = timeline.outcome;
        if (!timeline.entries.length) {
          // No response and no calls: what the lead is doing now, or how the turn ended without a reply.
          const note = isDoneNote(msg)
            ? `${RD.sub}✓ ${emptyReplyNote(msg)}`
            : (msg.turnStatus === 'steered' ? `${ITAL}${RD.muted}${emptyReplyNote(msg)}` : `${ITAL}${C.amber}${emptyReplyNote(msg)}`);
          pushBodyRow(note);
        }
        for (const vaultKind of [computerCardId(msg) && 'computer', messageVaultRequestKind(lead, msg)].filter(Boolean)) {
          rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${' '.repeat(innerW)}  `, W, C.bgMain));
          const cardRows = renderInlineVaultCardMain(msg, vaultKind, innerW, msgCol, W);
          for (const rowLine of cardRows) {
            vOffsets.push({ offset: rows.length, kind: vaultKind });
            rows.push(rowLine);
          }
        }
        const signInRows = signInCardRows(lead, msg, innerW);
        if (signInRows) {
          rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${' '.repeat(innerW)}  `, W, C.bgMain));
          for (const { line, action } of signInRows) {
            vOffsets.push({ offset: rows.length, kind: action ? 'signin:' + action : 'signin' });
            rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${padCell(line, innerW, C.bgReply)}${C.bgReply}  `, W, C.bgMain));
          }
        }
        if (msg.streaming && msg.text && msg.statusLine) {
          const elapsedTag = msg.elapsedSec ? ` (${msg.elapsedSec}s)` : '';
          const stLine = `${RD.muted}${ITAL}◦ ${truncPlain(`${msg.statusLine}${elapsedTag}`, Math.max(8, innerW - 2))}${RST}`;
          rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${padCell(stLine, innerW, C.bgReply)}${C.bgReply}  `, W, C.bgMain));
        }

        // One line for how the turn ended, what it did and its receipt; the full receipt card is detail (Ctrl+O),
        // or shown when a check failed or a limit stopped the turn.
        const contractChecks = Array.isArray(msg.contract?.checks) ? msg.contract.checks : [];
        const contractFailed = contractChecks.some((ck) => !ck.pass);
        const completedClock = fmtClock(completionTimestamp(msg));
        const footerShown = Boolean(!msg.streaming && outcome.kind !== 'waiting' && timeline.entries.length);
        const showContractCard = Boolean(msg.contract && (!footerShown || expandedTrace || contractFailed || isLimited));
        if (footerShown) {
          const foot = turnFooterParts(msg);
          const icon = outcome.kind === 'done' ? `${C.white}✓`
            : (outcome.kind === 'failed' ? `${C.rose}${BOLD}✕${RST}${C.bgReply}`
              : (outcome.kind === 'steered' ? `${RD.muted}↳` : `${C.amber}▲`));
          const labelCol = outcome.kind === 'done' ? C.white : (outcome.kind === 'failed' ? C.rose : (outcome.kind === 'steered' ? RD.muted : C.amber));
          const parts = foot.parts.slice(1);
          if (msg.contract && !showContractCard) {
            parts.push(`receipt ${msg.contract.id || 'turn'} ${contractChecks.length ? `${contractChecks.length}/${contractChecks.length} ✓` : '✓'}`);
          }
          // Whole parts only: the least important go first (receipt, then the hint); completion timestamp stays at bottom.
          const footText = (list) => `${icon} ${labelCol}${outcome.label}${list.length ? `${RD.dim} · ${RD.sub}${list.join(' · ')}` : ''}`;
          let hint = (trace.hasTrace || msg.steps?.length || msg.contract) && !expandedTrace ? 'Ctrl+O details' : '';
          let shownParts = parts;
          const rightText = () => [completedClock, hint].filter(Boolean).join(' · ');
          const fits = () => {
            const rt = rightText();
            return cellLen(footText(shownParts)) + (rt ? cellLen(rt) + 2 : 0) <= innerW;
          };
          if (!fits() && msg.contract && !showContractCard) shownParts = shownParts.slice(0, -1);
          if (!fits()) hint = '';
          while (!fits() && shownParts.length) shownParts = shownParts.slice(0, -1);
          const rt = rightText();
          const leftBudget = rt ? Math.max(8, innerW - cellLen(rt) - 2) : innerW;
          const leftFit = truncAnsi(footText(shownParts), leftBudget);
          const gap = rt ? Math.max(1, innerW - cellLen(leftFit) - cellLen(rt)) : 0;
          pushBodyRow('');
          pushBodyRow(rt ? `${leftFit}${C.bgReply}${' '.repeat(gap)}${RD.muted}${rt}` : leftFit);
        } else if (completedClock) {
          pushBodyRow(`${RD.muted}${completedClock}`);
        }

        // Inline Collective Contract Receipt with 4x4 Quorum Glyph (or amber stopped state on subscription limit!)
        if (msg.contract && showContractCard) {
          const c = msg.contract;
          const checksArr = c.checks || [];
          const passCnt = checksArr.filter((ck) => ck.pass).length;
          const qTotal = 16;
          const qPass = checksArr.length ? Math.round((passCnt / checksArr.length) * qTotal) : qTotal;
          const qGlyph = isLimited
            ? `${C.amber}${BOLD}▲ LIMIT${RST}`
            : `${quorumGlyph(qPass, qTotal)} ${C.white}${qPass}/${qTotal}`;
          const receiptInnerW = Math.max(24, W - 8); // 2 left + '├─' + 1 space + content + 1 space + 2 right
          const checkItems = checksArr.map((ck) => `${ck.pass ? C.white : (isLimited ? C.amber : C.rose)}${ck.pass ? '✓' : '✗'} ${RD.sub}${ck.name}`);
          const checksWide = checkItems.join(`${RD.dim} · `);
          const checksTight = checkItems.join('  ');
          const checksCompact = checksArr.map((ck) => `${ck.pass ? C.white : (isLimited ? C.amber : C.rose)}${ck.pass ? '✓' : '✗'} ${RD.sub}${String(ck.name || '').replace(/\s*\([^)]*\)/g, '')}`).join(`${RD.dim} · `);
          const checksStr = cellLen(checksWide) <= receiptInnerW
            ? checksWide
            : (cellLen(checksTight) <= receiptInnerW ? checksTight : truncAnsi(checksCompact, receiptInnerW));

          const rawPlace = String(c.placement || (isLimited ? 'stopped: limit reached' : ''));
          const compactPlace = rawPlace.replace(/\b(\d+)-node\b/gi, '$1n');
          const saveWide = c.savedTokensK > 0 ? `saved ~${c.savedTokensK}K frontier tok` : (isLimited ? (c.resetsAtText || 'limit reached') : 'frontier direct');
          const saveCompact = c.savedTokensK > 0 ? `-${c.savedTokensK}K tok` : (isLimited ? 'stopped' : 'direct');
          const prefixPlain = `CONTRACT ${c.id || 'turn'} │ ${isLimited ? '▲ LIMIT' : `⣿⣿ ${qPass}/${qTotal}`} │ `;
          const saveTxt = (cellLen(prefixPlain) + cellLen(rawPlace) + 3 + cellLen(saveWide) <= receiptInnerW)
            ? saveWide
            : ((cellLen(prefixPlain) + cellLen(compactPlace) + 3 + cellLen(saveWide) <= receiptInnerW) ? saveWide : saveCompact);
          const placeBudget = Math.max(8, receiptInnerW - cellLen(prefixPlain) - 3 - cellLen(saveTxt));
          const hdrPlace = truncPlain(cellLen(rawPlace) <= placeBudget ? rawPlace : compactPlace, placeBudget);
          const saveStr = isLimited ? `${C.amber}${saveTxt}` : (c.savedTokensK > 0 ? `${C.white}${saveTxt}` : `${RD.sub}${saveTxt}`);

          rows.push(padCell(`  ${msgCol}┃${C.bgReply} ${' '.repeat(innerW)}  `, W, C.bgMain));
          const row1Inner = `${isLimited ? C.amber : C.white}${BOLD}CONTRACT ${c.id || 'turn'}${RST}${C.bgCard} ${RD.dim}│ ${qGlyph}${C.bgCard} ${RD.dim}│ ${RD.sub}${hdrPlace} ${RD.dim}│ ${saveStr}`;
          rows.push(padCell(`  ${RD.border}├─${C.bgCard} ${padCell(row1Inner, receiptInnerW, C.bgCard)}${C.bgCard} `, W, C.bgMain));
          rows.push(padCell(`  ${RD.border}╰─${C.bgCard} ${padCell(checksStr, receiptInnerW, C.bgCard)}${C.bgCard} `, W, C.bgMain));
        }
      }
      return { rows, vOffsets };
    };

    let partial = false;
    if (!needFullTranscript && msgs.length > 4) {
      const tailChunks = [];
      let totalRows = 0;
      let startIdx = msgs.length - 1;
      for (let mi = msgs.length - 1; mi >= 0; mi--) {
        const entry = buildMsgEntry(msgs[mi]);
        tailChunks.push({ msg: msgs[mi], entry, isLast: mi === msgs.length - 1 });
        totalRows += entry.rows.length + (mi === msgs.length - 1 ? 0 : 1);
        startIdx = mi;
        if (totalRows >= tailBudget) break;
      }
      partial = startIdx > 0;
      for (let i = tailChunks.length - 1; i >= 0; i--) {
        const { msg, entry, isLast } = tailChunks[i];
        const baseIdx = builtMsgLines.length;
        for (const r of entry.rows) builtMsgLines.push(r);
        for (const { offset, kind } of entry.vOffsets) {
          builtVaultRows.push({ line: baseIdx + offset, kind, message: msg });
        }
        if (!isLast) builtMsgLines.push(blankRow);
      }
    } else {
      for (let mi = 0; mi < msgs.length; mi++) {
        const msg = msgs[mi];
        const entry = buildMsgEntry(msg);
        const baseIdx = builtMsgLines.length;
        for (const r of entry.rows) builtMsgLines.push(r);
        for (const { offset, kind } of entry.vOffsets) {
          builtVaultRows.push({ line: baseIdx + offset, kind, message: msg });
        }
        if (mi !== msgs.length - 1) builtMsgLines.push(blankRow);
      }
    }
    mainTr = { key: mainTrKey, partial, minRows: partial ? tailBudget : Infinity, msgLines: builtMsgLines, vaultRows: builtVaultRows };
    mainTranscriptCache.delete(lead.id);
    mainTranscriptCache.set(lead.id, mainTr);
    if (mainTranscriptCache.size > 8) mainTranscriptCache.delete(mainTranscriptCache.keys().next().value);
  }
  const msgLines = mainTr.msgLines;
  const vaultRows = mainTr.vaultRows;

  const bodyLines = [];
  // Clean editorial top breathing line when chat has room (redundant in-stream brand banner removed!)
  if (msgs.length === 0) {
    const gsInnerW = Math.max(24, W - 8);
    const gsCard = renderCard(
      W,
      `${C.white}◈ ${BOLD}GETTING STARTED`,
      `${RD.sub}${truncPlain(lead.name || 'ready', 20)}`,
      [
        `${C.white}1. ${BOLD}Add installed CLIs:${RST} ${C.cyan}${truncPlain('/add-cli all (or /add-cli codex|claude|gemini|grok)', Math.max(12, gsInnerW - 22))}`,
        `${C.white}2. ${BOLD}Free ToolsEnabled API key (TECI + TE Orch):${RST} ${RD.sub}${truncPlain('/accounts (Alt+A / Esc then a) → toolsenabled.ai/account/#teci-api', Math.max(12, gsInnerW - 46))}`,
        `${C.white}3. ${BOLD}Spawn your first lead:${RST} ${RD.sub}${truncPlain('type a prompt below or /spawn (teharness --update anytime)', Math.max(12, gsInnerW - 25))}`,
      ],
      2,
      C.borderLo
    );
    bodyLines.push(padCell('', W, C.bgMain));
    for (const gl of gsCard) bodyLines.push(gl);
  } else if (!mainTr.partial && msgLines.length + 1 <= availBody) {
    bodyLines.push(padCell('', W, C.bgMain));
  }
  const messageStart = bodyLines.length;
  bodyLines.push(...msgLines);
  if (queue?.count) {
    const previews = queue.previews || [];
    if (msgLines.length) bodyLines.push(padCell('', W, C.bgMain));
    previews.forEach((item, index) => {
      bodyLines.push(padCell(`  ${RD.dim}${queueRowText(index + 1, item.preview, item.statusLine, W - 4)}`, W, C.bgMain));
    });
    if (queue.count > previews.length) {
      bodyLines.push(padCell(`  ${RD.dim}+${queue.count - previews.length} more · /queue`, W, C.bgMain));
    }
  }

  // Auto-follow vs manual scroll pause anchoring for Main Chat
  const mFirstId = msgs[0]?.id || null;
  const mTailSig = `${transcriptTailSignature(lead, lastMsg)}|${queueSignature}`;
  if (mainScrollAnchor.leadId === lead.id) {
    if (ui.scrollOffset > 0) {
      if (!mainScrollAnchor.partial && mFirstId === mainScrollAnchor.firstMsgId && bodyLines.length > mainScrollAnchor.totalLines) {
        ui.scrollOffset += (bodyLines.length - mainScrollAnchor.totalLines);
      }
      if (mTailSig !== mainScrollAnchor.tailSig) {
        ui.mainHasNewOutput = true;
      }
    } else {
      ui.mainHasNewOutput = false;
    }
  } else {
    ui.mainHasNewOutput = false;
  }
  mainScrollAnchor.leadId = lead.id;
  mainScrollAnchor.firstMsgId = mFirstId;
  mainScrollAnchor.tailSig = mTailSig;
  mainScrollAnchor.totalLines = bodyLines.length;
  mainScrollAnchor.partial = Boolean(mainTr.partial);

  const maxScroll = Math.max(0, bodyLines.length - availBody);
  const history = olderMessagesByLead.get(lead.id);
  if (history && ui.scrollOffset > 0 && ui.scrollOffset + availBody >= maxScroll) {
    void fetchOlderMessages(lead.id, history);
  }
  let visible;
  let firstVisibleLine;
  let lastVisibleLine;
  if (ui.scrollOffset > 0 && maxScroll > 0) {
    const viewRows = Math.max(2, availBody - 1);
    const effMax = Math.max(1, bodyLines.length - viewRows);
    ui.scrollOffset = Math.max(0, Math.min(effMax, ui.scrollOffset));
    const sliceEnd = bodyLines.length - ui.scrollOffset;
    const sliceStart = Math.max(0, sliceEnd - viewRows);
    firstVisibleLine = sliceStart;
    lastVisibleLine = sliceEnd;
    visible = bodyLines.slice(sliceStart, sliceEnd);
    while (visible.length < viewRows) visible.push(padCell('', W, C.bgMain));
    const pillPlain = ui.mainHasNewOutput
      ? ' ↓ New output · End '
      : (W >= 62 ? ` ↓ Bottom (${ui.scrollOffset}L) · End ` : ' ↓ Bottom · End ');
    const pillStyled = ui.mainHasNewOutput
      ? `${C.bgLit}${C.white}${BOLD}${pillPlain}${RST}`
      : `${C.bgPill}${RD.sub}${pillPlain}${RST}`;
    const leftHint = W >= 68
      ? `  ${RD.muted}▲ Paused · ${ui.scrollOffset}L above bottom`
      : `  ${RD.muted}▲ ${ui.scrollOffset}L`;
    const indGap = Math.max(1, W - cellLen(leftHint) - cellLen(pillPlain) - 1);
    const indRowY = startRow + fixedTop.length + visible.length;
    const pillX2 = colOffset + W - 1;
    const pillX1 = pillX2 - cellLen(pillPlain) + 1;
    localHits.push({
      row: indRowY,
      x1: pillX1,
      x2: pillX2,
      action: () => { ui.scrollOffset = 0; ui.mainHasNewOutput = false; mainViewMemo.key = ''; scheduleRender(); },
      label: 'JumpMainBottom',
    });
    visible.push(padCell(`${leftHint}${C.bgMain}${' '.repeat(indGap)}${pillStyled} `, W, C.bgMain));
  } else {
    ui.scrollOffset = 0;
    ui.mainHasNewOutput = false;
    const sliceEnd = bodyLines.length;
    const sliceStart = Math.max(0, sliceEnd - availBody);
    firstVisibleLine = sliceStart;
    lastVisibleLine = sliceEnd;
    visible = bodyLines.slice(sliceStart, sliceEnd);
    while (visible.length < availBody) visible.push(padCell('', W, C.bgMain));
  }

  for (const { line, kind, message } of vaultRows) {
    const row = messageStart + line;
    if (row >= firstVisibleLine && row < lastVisibleLine) {
      localHits.push({
        row: startRow + fixedTop.length + row - firstVisibleLine,
        x1: colOffset + 4, x2: colOffset + W - 2,
        action: () => kind.startsWith('signin') ? runSignInCardAction(lead, kind.slice(7))
          : (kind === 'computer' ? openComputerCard(message) : (kind === 'card' ? openVaultCard({ lead, request: message }) : openVaultLogin({ lead, request: message }))),
        label: kind.startsWith('signin') ? 'SignInCard' : kind === 'computer' ? 'OpenComputer' : kind === 'card' ? 'OpenVaultCard' : 'OpenVaultLogin',
      });
    }
  }
  const res = { lines: [...fixedTop, ...visible].slice(0, H), localHits };
  mainViewMemo = { key: buildMemoKey(), res };
  return res;
}

function renderWorkersView(W, H, startRow, colOffset) {
  const lead = workersViewLead();
  const leads = ui.server?.leads || [];
  const tx = ui.server?.activationLayer || {};
  // Omit leading blank row on shorter heights so DAG + Inspector + Summary all fit cleanly
  const rows = H > 30 ? [padCell('', W, C.bgMain)] : [];
  const localHits = [];
  const innerCardW = Math.max(40, W - 8);

  const cardInnerW = Math.max(28, W - 4) - 4;
  if (!lead) {
    const spawnPlain = ' + New (Alt+N) ';
    const spawnBtn = `${C.bgPrimary}${C.inkDark}${BOLD}${spawnPlain}${RST}`;
    const emptyTitle = innerCardW >= 76
      ? `${C.white}◈ ${BOLD}FLEET WORKER DAG — NO ACTIVE LEADS`
      : `${C.white}◈ ${BOLD}WORKER DAG — NO LEADS`;
    const showBtn = cellLen(emptyTitle) + 1 + cellLen(spawnPlain) <= cardInnerW;
    if (showBtn) {
      const hdrY = startRow + rows.length + 1;
      const rightEnd = colOffset + W - 4;
      localHits.push({ row: hdrY, x1: rightEnd - cellLen(spawnPlain) + 1, x2: rightEnd, action: () => openSpawnModal(), label: 'SpawnEmptyLead' });
    }
    rows.push(...renderCard(W, emptyTitle, showBtn ? spawnBtn : `${RD.sub}Alt+N`, [
      `${C.white}${truncPlain('No active leads · Press Alt+N or /new to spawn a lead.', cardInnerW)}`,
      `${RD.muted}${truncPlain('Once a lead is active, press d (/worker) to dispatch a local worker.', cardInnerW)}`,
    ]));
    while (rows.length < H) rows.push(padCell('', W, C.bgMain));
    return { lines: rows.slice(0, H), localHits };
  }

  if (lead) {
    const prov = resolveLeadProviderInfo(lead);
    const pCol = PROV_COLOR[lead.provider] || C.cyan;
    const workers = lead.workers || [];
    const selWIdx = workers.length > 0 ? Math.max(0, Math.min(workers.length - 1, ui.selectedWorkerIdx)) : -1;
    ui.selectedWorkerIdx = Math.max(0, selWIdx);
    const allowedComps = getAllowedDispatchWorkerComputersForLead(lead);
    const targetComp = allowedComps[((ui.workerTargetCompIdx % allowedComps.length) + allowedComps.length) % allowedComps.length];

    const wideDag = cardInnerW >= 82;
    const hosted = hostedWorkerEnabled();
    const btnTeciPlain = hosted ? (wideDag ? ' Hosted TECI (Alt+D) ' : ' TECI (Alt+D) ') : '';
    // The lead's name comes before the button's wording: the dispatch button takes its short label when the long
    // one would cut the name, and is left out (d still dispatches) when even that leaves under 8 cells of name.
    const dagTitleLead = wideDag ? 'FLEET V6 WORKER DAG — ' : 'WORKER DAG — ';
    const dagNameUpper = String(lead.name ?? '').toUpperCase();
    const dagNameNeed = cellLen(dagNameUpper);
    const dagNameRoom = (dispPlain) => cardInnerW - 2 - cellLen(dagTitleLead) - 1 - (hosted ? cellLen(btnTeciPlain) + 1 : 0) - cellLen(dispPlain);
    const btnDispLong = ' Dispatch Local Worker (d) ';
    const btnDispShort = ' Dispatch (d) ';
    const btnDispPlain = dagNameRoom(btnDispLong) >= Math.min(dagNameNeed, 24) ? btnDispLong : btnDispShort;
    const showDagBtns = Boolean(targetComp) && dagNameRoom(btnDispPlain) >= Math.min(dagNameNeed, 8);
    const teciButton = hosted ? `${C.bgPill}${C.white}${BOLD}${btnTeciPlain}${RST}${C.bgCardTop} ` : '';
    const btnGroup = showDagBtns ? `${teciButton}${C.bgPrimary}${C.inkDark}${BOLD}${btnDispPlain}${RST}` : '';
    const dagNameW = Math.max(4, showDagBtns ? dagNameRoom(btnDispPlain) : cardInnerW - 2 - cellLen(dagTitleLead));
    const dagCardTitle = `${C.white}◈ ${BOLD}${dagTitleLead}${truncPlain(dagNameUpper, dagNameW)}`;
    const dagCardTopOffset = rows.length;
    const hdrRowY = startRow + dagCardTopOffset + 1;
    if (btnGroup && cellLen(dagCardTitle) + 1 + cellLen(btnGroup) <= cardInnerW) {
      const rightEnd = colOffset + W - 4;
      const dispStart = rightEnd - cellLen(btnDispPlain) + 1;
      const teciStart = dispStart - 1 - cellLen(btnTeciPlain);
      if (hosted) localHits.push({ row: hdrRowY, x1: teciStart, x2: dispStart - 2, action: () => dispatchWorker('teci', { computerId: targetComp.id, folder: lead.workspace }), label: 'DispatchTeciWorker' });
      localHits.push({ row: hdrRowY, x1: dispStart, x2: rightEnd, action: () => dispatchWorker('local', { computerId: targetComp.id, folder: targetComp.isConnectWorker ? targetComp.folder : lead.workspace, objective: `Verify ${workspaceBasename(targetComp.isConnectWorker ? (targetComp.folder || lead.workspace) : lead.workspace)}` }), label: 'DispatchLocalWorker' });
    }

    const compShort = truncPlain(targetComp?.name || targetComp?.id || '', innerCardW >= 86 ? 20 : 12);
    // Head row: lead, branch and where a new worker would run. Names show whole when the card has room. When it
    // does not, the key list goes first, then the branch is shortened (never under 10 cells), then left out. The
    // lead's name is shortened only when it does not fit beside the shortest hint.
    const headLead = `${C.borderHi}╭─ ${pCol}${BOLD}● ${prov.short}${RST}${C.bgCard} `;
    const headName = String(lead.name ?? '');
    const headBranch = String(lead.branch || 'main');
    const headNameNeed = cellLen(headName);
    const headBranchNeed = cellLen(headBranch);
    const targetHints = !targetComp ? ['No worker computers available', 'No worker computers'] : [
      ...(innerCardW >= 88 ? [`Target: ${C.white}@${compShort}${RD.muted} (c comp · d run · s stop)`] : []),
      `Target: ${C.white}@${compShort}${RD.muted} (c/d/s)`,
      `Target: ${C.white}@${compShort}`,
    ];
    const targetBareHint = targetComp ? `${C.white}@${compShort}` : targetHints[targetHints.length - 1];
    const headWithBranch = (hint, nameW, branchW) => cellLen(headLead) + nameW + 2 + 2 + branchW + 5 + cellLen(hint) <= cardInnerW;
    const headNoBranch = (hint, nameW) => cellLen(headLead) + nameW + 2 + 3 + cellLen(hint) <= cardInnerW;
    let targetCompHint = targetHints.find((h) => headWithBranch(h, headNameNeed, headBranchNeed))
      || targetHints.find((h) => headWithBranch(h, headNameNeed, Math.min(headBranchNeed, 10)));
    let dagHeadRow;
    if (targetCompHint) {
      const room = cardInnerW - cellLen(headLead) - 2 - 2 - 5 - cellLen(targetCompHint);
      // The lead's name takes its room first; the branch keeps at least 10 cells.
      const nameW = Math.min(headNameNeed, room - Math.min(headBranchNeed, 10));
      const branchW = Math.min(headBranchNeed, room - nameW);
      dagHeadRow = `${headLead}${BOLD}${C.white}${truncPlain(headName, nameW)}${RST}${C.bgCard}  ${RD.sub}◇ ${truncPlain(headBranch, branchW)}  ${RD.muted}·  ${targetCompHint}`;
    } else {
      targetCompHint = targetHints.find((h) => headNoBranch(h, headNameNeed))
        || [...targetHints].reverse().find((h) => headNoBranch(h, Math.min(headNameNeed, 12))) || targetBareHint;
      const nameW = Math.max(4, Math.min(headNameNeed, cardInnerW - cellLen(headLead) - 2 - 3 - cellLen(targetCompHint)));
      dagHeadRow = `${headLead}${BOLD}${C.white}${truncPlain(headName, nameW)}${RST}${C.bgCard}  ${RD.muted}·  ${targetCompHint}`;
    }
    const txRisk = tx.riskContext === 'high-stakes' ? `${C.amber}high-stakes` : `${C.white}standard`;
    const txGate = `${C.borderHi}├─${C.white}${BOLD}✦ t(x) Activation Gate${RST}${C.bgCard} ${RD.muted}`;
    const txGateRow = [
      ...(innerCardW >= 86 ? [`${txGate}(preset: ${C.white}${tx.preset || 'auto'}${RD.muted} · risk: ${txRisk}${RD.muted}) ${RD.sub}+ Checked Contract Preflight`] : []),
      `${txGate}(preset: ${C.white}${tx.preset || 'auto'}${RD.muted} · risk: ${txRisk}${RD.muted})`,
      `${txGate}(${C.white}${tx.preset || 'auto'}${RD.muted} · ${txRisk}${RD.muted})`,
    ].find((row) => cellLen(row) <= cardInnerW) || `${C.borderHi}├─${C.white}${BOLD}✦ t(x) Gate${RST}${C.bgCard} ${RD.muted}(${C.white}${tx.preset || 'auto'}${RD.muted})`;
    const dagRows = [
      dagHeadRow,
      `${C.borderHi}│`,
      txGateRow,
    ];

    if (workers.length) {
      // Columns are measured over all rows first, so the route tags, targets and times line up and no column is
      // wider than its longest entry. The checks list takes what is left.
      const routeTagOf = (w, rowBg) => {
        const wProvId = w.provider || lead.provider;
        const wProv = resolveLeadProviderInfo({ provider: wProvId, customProviderId: wProvId === lead.provider ? lead.customProviderId : null });
        const rawPlaceLbl = String(w.placement || 'local').toLowerCase() === 'frontier' ? 'CLI' : String(w.placement || 'LOCAL').toUpperCase().slice(0, 6);
        if (w.preview || w.placement === 'preview') return `${C.bgPill}${RD.sub} PREVIEW  ${RST}${rowBg}`;
        if (w.placement === 'teci') return `${C.bgLit}${C.white}${BOLD} TECI ${String(w.nodes || 1).padStart(2)}n ${RST}${rowBg}`;
        return `${C.bgPill}${PROV_COLOR[wProvId] || pCol}${BOLD} ${wProv.short.padEnd(3)} ${rawPlaceLbl.padEnd(4)} ${String(w.nodes || 1).padStart(2)}n ${RST}${rowBg}`;
      };
      const whereOf = (w) => {
        if (!(w.computerId || w.folder)) return { full: String(w.kvSavings || 'local'), comp: '' };
        const comp = `@${w.computerName || w.computerId || 'local'}`;
        const folderBase = w.folder ? workspaceBasename(w.folder) : '';
        return { full: `${comp}${folderBase ? ` · ${folderBase}` : ''}`, comp };
      };
      const elapsedOf = (w) => String(w.elapsedSec ?? 0);
      const routeW = Math.max(...workers.map((w) => cellLen(routeTagOf(w, ''))));
      const elapsedW = Math.max(3, ...workers.map((w) => cellLen(elapsedOf(w))));
      const whereNeed = Math.max(...workers.map((w) => cellLen(whereOf(w).full)));
      const whereCompNeed = Math.max(...workers.map((w) => cellLen(whereOf(w).comp || whereOf(w).full)));
      const whereCap = innerCardW >= 96 ? 24 : (innerCardW >= 72 ? 14 : 8);
      let wNameW = Math.max(8, Math.min(innerCardW >= 96 ? 24 : (innerCardW >= 72 ? 20 : 18), Math.max(...workers.map((w) => cellLen(String(w.name ?? ''))))));
      // "▸ ├── ✓ " + name + " " + route tag, then "  " + time + "s"; the target column sits between the two.
      // A card too narrow for name, route tag and time leaves the time out (the inspector below shows it).
      const showElapsed = 8 + 6 + 1 + routeW + 2 + elapsedW + 1 <= cardInnerW;
      const rowOver = 8 + wNameW + 1 + routeW + (showElapsed ? 2 + elapsedW + 1 : 0) - cardInnerW;
      if (rowOver > 0) wNameW = Math.max(showElapsed ? 6 : 4, wNameW - rowOver);
      const whereMax = showElapsed ? cardInnerW - (8 + wNameW + 1 + routeW) - 2 - 1 - elapsedW - 1 : 0;
      // The target shows whole when the checks still get a useful width. Otherwise the computer name alone shows
      // whole (the folder is in the inspector below), and only a name too long for the row is shortened.
      let whereW = whereMax - whereNeed >= 12 ? whereNeed : (whereCompNeed <= whereMax ? whereCompNeed : Math.min(whereNeed, whereCap, whereMax));
      if (whereW < 6) whereW = 0;
      workers.forEach((w, idx) => {
        const isSel = idx === selWIdx;
        const isLast = idx === workers.length - 1;
        const rowBg = isSel ? C.bgCardHi : C.bgCard;
        const ptr = isSel ? `${C.white}${BOLD}▸ ` : '  ';
        const branchSym = isLast ? `${C.borderHi}╰──` : `${C.borderHi}├──`;
        const isPreviewW = Boolean(w.preview || w.placement === 'preview');
        const isLimitedW = Boolean(w.limitInfo || w.receipt?.limitReached);
        const stIcon = isLimitedW
          ? `${C.amber}▲`
          : isPreviewW
            ? `${RD.sub}◎`
            : w.status === 'done'
              ? `${C.white}✓`
              : (w.status === 'stopped' ? `${C.amber}■` : (w.status === 'failed' || w.status === 'interrupted' ? `${C.rose}✗` : `${C.amber}${SPINNER[ui.spinFrame % SPINNER.length]}`));
        const routeTag = routeTagOf(w, rowBg);
        const routeCol = `${routeTag}${' '.repeat(routeW - cellLen(routeTag))}`;
        const where = whereOf(w);
        // A target that does not fit drops its folder before the computer name is shortened.
        const whereTxt = cellLen(where.full) <= whereW ? where.full : (where.comp && cellLen(where.comp) <= whereW ? where.comp : truncPlain(where.full, whereW));
        const checkItems = (w.checks || []).map((c) => `${isPreviewW ? RD.muted : C.white}${isPreviewW ? '○' : '✓'}${RD.sub}${c}`);
        const wRowY = startRow + dagCardTopOffset + 6 + idx;
        localHits.push({ row: wRowY, x1: colOffset + 3, x2: colOffset + W - 3, action: () => { ui.selectedWorkerIdx = idx; scheduleRender(); }, label: `SelectWorker:${w.name}` });
        const fullName = String(w.name ?? '');
        let name = fullName;
        if (cellLen(fullName) > wNameW) {
          const lastGrapheme = fullName.slice(previousCharacter(fullName, fullName.length));
          const suffixBudget = Math.min(wNameW - 1, Math.max(6, cellLen(lastGrapheme)));
          const tail = composerTail(fullName, suffixBudget);
          name = composerHead(fullName, wNameW - cellLen(tail)) + tail;
        }
        const nameCol = name + ' '.repeat(wNameW - cellLen(name));
        const rowPrefix = `${rowBg}${ptr}${branchSym} ${stIcon} ${BOLD}${isSel ? C.white : RD.text}${nameCol}${RST}${rowBg} ${routeCol}${showElapsed ? `  ${whereW ? `${RD.sub}${padPlain(whereTxt, whereW)} ` : ''}${RD.muted}${elapsedOf(w).padStart(elapsedW)}s` : ''}`;
        const checksBudget = cardInnerW - cellLen(rowPrefix) - 2;
        // Whole checks as far as they fit. When not even the first fits, the row says how many there are (the
        // inspector lists them).
        const checksCount = `${isPreviewW ? RD.muted : C.white}${isPreviewW ? '○' : '✓'}${RD.sub}${checkItems.length} check${checkItems.length === 1 ? '' : 's'}`;
        const checksPart = !checkItems.length ? ''
          : (cellLen(checkItems[0]) <= checksBudget ? `  ${joinFitting(checkItems, ' ', checksBudget)}`
            : (cellLen(checksCount) <= checksBudget ? `  ${checksCount}` : ''));
        const line = `${rowPrefix}${checksPart}`;
        dagRows.push(isSel ? padCell(line, innerCardW, C.bgCardHi) : line);
      });
    } else {
      const noWrkTxt = !targetComp ? 'No worker computers available.' : cardInnerW >= 78
        ? 'No workers dispatched yet. Press d (/worker) to dispatch a local worker.'
        : 'No workers yet · press d (/worker) to dispatch.';
      dagRows.push(`   ${RD.border}╰── ${RD.sub}${truncPlain(noWrkTxt, Math.max(12, cardInnerW - 7))}`);
    }

    rows.push(...renderCard(W, dagCardTitle, btnGroup, dagRows));
    if (H >= 20) rows.push(padCell('', W, C.bgMain));

    // Interactive WORKER INSPECTOR Card for the selected worker node (sized dynamically so bottom border NEVER clips!)
    const remForInsp = H - rows.length;
    if (selWIdx >= 0 && workers[selWIdx] && remForInsp >= 5) {
      const sw = workers[selWIdx];
      const swPreview = Boolean(sw.preview || sw.placement === 'preview');
      const swLimited = Boolean(sw.limitInfo || sw.receipt?.limitReached);
      const swRunning = sw.status === 'running' || sw.status === 'working';
      const swProvId = sw.provider || lead.provider;
      const swProv = resolveLeadProviderInfo({ provider: swProvId, customProviderId: swProvId === lead.provider ? lead.customProviderId : null });
      const swCol = PROV_COLOR[swProvId] || pCol;
      const swModelText = sw.modelLabel || sw.model || '';
      const swFailoverText = sw.failover?.fromProvider && sw.failover.fromProvider !== swProvId
        ? ` (failover from ${resolveLeadProviderInfo({ provider: sw.failover.fromProvider }).short})`
        : '';
      const swRoute = swPreview
        ? `${C.bgPill}${RD.sub} ◎ PREVIEW ONLY ${RST}`
        : sw.placement === 'teci'
          ? `${C.bgLit}${C.white}${BOLD} ${quorumGlyph(sw.nodes, sw.nodes)} TECI ${sw.nodes}n ${RST}`
          : `${C.bgPill}${swCol}${BOLD} ${swProv.short} ${String(sw.placement || 'FRONTIER').toUpperCase()} ${sw.nodes || 1}n ${RST}`;
      const swState = sw.status === 'waiting-for-reset'
        ? `${C.amber}${BOLD}▲ waiting · ${subscriptionWake(workerSubscriptionWait(lead, sw))}${RST}`
        : swLimited
        ? `${C.amber}${BOLD}▲ stopped: limit reached${RST}`
        : swPreview
          ? `${RD.sub}◎ preview-only (not executed)`
          : sw.status === 'done'
            ? `${C.white}✓ completed`
            : sw.status === 'stopped'
              ? `${C.amber}■ stopped`
              : (sw.status === 'failed' || sw.status === 'interrupted' ? `${C.rose}✗ ${sw.status}` : `${C.amber}${SPINNER[ui.spinFrame % SPINNER.length]} running`);
      const swComp = sw.computerName || sw.computerId || 'This computer';
      const swFolder = sw.folder || lead.workspace || '~/workspace/teharness';
      const swWhere = `@${swComp} · ${swFolder}`;
      const swChecks = (sw.checks || []).map((c) => `${swPreview ? RD.muted : C.white}${swPreview ? '○' : '✓'} ${RD.sub}${c}`).join(`${RD.dim} · `) || `${RD.muted}pending checks`;
      const rawLogs = Array.isArray(sw.logs) && sw.logs.length > 0
        ? sw.logs
        : [
            `[${sw.name}] target=${swWhere} · route=${sw.placement || 'local'}`,
            `[preflight] TEAA/f(x) contract checks: ${(sw.checks || ['schema-ok']).join(', ')} (${sw.elapsedSec ?? 0}s)`,
            `[status] ${swPreview ? 'Preview dry run — switch Exec Mode to Live CLI to run real worker' : (sw.status === 'done' ? 'verified & merged into lead worktree receipt' : 'streaming live verification telemetry…')}`,
          ];
      const maxLogs = H <= 28 ? 2 : 3;
      // Status row: state, route tag and time always show whole. The target and the model take the room between
      // them: both whole, then the model without its failover note, then the computer without the folder, then the
      // target alone. Only a name too long for the row on its own is shortened.
      const swStatusOf = (modelTxt, whereTxt) => `${swState}${C.bgCard}  ${swRoute}${C.bgCard}${modelTxt ? `  ${swCol}${modelTxt}${C.bgCard}` : ''}${whereTxt ? `  ${C.white}${whereTxt}${C.bgCard}` : ''}  ${RD.muted}· ${sw.elapsedSec ?? 0}s`;
      const swModelFull = swModelText ? `${swModelText}${swFailoverText}` : '';
      const swWhereComp = `@${swComp}`;
      const swWhereRoom = cardInnerW - cellLen(swStatusOf('', '')) - 2;
      const swStatusRow = [
        [swModelFull, swWhere],
        [swModelText, swWhere],
        [swModelFull, swWhereComp],
        [swModelText, swWhereComp],
        ['', swWhere],
        ['', swWhereComp],
        ['', swWhereRoom >= 6 ? truncPlain(swWhereComp, swWhereRoom) : ''],
      ].map(([modelTxt, whereTxt]) => swStatusOf(modelTxt, whereTxt)).find((row) => cellLen(row) <= cardInnerW)
        || `${swState}${C.bgCard} ${swRoute}${C.bgCard} ${RD.muted}${sw.elapsedSec ?? 0}s`;
      const allInspRows = [
        swStatusRow,
        `${RD.sub}${truncPlain(sw.objective ? `Objective: ${sw.objective}` : `Checks: ${stripAnsi(swChecks)}`, cardInnerW)}`,
        ...rawLogs.slice(0, Math.max(1, maxLogs - 1)).map((lg) => `${RD.codeBg} ${C.white}›${RD.sub} ${truncPlain(String(lg), cardInnerW - 4)} `),
      ];
      const inspRows = allInspRows.slice(0, Math.max(1, remForInsp - 4));
      const stopBtnPlain = swRunning ? ' ■ Stop (s) ' : '';
      const inspHdrRight = swRunning
        ? `${C.bgRose}${C.rose}${BOLD}${stopBtnPlain}${RST}${C.bgCardTop} ${RD.muted}(${selWIdx + 1}/${workers.length})`
        : (innerCardW >= 78
            ? `${RD.muted}↑/↓ worker (${selWIdx + 1}/${workers.length}) · c comp · d run`
            : `${RD.muted}↑/↓ (${selWIdx + 1}/${workers.length}) · c · d`);
      const inspTitle = innerCardW >= 78
        ? `${C.white}◈ ${BOLD}WORKER INSPECTOR — ${sw.name}`
        : `${C.white}◈ ${BOLD}INSPECTOR — ${truncPlain(sw.name, 22)}`;
      if (swRunning && cellLen(inspTitle) + 1 + cellLen(inspHdrRight) <= cardInnerW) {
        const inspHdrY = startRow + rows.length + 1;
        const stopX2 = colOffset + W - 4 - cellLen(` (${selWIdx + 1}/${workers.length})`);
        const stopX1 = stopX2 - cellLen(stopBtnPlain) + 1;
        localHits.push({ row: inspHdrY, x1: stopX1, x2: stopX2, action: () => stopWorkerAction(lead, sw), label: 'StopWorker' });
      }
      rows.push(...renderCard(W, inspTitle, inspHdrRight, inspRows, 2, C.borderHi));
      if (H - rows.length >= 7) rows.push(padCell('', W, C.bgMain));
    }
  }

  // All-Leads Overview Table (only rendered when enough height remains for an intact bottom border!)
  const remForSum = H - rows.length;
  if (remForSum >= 5) {
    const compactSum = innerCardW < 84;
    const maxSumRows = Math.max(1, remForSum - 4);
    const sumLeads = leads.slice(0, maxSumRows);
    // Name and branch columns are as wide as their longest entry, within the room the fixed columns leave; the
    // name is cut last. A lead with nothing saved reads "0 tok" (the minus marks tokens saved).
    const sumTokOf = (l) => (getLeadTokensUsed(l) > 0 ? fmtTokenCount(getLeadTokensUsed(l)) : (Number(l.tokensSavedK) > 0 ? `-${l.tokensSavedK}K tok` : '0 tok'));
    const sumAskOf = (l) => {
      const asksN = (l.asks || []).filter((a) => !a.resolved).length;
      return asksN ? (compactSum ? ` ${C.amber}▲${asksN}` : `  ${C.amber}▲ ${asksN} ask`) : '';
    };
    const sumProvW = Math.max(4, ...sumLeads.map((l) => cellLen(resolveLeadProviderInfo(l).short)));
    const sumTokW = compactSum ? 0 : Math.max(0, ...sumLeads.map((l) => cellLen(sumTokOf(l))));
    const sumAskW = Math.max(0, ...sumLeads.map((l) => cellLen(sumAskOf(l))));
    const sumRoom = Math.max(16, cardInnerW - (2 + sumProvW + 2 + 2 + 2 + (compactSum ? 3 + 2 + 4 : 10 + 2 + 12 + 2 + sumTokW) + sumAskW));
    const sumNameNeed = Math.max(8, ...sumLeads.map((l) => cellLen(String(l.name ?? ''))));
    const sumBrNeed = Math.max(4, ...sumLeads.map((l) => cellLen(String(l.branch ?? ''))));
    const sumNameW = Math.min(sumNameNeed, sumRoom - 8);
    const sumBrW = Math.min(sumBrNeed, sumRoom - sumNameW);
    const sumRows = sumLeads.map((l) => {
      const p = resolveLeadProviderInfo(l);
      const isFocusedLead = l.id === lead?.id;
      const wN = (l.workers || []).length;
      const ptr = isFocusedLead ? `${C.white}${BOLD}▸ ` : '  ';
      const head = `${ptr}${PROV_COLOR[l.provider] || C.white}${BOLD}${padPlain(p.short, sumProvW)}${RST}${C.bgCard}  ${isFocusedLead ? C.white : RD.text}${padPlain(truncPlain(l.name, sumNameW), sumNameW)}  ${RD.sub}${padPlain(truncPlain(l.branch, sumBrW), sumBrW)}  `;
      if (compactSum) {
        return `${head}${RD.sub}${String(wN).padStart(2)}w  ${RD.sub}${String(l.offloadPct ?? 0).padStart(3)}%${sumAskOf(l)}`;
      }
      const wLbl = wN === 1 ? 'worker ' : 'workers';
      return `${head}${RD.sub}${String(wN).padStart(2)} ${wLbl}  ${RD.sub}${String(l.offloadPct ?? 0).padStart(3)}% offload  ${C.white}${sumTokOf(l).padStart(sumTokW)}${sumAskOf(l)}`;
    });
    const sumTitle = innerCardW >= 80
      ? `${C.white}● ${BOLD}ALL INDIVIDUAL LEADS — CROSS-LANE FLEET SUMMARY`
      : `${C.white}● ${BOLD}ALL LEADS — FLEET SUMMARY`;
    rows.push(...renderCard(W, sumTitle, `${RD.sub}Direct Mode`, sumRows));
  }

  while (rows.length < H) rows.push(padCell('', W, C.bgMain));
  return { lines: rows.slice(0, H), localHits };
}

function renderDiffsView(W, H, startRow, colOffset) {
  const lead = activeLead();
  const diffs = lead?.diffs || [];
  const rows = [padCell('', W, C.bgMain)];
  const localHits = [];

  const diffCardInnerW = Math.max(28, W - 4) - 4;
  if (!lead) {
    const spawnPlain = ' + New (Alt+N) ';
    const spawnBtn = `${C.bgPrimary}${C.inkDark}${BOLD}${spawnPlain}${RST}`;
    const emptyTitle = `${C.cyan}● ${RD.text}${BOLD}WORKTREE DIFFS — No active leads`;
    const showBtn = cellLen(emptyTitle) + 1 + cellLen(spawnPlain) <= diffCardInnerW;
    if (showBtn) {
      const hdrY = startRow + rows.length + 1;
      const rightEnd = colOffset + W - 4;
      localHits.push({ row: hdrY, x1: rightEnd - cellLen(spawnPlain) + 1, x2: rightEnd, action: () => openSpawnModal(), label: 'SpawnEmptyLead' });
    }
    rows.push(...renderCard(W, emptyTitle, showBtn ? spawnBtn : `${RD.sub}Alt+N`, [
      `${C.white}${truncPlain('No active leads · Press Alt+N or /new to spawn a lead.', diffCardInnerW)}`,
      `${RD.muted}Keys: ${C.white}Alt+N${RD.muted} Spawn lead · ${C.white}Ctrl+P${RD.muted} Palette · ${C.white}F1${RD.muted} Help`,
    ]));
  } else if (!diffs.length) {
    rows.push(...renderCard(W, `${C.cyan}● ${RD.text}${BOLD}WORKTREE DIFFS — ${lead.name || 'Lead'}`, `${RD.sub}${lead.branch || 'main'}`, [
      `${RD.sub}${truncPlain(`Clean worktree — no uncommitted changes on ${lead.branch || 'main'}.`, diffCardInnerW)}`,
      `${RD.muted}Keys: ${C.white}w${RD.muted} Worktree · ${C.white}p${RD.muted} Stage PR · ${C.white}Alt+[/]${RD.muted} Switch lead`,
    ]));
  } else {
    // Horizontal clickable file selector strip. Pills show whole; when they do not all fit, the strip shows the
    // pills around the open file and marks files off either edge with ‹ ›.
    const tabRowY = startRow + rows.length + 3;
    const cardMaxX = colOffset + W - 4;
    const filePills = diffs.map((d, idx) => {
      const sel = idx === ui.selectedDiffIdx;
      const base = d.file.split('/').pop();
      const plain = ` [${idx + 1}] ${base} +${d.added} -${d.removed} `;
      const pill = sel
        ? `${C.bgCyan}${C.white}${BOLD} [${idx + 1}] ${base} ${C.mintBr}+${d.added} ${C.rose}-${d.removed} ${RST}`
        : `${C.bgPillLo}${RD.sub} [${idx + 1}] ${base} ${C.mint}+${d.added} ${C.rose}-${d.removed} ${RST}`;
      return { idx, pw: cellLen(plain), pill };
    });
    const stripW = (l, h) => filePills.slice(l, h + 1).reduce((acc, f) => acc + f.pw + 1, 0) - 1
      + (l > 0 ? 2 : 0) + (h < filePills.length - 1 ? 2 : 0);
    let stripLo = 0;
    let stripHi = filePills.length - 1;
    if (stripW(stripLo, stripHi) > diffCardInnerW) {
      stripLo = stripHi = Math.max(0, Math.min(filePills.length - 1, ui.selectedDiffIdx));
      for (;;) {
        if (stripHi + 1 < filePills.length && stripW(stripLo, stripHi + 1) <= diffCardInnerW) { stripHi += 1; continue; }
        if (stripLo > 0 && stripW(stripLo - 1, stripHi) <= diffCardInnerW) { stripLo -= 1; continue; }
        break;
      }
    }
    let tabStr = stripLo > 0 ? `${RD.muted}‹ ` : '';
    let txCol = colOffset + 5 + (stripLo > 0 ? 2 : 0);
    for (const f of filePills.slice(stripLo, stripHi + 1)) {
      if (txCol + f.pw - 1 <= cardMaxX) {
        localHits.push({ row: tabRowY, x1: txCol, x2: txCol + f.pw - 1, action: () => { ui.selectedDiffIdx = f.idx; ui.scrollOffset = 0; scheduleRender(); }, label: `DiffFile:${f.idx}` });
      }
      tabStr += `${f.pill}${C.bgCard} `;
      txCol += f.pw + 1;
    }
    if (stripHi < filePills.length - 1) tabStr += `${RD.muted}›`;

    const compactDiffHdr = W < 92;
    const prPlain = lead.prStatus
      ? (compactDiffHdr ? ' ✓ Staged ' : ` ✓ Staged (${truncPlain(lead.branch || 'branch', 14)}) `)
      : (compactDiffHdr ? ' Stage PR (p) ' : ' Stage & Prepare PR (/pr) ');
    const prBadge = lead.prStatus
      ? `${C.bgLit}${C.white}${BOLD}${prPlain}${RST}`
      : `${C.bgPrimary}${C.inkDark}${BOLD}${prPlain}${RST}`;
    const diffTitle = compactDiffHdr
      ? `${C.white}● ${BOLD}DIFFS (${diffs.length}) — ${truncPlain(lead.branch || 'main', 22)}`
      : `${C.white}● ${BOLD}WORKTREE DIFFS (${diffs.length} files) — ${lead.branch}`;
    if (!lead.prStatus && cellLen(diffTitle) + 1 + cellLen(prPlain) <= diffCardInnerW) {
      const hdrY = startRow + rows.length + 1;
      const rightEnd = colOffset + W - 4;
      localHits.push({ row: hdrY, x1: rightEnd - cellLen(prPlain) + 1, x2: rightEnd, action: () => stagePrAction(), label: 'StagePR' });
    }

    const wsBudget = Math.max(10, W - 70);
    const diffHints = W >= 96
      ? `${C.white}↑/↓${RD.muted} File · ${C.white}y${RD.muted} Copy diff · ${C.white}w${RD.muted} Worktree · ${C.white}p${RD.muted} Stage PR · ${RD.sub}${truncPlain(lead.workspace || '', wsBudget)}`
      : [`${C.white}↑/↓${RD.muted} File · ${C.white}y${RD.muted} Copy diff · ${C.white}w${RD.muted} Worktree · ${C.white}p${RD.muted} PR`]
        .map((hints) => (cellLen(hints) <= Math.max(28, W - 4) - 4 ? hints : joinFitting(
          [`${C.white}↑/↓${RD.muted} File`, `${C.white}y${RD.muted} Copy diff`, `${C.white}w${RD.muted} Worktree`, `${C.white}p${RD.muted} PR`],
          `${RD.muted} · `, Math.max(28, W - 4) - 4)))[0];
    rows.push(...renderCard(W, diffTitle, prBadge, [
      tabStr,
      diffHints,
    ]));
    rows.push(padCell('', W, C.bgMain));

    const activeDiff = diffs[Math.min(ui.selectedDiffIdx, diffs.length - 1)];
    const diffLang = langFromPath(activeDiff.file);
    const diffInnerW = Math.max(24, W - 8);
    // A code line wider than the card ends with … so it is clear the line goes on.
    const diffRow = (ansi, bg) => padCell(fitRowEllipsis(ansi, diffInnerW), diffInnerW, bg);
    let oldLn = 1;
    let newLn = 1;
    const allHunkRows = String(activeDiff.hunk || '').split('\n').map((hl) => {
      const hm = hl.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hm) {
        oldLn = Number(hm[1]);
        newLn = Number(hm[2]);
        return diffRow(`${C.bgCardTop}${RD.muted}   … │   … │ ${C.cyan}${BOLD}${hl}`, C.bgCardTop);
      }
      if (hl.startsWith('+')) {
        const hi = tokenizeCodeLine(hl.slice(1).replace(/\t/g, '  '), diffLang, C.bgDiffAdd);
        const line = diffRow(`${C.bgDiffAdd}${RD.muted}     │${C.mint}${String(newLn).padStart(4)} │ ${C.mintBr}${BOLD}+${RST}${hi}`, C.bgDiffAdd);
        newLn += 1;
        return line;
      }
      if (hl.startsWith('-')) {
        const hi = tokenizeCodeLine(hl.slice(1).replace(/\t/g, '  '), diffLang, C.bgDiffDel);
        const line = diffRow(`${C.bgDiffDel}${C.rose}${String(oldLn).padStart(4)} │${RD.muted}     │ ${C.rose}${BOLD}-${RST}${hi}`, C.bgDiffDel);
        oldLn += 1;
        return line;
      }
      const hi = tokenizeCodeLine(hl.replace(/\t/g, '  '), diffLang, C.bgCard);
      const line = diffRow(`${C.bgCard}${RD.muted}${String(oldLn).padStart(4)} │${String(newLn).padStart(4)} │ ${hi}`, C.bgCard);
      oldLn += 1;
      newLn += 1;
      return line;
    });
    // Guarantee the diff card's crisp bottom border always fits cleanly inside H
    const maxHunkRows = Math.max(3, H - rows.length - 4);
    const maxDiffScroll = Math.max(0, allHunkRows.length - maxHunkRows);
    const diffStart = Math.max(0, Math.min(maxDiffScroll, ui.scrollOffset));
    const visibleHunks = allHunkRows.slice(diffStart, diffStart + maxHunkRows);
    const moreHint = maxDiffScroll > 0 ? ` ${RD.muted}· PgUp/Dn (${diffStart + 1}-${Math.min(allHunkRows.length, diffStart + maxHunkRows)}/${allHunkRows.length})` : '';
    rows.push(...renderCard(W, `${C.cyan}● ${C.white}${BOLD}${activeDiff.file}`, `${C.mint}+${activeDiff.added} ${C.rose}-${activeDiff.removed} · ${RD.sub}${activeDiff.status}${moreHint}`, visibleHunks));
  }
  while (rows.length < H) rows.push(padCell('', W, C.bgMain));
  return { lines: rows.slice(0, H), localHits };
}

function fmtTxBandCompact(u, compact = false) {
  const tSleep = Number(u.t_sleep ?? Math.max(0.02, (u.t_wake ?? 0.6) - 0.08)).toFixed(2);
  const tWake = Number(u.t_wake ?? 0.6).toFixed(2);
  const esc = Number(u.d_escalate) > 0 ? ` e+${Number(u.d_escalate).toFixed(2)}` : '';
  const wr = `${String(u.wakeRatePct ?? 0).padStart(2)}%`;
  return compact ? `[${tSleep}..${tWake}]${esc || ` ${wr}`}` : `[${tSleep}..${tWake}]${esc ? esc : ` · ${wr}`}`;
}

function renderOffloadView(W, H, startRow, colOffset) {
  const st = ui.server || {};
  const pol = st.offloadPolicy || {};
  const m = pol.metrics || {};
  const tx = st.activationLayer || {};
  const actUnits = tx.units || [];
  const honest = isHonestLiveState(st);
  const eng = getHonestEngineSummary(st);
  const preview = st.execMode === 'preview';
  // Omit leading blank row when H <= 34 so all 3 cards + all 8 LCB rows + borders fit cleanly in bodyH=33
  const rows = H > 34 ? [padCell('', W, C.bgMain)] : [];
  const localHits = [];
  const cardInnerW = Math.max(28, W - 4) - 4;

  // Card 1: First-Class TECI Function t(x) Activation Layer (Collective White Lit + Readable RD.*)
  const txCtrlRowY = startRow + rows.length + 3;
  const cardMaxX = colOffset + W - 4;
  const compactPreset = cardInnerW < 76;
  const isHighRisk = tx.riskContext === 'high-stakes';
  const riskPlain = isHighRisk
    ? (cardInnerW >= 96 ? ' ▲ Risk: High-Stakes (Fail-Closed) ' : ' ▲ High-Stakes ')
    : (compactPreset ? ' ◎ Standard ' : ' ◎ Risk: Standard ');
  const presetLbl = (pr) => (compactPreset
    ? (pr.id === 'saver' ? 'Saver' : (pr.id === 'auto' ? 'Auto' : 'Frontier'))
    : pr.label);
  const presetPlain = (pr) => ((tx.preset || 'auto') === pr.id ? ` ● ${presetLbl(pr)} ` : ` ${presetLbl(pr)} `);
  const presetPillsW = TX_PRESETS.reduce((acc, pr) => acc + cellLen(presetPlain(pr)) + 1, 0);
  // The row sheds its label and divider before a pill is cut. On the narrowest card it shows the preset in use and
  // the risk setting, with the keys that change them.
  const presetTier = 8 + presetPillsW + 2 + cellLen(riskPlain) <= cardInnerW ? 'full'
    : (presetPillsW + cellLen(riskPlain) <= cardInnerW ? 'pills' : 'active');
  let ctrlStr = presetTier === 'full' ? `${RD.sub}Preset: ` : '';
  let cx = colOffset + 5 + (presetTier === 'full' ? 8 : 0);
  for (const pr of TX_PRESETS) {
    const act = (tx.preset || 'auto') === pr.id;
    if (presetTier === 'active' && !act) continue;
    const plain = presetPlain(pr);
    const pw = cellLen(plain);
    const styled = act ? `${C.bgLit}${C.white}${BOLD}${plain}${RST}` : `${C.bgPillLo}${RD.muted}${plain}${RST}`;
    if (cx + pw - 1 <= cardMaxX) {
      localHits.push({ row: txCtrlRowY, x1: cx, x2: cx + pw - 1, action: () => setTxPreset(pr.id), label: `TxPreset:${pr.id}` });
    }
    ctrlStr += `${styled}${C.bgCard} `;
    cx += pw + 1;
  }
  const riskStyled = isHighRisk ? `${C.bgAmber}${C.amber}${BOLD}${riskPlain}${RST}` : `${C.bgLit}${C.white}${BOLD}${riskPlain}${RST}`;
  if (presetTier === 'full') {
    ctrlStr += `${RD.dim}│ `;
    cx += 2;
  }
  if (cx + cellLen(riskPlain) - 1 <= cardMaxX) {
    localHits.push({ row: txCtrlRowY, x1: cx, x2: cx + cellLen(riskPlain) - 1, action: () => toggleTxRisk(), label: 'ToggleTxRisk' });
  }
  ctrlStr += riskStyled;
  if (presetTier === 'active' && cellLen(ctrlStr) + 9 <= cardInnerW) ctrlStr += `${C.bgCard}  ${RD.dim}Alt+T/R`;

  const showBand = cardInnerW >= 82;
  const bandTierW = cardInnerW >= 104 ? 22 : (cardInnerW >= 82 ? 17 : 0);
  const bandW = showBand ? Math.min(bandTierW, Math.max(12, ...actUnits.map((u) => cellLen(fmtTxBandCompact(u, bandTierW < 20))))) : 0;
  const savedW = 7;
  // Unit names come before bar width: the bar gives up cells (down to 8, or 6 on a narrow card) until the longest
  // name shows whole, and the row always fits the card so the saved figure is never cut.
  const unitNameNeed = Math.min(30, Math.max(12, ...actUnits.map((u) => cellLen(String(u.name ?? '')))));
  // On a narrow card the a/t figures are left out before a name drops under 12 cells or a saved figure is cut; the
  // bar still shows both.
  const showCmp = cardInnerW - (7 + 1 + 1 + 1 + 15 + 1 + savedW) - 6 >= 12;
  const fixedUnitBase = 7 + 1 + 1 + (showCmp ? 1 + 15 : 0) + (showBand ? 2 + bandW : 0) + 1 + savedW;
  const barW = Math.max(cardInnerW >= 72 ? 8 : 6, Math.min(cardInnerW >= 96 ? 18 : (cardInnerW >= 72 ? 14 : 10), cardInnerW - fixedUnitBase - unitNameNeed));
  const nameW = Math.max(8, Math.min(30, cardInnerW - fixedUnitBase - barW));
  // Cells left over on a wide card go before the saved figure, so it sits flush with the card's right edge.
  const savedPadW = savedW + Math.max(0, cardInnerW - fixedUnitBase - barW - nameW);
  const fmtSavedK = (raw) => {
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) return '0K';
    if (v >= 1000) return `-${(v / 1000).toFixed(1)}M`;
    if (v >= 100) return `-${Math.round(v)}K`;
    return `-${Number(v.toFixed(1))}K`;
  };
  const includeTxLegend = !(actUnits.length > 6 && H <= 34) && H >= 20;
  // The legend uses its long wording only when all of it fits; otherwise the short wording, cut at a whole part.
  const txLegendLong = `${RD.muted}${honest ? 'Local t(x) wake/sleep hysteresis' : 'API-driven wake/sleep activation gate'} · ${C.amber}┃${RD.muted} = wake threshold · ${RD.sub}░${RD.muted} = hysteresis band [t_sleep, t_u]`;
  const txLegendText = cellLen(txLegendLong) <= cardInnerW
    ? txLegendLong
    : [
        `${RD.muted}Wake/sleep gate · ${C.amber}┃${RD.muted} wake · ${RD.sub}░${RD.muted} hysteresis [t_sleep, t_u]`,
        `${RD.muted}Wake/sleep gate · ${C.amber}┃${RD.muted} wake · ${RD.sub}░${RD.muted} hysteresis`,
      ].find((legend) => cellLen(legend) <= cardInnerW) || `${RD.muted}${joinFitting([`${C.amber}┃${RD.muted} wake`, `${RD.sub}░${RD.muted} hysteresis`], ' · ', cardInnerW)}`;
  const actUnitRows = actUnits.length > 0
    ? actUnits.map((u) => {
        const awake = u.state === 'AWAKE';
        const stPill = awake ? `${C.bgLit}${C.white}${BOLD} AWAKE ${RST}` : `${C.bgPillLo}${RD.muted} SLEEP ${RST}`;
        const bar = txNeedleBar(u.a_u, u.t_wake, u.t_sleep, barW, awake);
        const cmp = awake
          ? `${C.white}a=${u.a_u.toFixed(2)} ${RD.sub}> t=${u.t_wake.toFixed(2)}`
          : `${RD.muted}a=${u.a_u.toFixed(2)} ${RD.dim}≤ t=${u.t_wake.toFixed(2)}`;
        const bandCol = showBand ? `  ${RD.muted}${truncPlain(fmtTxBandCompact(u, bandTierW < 20), bandW).padEnd(bandW)}` : '';
        const savedTxt = fmtSavedK(u.sleepSavedK).padStart(savedPadW);
        return `${stPill}${C.bgCard} ${RD.text}${padPlain(truncPlain(u.name, nameW), nameW)} ${bar}${C.bgCard}${showCmp ? ` ${cmp}` : ''}${bandCol} ${C.white}${savedTxt}`;
      })
    : [`${RD.muted}${truncPlain('No t(x) activation units loaded yet · Alt+T cycles preset.', cardInnerW)}`];
  const actRows = [
    ctrlStr,
    ...(includeTxLegend ? [txLegendText] : []),
    ...actUnitRows,
  ];
  const awakeCnt = actUnits.filter((u) => u.state === 'AWAKE').length;
  const sleepCnt = actUnits.length - awakeCnt;
  const totalSleepK = actUnits.reduce((acc, u) => acc + (u.sleepSavedK || 0), 0);
  const txCardTitle = cardInnerW >= 80
    ? `${C.white}✦ ${BOLD}t(x) — AUTOMATIC WAKE / SLEEP THRESHOLDS`
    : `${C.white}✦ ${BOLD}t(x) — WAKE / SLEEP`;
  const txCardRight = cardInnerW >= 74
    ? `${C.white}${awakeCnt} AWAKE ${RD.dim}· ${RD.sub}${sleepCnt} SLEEP ${RD.dim}· ${C.white}${fmtSavedK(totalSleepK)} saved ${RD.dim}· Alt+T/R`
    : `${C.white}${awakeCnt} AWAKE ${RD.dim}· ${RD.sub}${sleepCnt} SLEEP ${RD.dim}· Alt+T/R`;
  rows.push(...renderCard(W, txCardTitle, txCardRight, actRows, 2, C.borderHi));
  if (!(actUnits.length > 6 && H <= 33) && H >= 20) rows.push(padCell('', W, C.bgMain));

  // Card 2: TECI Cost-Reducer / Live Engine (fits cleanly even at 80x24!)
  const tightPol = cardInnerW < 84;
  const polGap = tightPol ? 1 : 2;
  const remForEng = H - rows.length;
  const polRowY = startRow + rows.length + 3;
  let px = colOffset + 5 + 9;
  const modePillParts = (preview ? [] : OFFLOAD_MODES).map((om) => {
    const act = (om.id === 'on') === teciApiOn(st);
    const lbl = om.id === 'on' ? 'TECI ON' : 'TECI OFF';
    const plain = act ? ` ● ${lbl} ` : ` ${lbl} `;
    const pw = cellLen(plain);
    if (remForEng >= 5 && px + pw - 1 <= cardMaxX) {
      localHits.push({ row: polRowY, x1: px, x2: px + pw - 1, action: () => setOffloadMode(om.id), label: `OffloadMode:${om.id}` });
    }
    px += pw + polGap;
    return act ? `${C.bgLit}${C.white}${BOLD}${plain}${RST}` : `${C.bgPillLo}${RD.muted}${plain}${RST}`;
  });
  const modePills = modePillParts.join(' '.repeat(polGap));
  const apiTag = !preview && eng.localGpuLive
    ? `${C.bgLocal}${C.local}${BOLD} ● Local GPU ${RST}`
    : (eng.tone === 'amber'
        ? `${C.bgAmber}${C.amber}${BOLD} ○ ${eng.shortLabel} ${RST}`
        : `${C.bgLit}${C.white} ${eng.tone === 'sub' ? '◎' : '●'} ${eng.modeLabel} ${RST}`);

  let engLine;
  let savingsLine;
  if (honest) {
    const cliTotal = Math.max(
      (Number(st.savings?.cliTokensIn) || 0) + (Number(st.savings?.cliTokensOut) || 0),
      Number(m.frontierTokensTotal) || 0,
      (Number(m.cliTokensIn) || 0) + (Number(m.cliTokensOut) || 0),
    );
    const urlShort = truncPlain(eng.teciApiUrl.replace(/^https?:\/\//, ''), 32);
    const assistPart = (Number(m.assistCalls) || 0) > 0 ? ` · ${m.assistCalls} assist` : '';
    const wfSubN = Number(m.todayWorkflowSubtasksOffloaded ?? m.workflowSubtasksOffloaded) || 0;
    const wfPart = wfSubN > 0 ? ` · ${wfSubN} wf` : '';
    const digSavedTok = Number(m.todayContextDigestTokensSaved ?? m.contextDigestTokensSaved) || 0;
    const digPart = digSavedTok > 0 ? ` · digest -${fmtTokenCount(digSavedTok)}` : '';
    const hitsPart = (m.liveTeciHits || m.fallbackCalls)
      ? ` ${RD.dim}· ${RD.sub}${m.liveTeciHits ?? 0} hits${assistPart}${wfPart}${digPart}${(m.fallbackCalls ?? 0) > 0 ? ` / ${C.amber}${m.fallbackCalls} fallback` : ''}`
      : '';
    const effTeciN = displayedTeciSize(targetLeadForComposer());
    const savedTeciN = savedTeciNodesPref(st);
    const activeTeciN = Number(st.teciNodesActive || 0);
    const teciNPart = teciApiOn(st)
      ? ` · ${C.cyan}${BOLD}${effTeciN}n max${RST}${C.bgCard}${activeTeciN > 0 ? ` (${activeTeciN} busy)` : ''}`
      : ` · ${RD.muted}0n (API off · saved ${savedTeciN}n)${RST}${C.bgCard}`;
    const routeNameLong = preview ? 'Local Preview (simulation)' : (hostedWorkerEnabled(st) ? `Hosted TECI API (${urlShort})` : 'Direct CLIs');
    const routeNameShort = preview ? 'Local Preview' : (hostedWorkerEnabled(st) ? 'Hosted TECI API' : 'Direct CLIs');
    const routeName = cellLen(routeNameLong) <= cardInnerW - 9 ? routeNameLong : routeNameShort;
    const teciNShort = teciApiOn(st)
      ? ` · ${C.cyan}${BOLD}${effTeciN}n max${RST}${C.bgCard}`
      : ` · ${RD.muted}0n (API off)${RST}${C.bgCard}`;
    // The longest form that fits: every fact, then without the hit counts, then the short node figure.
    const routeRoom = cardInnerW - 9 - cellLen(routeName);
    const routeTail = [`${teciNPart}${hitsPart}`, teciNPart, teciNShort].find((tail) => cellLen(tail) <= routeRoom) ?? '';
    engLine = `${RD.sub}Route:   ${C.white}${BOLD}${routeName}${RST}${C.bgCard}${routeTail}`;
    const realSaved = Number(m.dollarsSavedToday ?? m.savedUsd ?? 0);
    const showToday = typeof m.todayQuotaSavedPct === 'number';
    const shownPct = showToday ? m.todayQuotaSavedPct : (Number(m.quotaSavedPct ?? m.offloadPct) || 0);
    const shownOff = typeof m.todayOffloadedContracts === 'number' ? m.todayOffloadedContracts : (m.offloadedContracts ?? 0);
    const shownTot = typeof m.todayTotalContracts === 'number' ? m.todayTotalContracts : (m.totalContracts ?? 0);
    const multStr = fmtQuotaMult(showToday && typeof m.todayQuotaMultiplierX === 'number' ? m.todayQuotaMultiplierX : m.quotaMultiplierX);
    const tokSavedStr = (showToday && typeof m.todayTeciTokens === 'number')
      ? (m.todayTeciTokens > 0 ? fmtTokenCount(m.todayTeciTokens) : '0 tok')
      : fmtSavedTokens(m);
    const usageSuffix = realSaved > 0
      ? `· ${C.white}${fmtSavedUsd(realSaved)} today (${tokSavedStr})${RD.sub} · ${multStr} · ${shownOff}/${shownTot} calls`
      : (cliTotal > 0 ? `· ${C.white}${fmtTokenCount(cliTotal)} CLI${RD.sub} · $0.00 today` : `· ${RD.sub}$0.00 today · ${tokSavedStr}`);
    savingsLine = `${RD.sub}Saved:   ${meterBar(shownPct / 100, cardInnerW >= 96 ? 18 : 10, C.white)}${C.bgCard}  ${C.white}${BOLD}${shownPct}%${cardInnerW >= 78 ? ' quota saved' : ''}${RST}${C.bgCard} ${usageSuffix}`;
    if (cellLen(savingsLine) > cardInnerW) {
      // Narrow card: the meter gives up cells first (down to 4), then the facts stop at a whole one.
      const savedFacts = realSaved > 0
        ? [`${C.white}${fmtSavedUsd(realSaved)} today (${tokSavedStr})`, `${RD.sub}${multStr}`, `${RD.sub}${shownOff}/${shownTot} calls`]
        : (cliTotal > 0 ? [`${C.white}${fmtTokenCount(cliTotal)} CLI`, `${RD.sub}$0.00 today`] : [`${RD.sub}$0.00 today`, `${RD.sub}${tokSavedStr}`]);
      const savedLead = 9 + 2 + cellLen(`${shownPct}%`) + 3;
      const savedMeterW = Math.max(4, Math.min(10, cardInnerW - savedLead - cellLen(savedFacts.join(' · '))));
      savingsLine = `${RD.sub}Saved:   ${meterBar(shownPct / 100, savedMeterW, C.white)}${C.bgCard}  ${C.white}${BOLD}${shownPct}%${RST}${C.bgCard} ${RD.sub}· ${joinFitting(savedFacts, `${RD.sub} · `, cardInnerW - savedLead - savedMeterW)}`;
    }
  } else {
    const hasKv = m.kvSpeedupX != null && Number(m.kvSpeedupX) > 0;
    const urlShort = truncPlain(eng.teciApiUrl.replace(/^https?:\/\//, ''), 32);
    if (hasKv) {
      engLine = cardInnerW >= 96
        ? `${RD.sub}Engine:  ${C.white}${BOLD}TECI (${m.activeParamsB ?? 0.35}B active)${RST}${C.bgCard} · ${C.white}${BOLD}${m.kvSpeedupX}x shared-KV${RST}${C.bgCard}${m.avgTreeSavingsX != null ? ` · ${C.white}${m.avgTreeSavingsX}x tree` : ''}`
        : `${RD.sub}Engine:  ${C.white}${BOLD}TECI (${m.activeParamsB ?? 0.35}B)${RST}${C.bgCard} · ${C.white}${BOLD}${m.kvSpeedupX}x KV${RST}${C.bgCard}${m.avgTreeSavingsX != null ? ` · ${C.white}${m.avgTreeSavingsX}x tree` : ''}`;
    } else {
      const hitsTxt = `${m.liveTeciHits ?? 0} hits${(m.fallbackCalls ?? 0) > 0 ? ` · ${C.amber}${m.fallbackCalls} fallback` : ''}`;
      engLine = `${RD.sub}Route:   ${C.white}${BOLD}${eng.teciApiEnabled ? `Hosted TECI (${urlShort})` : 'Direct CLIs (TECI Off)'}${RST}${C.bgCard} ${RD.dim}· ${RD.sub}${fmtSavedTokens(m)} saved · ${hitsTxt}`;
    }
    const offPct = Number(m.offloadPct ?? 0) || 0;
    const savBarW = cardInnerW >= 96 ? 20 : (cardInnerW >= 74 ? 12 : 8);
    savingsLine = `${RD.sub}Savings: ${meterBar(offPct / 100, savBarW, C.white)}${C.bgCard}  ${C.white}${BOLD}${offPct}%${cardInnerW >= 78 ? ' offloaded' : ''}${RST}${C.bgCard} ${RD.sub}(${m.offloadedContracts ?? 0}/${m.totalContracts ?? 0}) · ${C.white}${fmtSavedUsd(m.dollarsSavedToday ?? 0)}${cardInnerW >= 78 ? ' today' : ''} · ${RD.sub}${fmtQuotaMult(m.quotaMultiplierX)}`;
  }

  const hubFleetCap = currentHubFleetCap(st);
  const effCapN = displayedTeciSize(targetLeadForComposer());
  const teciCapOn = teciApiOn(st);
  const fCapVal = formatFleetCapPill(hubFleetCap);
  const fCapPlain = ` − ${fCapVal} + `;
  const nCapPlain = teciCapOn ? ` − ${effCapN}n + ` : ' 0n (off) ';
  const capsRowY = startRow + rows.length + 6;
  const fLabel = tightPol ? 'Fleet: ' : 'Fleet f: ';
  const nLabel = tightPol ? ' TECI n: ' : '  TECI cap n: ';
  let capsLine = `${RD.sub}Caps:    ${RD.muted}${fLabel}${C.bgPill}${C.white}${BOLD}${fCapPlain}${RST}${C.bgCard}${RD.muted}${nLabel}${teciCapOn ? `${C.bgPill}${C.white}${BOLD}` : `${C.bgPillLo}${RD.muted}`}${nCapPlain}${RST}${C.bgCard}`;
  const capsExtra = cardInnerW >= 94 ? ` ${RD.dim}· TECI depth uses Effort (low/med/high)` : '';
  if (cellLen(capsLine) + cellLen(capsExtra) <= cardInnerW) capsLine += capsExtra;
  if (remForEng >= 8) {
    const fx0 = colOffset + 5 + 9 + cellLen(fLabel);
    if (fx0 + cellLen(fCapPlain) - 1 <= cardMaxX) {
      localHits.push({ row: capsRowY, x1: fx0, x2: fx0 + 2, action: () => void stepOffloadFleetCap(-1), label: 'FleetCap-' });
      localHits.push({ row: capsRowY, x1: fx0 + 3, x2: fx0 + cellLen(fCapPlain) - 1, action: () => void stepOffloadFleetCap(1), label: 'FleetCap+' });
    }
    const nx0 = fx0 + cellLen(fCapPlain) + cellLen(nLabel);
    if (nx0 + cellLen(nCapPlain) - 1 <= cardMaxX) {
      if (teciCapOn) {
        localHits.push({ row: capsRowY, x1: nx0, x2: nx0 + 2, action: () => stepTeciSize(-1), label: 'Agents-' });
        localHits.push({ row: capsRowY, x1: nx0 + 3, x2: nx0 + cellLen(nCapPlain) - 1, action: () => stepTeciSize(1), label: 'Agents+' });
      } else {
        localHits.push({ row: capsRowY, x1: nx0, x2: nx0 + cellLen(nCapPlain) - 1, action: () => { ui.modal = 'offload'; ui.modalIdx = offloadModalIdx(); scheduleRender(); }, label: 'OffloadSettings' });
      }
    }
  }

  const engTitle = cardInnerW >= 80
    ? `${C.white}◈ ${BOLD}ENGINE — QUOTA SAVER & OFFLOAD`
    : `${C.white}◈ ${BOLD}QUOTA SAVER & OFFLOAD`;
  const engHdrRight = tightPol ? apiTag : `${RD.sub}f Fleet cap · n TECI cap · Alt+O`;
  const polRow = preview ? `${RD.sub}Exec:    ${apiTag}` : tightPol ? `${RD.sub}Policy:  ${modePills}` : `${RD.sub}Policy:  ${modePills}  ${apiTag}`;
  if (remForEng >= 5) {
    const engBody = [polRow, engLine, savingsLine, ...(remForEng >= 8 ? [capsLine] : [])].slice(0, Math.max(1, remForEng - 4));
    rows.push(...renderCard(W, engTitle, engHdrRight, engBody));
  }
  if (!(actUnits.length > 6 && H <= 33) && H - rows.length >= 7) rows.push(padCell('', W, C.bgMain));

  // Card 3: Clopper-Pearson 95% LCB Placement Router (sized cleanly so bottom border NEVER chops!)
  const remForLcb = H - rows.length;
  if (remForLcb >= 5) {
    const maxTcRows = Math.max(1, remForLcb - 4);
    // The LCB and latency columns are as wide as their entries. On a narrow card the columns are left out from the
    // right (latency, sample count, then the bound) before the task label gets too short, so a row never ends
    // mid-figure.
    const tcShown = (pol.taskClasses || []).slice(0, maxTcRows);
    const tcLcbOf = (tc) => (tc.lcb95 != null ? `LCB95 ${tc.lcb95.toFixed(2)}` : (tc.status === 'local-default' ? 'Local CLI' : 'Frontier only'));
    const tcLatOf = (tc) => (tc.avgLatencyMs != null ? `${String(tc.avgLatencyMs).padStart(3)}ms` : 'user sub');
    const tcLcbW = Math.max(9, ...tcShown.map((tc) => tcLcbOf(tc).length));
    const tcLatW = Math.max(5, ...tcShown.map((tc) => tcLatOf(tc).length));
    const tcShowLcb = cardInnerW - (14 + 2 + 2 + tcLcbW) >= 8;
    const tcShowN = tcShowLcb && cardInnerW - (14 + 2 + 2 + tcLcbW) - 2 - 5 >= 14;
    const tcFixedW = 14 + 2 + (tcShowLcb ? 2 + tcLcbW : 0) + (tcShowN ? 2 + 5 : 0);
    const tcShowLat = tcShowN && cardInnerW - tcFixedW - 2 - tcLatW >= 14;
    const lblW = Math.max(8, Math.min(36, cardInnerW - tcFixedW - (tcShowLat ? 2 + tcLatW : 0)));
    const tcRows = tcShown.map((tc) => {
      const ok = tc.status === 'qualified';
      const localDef = tc.status === 'local-default';
      const badge = ok
        ? `${C.bgLit}${C.white} ${tc.route.padEnd(12)} ${RST}`
        : (localDef ? `${C.bgPill}${RD.sub} LOCAL-FIRST  ${RST}` : `${C.bgAmber}${C.amber} FAIL-CLOSED  ${RST}`);
      const lcbPlain = tcLcbOf(tc).padEnd(tcLcbW);
      const lcb = tc.lcb95 != null ? `${C.white}${lcbPlain}` : (localDef ? `${RD.sub}${lcbPlain}` : `${C.amber}${lcbPlain}`);
      return `${badge}${C.bgCard}  ${RD.text}${padPlain(truncPlain(tc.label, lblW), lblW)}${tcShowLcb ? `  ${lcb}` : ''}${tcShowN ? `  ${RD.sub}n=${String(tc.n).padStart(3)}` : ''}${tcShowLat ? `  ${RD.muted}${tcLatOf(tc)}` : ''}`;
    });
    if (tcRows.length === 0) {
      tcRows.push(`${RD.muted}${truncPlain('No placement task classes calibrated yet · fail-closed local CLIs active.', cardInnerW)}`);
    }
    const lcbTitle = cardInnerW >= 80
      ? `${C.white}● ${BOLD}CLOPPER-PEARSON 95% LCB PLACEMENT ROUTER`
      : `${C.white}● ${BOLD}95% LCB PLACEMENT ROUTER`;
    rows.push(...renderCard(W, lcbTitle, `${RD.sub}α = 0.05 · fail-closed`, tcRows));
  }

  while (rows.length < H) rows.push(padCell('', W, C.bgMain));
  return { lines: rows.slice(0, H), localHits };
}

function renderHeroNarrowMark(rows, W, H, logo, wordmark) {
  const centerLine = (styled) => {
    const pad = Math.max(0, Math.floor((W - cellLen(styled)) / 2));
    return padCell(`${' '.repeat(pad)}${styled}`, W, C.bgMain);
  };
  const roomy = H >= 30;
  if (H >= 24) rows.push(padCell('', W, C.bgMain));
  for (const ln of logo) {
    rows.push(centerLine(auroraText(ln)));
  }
  // With room to spare, the wordmark sits under the mark in the row the top spacer used.
  if (roomy) rows.push(centerLine(`${C.white}${BOLD}${wordmark}${RST}${C.bgMain}`));
}

function renderHeroView(W, H, startRow = 3, colOffset = 0) {
  const st = ui.server || {};
  const m = st.offloadPolicy?.metrics || {};
  const t = st.telemetry || {};
  const tx = st.activationLayer || {};
  const units = tx.units || [];
  const awakeCount = units.filter((u) => u.state === 'AWAKE').length;
  const rows = [];
  const localHits = [];

  const logo = [
    '████████╗███████╗',
    '╚══██╔══╝██╔════╝',
    '   ██║   █████╗  ',
    '   ██║   ██╔══╝  ',
    '   ██║   ███████╗',
    '   ╚═╝   ╚══════╝',
  ];
  const wordmark = 'H A R N E S S';

  // Responsive vertical budget: Braille Collective Field centerpiece + Dual Bento Glass Cards + Action Bar
  const compactH = H < 22;
  const cardBodyCount = compactH ? 4 : 6;
  const cardTotalH = cardBodyCount + 4;
  const showActionBar = H >= 20;
  const spacerRows = H >= 27 ? 2 : (H >= 22 ? 1 : 0);
  const fieldRows = Math.max(8, H - cardTotalH - spacerRows - (showActionBar ? 1 : 0));

  const bannerPlain = W >= 88
    ? 'OPEN MULTI-LEAD HARNESS  ·  MANY MINDS, ONE ANSWER  ·  TECI COLLECTIVE'
    : 'OPEN MULTI-LEAD HARNESS · MANY MINDS, ONE ANSWER';
  const bannerAnsi = W >= 88
    ? `${C.white}${BOLD}OPEN MULTI-LEAD HARNESS${RST}${C.bgMain}  ${C.dim}·${RST}${C.bgMain}  ${C.sub}MANY MINDS, ONE ANSWER${RST}${C.bgMain}  ${C.dim}·${RST}${C.bgMain}  ${C.white}TECI COLLECTIVE`
    : `${C.white}${BOLD}OPEN MULTI-LEAD HARNESS${RST}${C.bgMain} ${C.dim}·${RST}${C.bgMain} ${C.sub}MANY MINDS, ONE ANSWER`;

  const overlays = [];
  if (fieldRows >= 13) {
    const logoStart = Math.max(1, Math.floor((fieldRows - 9) / 2));
    logo.forEach((ln, idx) => {
      overlays.push({ row: logoStart + idx, plainW: cellLen(ln), ansi: `${C.white}${BOLD}${ln}${RST}` });
    });
    overlays.push({ row: logoStart + 6, plainW: wordmark.length, ansi: `${C.white}${BOLD}${wordmark}${RST}` });
    overlays.push({ row: logoStart + 8, plainW: cellLen(bannerPlain), ansi: bannerAnsi });
  } else if (fieldRows >= 10) {
    const logoStart = Math.max(1, Math.floor((fieldRows - 8) / 2));
    logo.forEach((ln, idx) => {
      overlays.push({ row: logoStart + idx, plainW: cellLen(ln), ansi: `${C.white}${BOLD}${ln}${RST}` });
    });
    overlays.push({ row: logoStart + 6, plainW: wordmark.length, ansi: `${C.white}${BOLD}${wordmark}${RST}` });
    overlays.push({ row: logoStart + 7, plainW: cellLen(bannerPlain), ansi: bannerAnsi });
  } else {
    const mid = Math.max(1, Math.floor(fieldRows / 2) - 1);
    const titlePlain = '◈ TEHarness  ·  H A R N E S S';
    overlays.push({ row: mid, plainW: cellLen(titlePlain), ansi: `${C.white}${BOLD}${titlePlain}${RST}` });
    overlays.push({ row: mid + 1, plainW: cellLen(bannerPlain), ansi: bannerAnsi });
  }

  if (W < 56) {
    renderHeroNarrowMark(rows, W, H, logo, wordmark);
  } else {
    const fieldLines = renderBrailleCollectiveField(W, fieldRows, ui.heroTimeMs, overlays, fieldRows >= 10);
    rows.push(...fieldLines);
  }
  if (spacerRows >= 1) rows.push(padCell('', W, C.bgMain));

  // Two side-by-side Collective Glass Cards (exact mind hues + white collective light)
  const margin = W >= 112 ? 3 : 2;
  const gap = 2;
  const halfW = Math.max(34, Math.floor((W - margin * 2 - gap) / 2));
  const cInnerW = Math.max(28, halfW - 4);
  const wideCards = cInnerW >= 48;

  const barW = wideCards ? 15 : (cInnerW >= 40 ? 10 : 7);
  const nameW = Math.max(10, Math.min(19, cInnerW - 11 - barW));
  const provRows = PROVIDER_ORDER.map((id) => {
    const p = st.providers?.[id];
    if (!p) return null;
    const col = PROV_COLOR[id] || C.white;
    // Unknown quota shows an empty track and a dash, never a made-up level or "null%".
    const q = p.quotaRemainingPct == null || !Number.isFinite(Number(p.quotaRemainingPct))
      ? null
      : Math.max(0, Math.min(100, Math.round(Number(p.quotaRemainingPct))));
    const qLabel = q == null ? '   —' : `${String(q).padStart(3)}%`;
    return `${col}${BOLD}${p.short.padEnd(4)}${RST}${C.bgCard} ${C.text}${truncPlain(p.name, nameW).padEnd(nameW)} ${meterBar((q ?? 0) / 100, barW, col)}${C.bgCard} ${C.sub}${qLabel}`;
  }).filter(Boolean);
  const modeFoot = wideCards
    ? `${C.dim}Mode: ${st.autoManageLeads ? `${C.white}Manage Leads ON` : `${C.white}Direct Leads`} ${C.dim}· ${(st.leads || []).length} live · ${C.sub}Alt+A Accts`
    : `${st.autoManageLeads ? `${C.white}Auto-Manage ON` : `${C.white}Direct Leads`} ${C.dim}· ${(st.leads || []).length} live · ${C.sub}Alt+A`;
  provRows.push(modeFoot);

  const savedUsd = Number(m.dollarsSavedToday ?? 18.42).toFixed(2);
  const engineRowsAll = wideCards ? [
    `${C.white}✦ t(x) Gate: ${BOLD}${tx.preset || 'auto'}${RST}${C.bgCard}  ${C.dim}·  Risk: ${tx.riskContext === 'high-stakes' ? `${C.amber}High-Stakes` : `${C.white}Standard`}`,
    `${C.white}● Units:     ${awakeCount} AWAKE ${C.dim}/ ${units.length - awakeCount} SLEEP (0 tok/min idle)`,
    `${C.white}◈ Saved:     ${BOLD}$${savedUsd} today${RST}${C.bgCard} ${C.sub}· ${m.offloadPct ?? 41.9}% · ${m.quotaMultiplierX ?? 1.72}x reach`,
    `${C.white}◆ Engine:    ${m.kvSpeedupX ?? 28.6}x KV${C.dim} · 0.0 drift · ${m.activeParamsB ?? 0.35}B MoE`,
    `${C.sub}◎ Pool:      ${C.white}● TECI (Free)`,
    `${C.dim}Quorum: ${quorumGlyph(16, 16)} ${C.sub}16/16 verified · Alt+1 · Alt+4 · Alt+5`,
  ] : [
    `${C.white}✦ t(x):   ${BOLD}${tx.preset || 'auto'}${RST}${C.bgCard} ${C.dim}· ${tx.riskContext === 'high-stakes' ? `${C.amber}High-Stakes` : `${C.white}Standard`}`,
    `${C.white}● Units:  ${awakeCount} AWAKE ${C.dim}/ ${units.length - awakeCount} SLEEP${cInnerW >= 36 ? ' (0 idle)' : ''}`,
    `${C.white}◈ Saved:  ${BOLD}$${savedUsd}${RST}${C.bgCard} ${C.sub}· ${m.offloadPct ?? 41.9}% · ${m.quotaMultiplierX ?? 1.72}x`,
    `${C.white}◆ Engine: ${m.kvSpeedupX ?? 28.6}x KV${C.dim}${cInnerW >= 40 ? ' · 0.0 drift' : ''} · ${m.activeParamsB ?? 0.35}B`,
    `${C.sub}◎ Pool:   ${C.white}● TECI (Free)`,
    `${C.dim}Quorum: ${quorumGlyph(16, 16)} ${C.sub}16/16${cInnerW >= 40 ? ' · Alt+1 · Alt+4 · Alt+5' : ' verified'}`,
  ];

  const leftCard = renderCard(halfW, `${C.white}● ${BOLD}CONNECTED MINDS & LEADS`, wideCards ? `${C.sub}Zero Lock-In` : `${C.sub}Local`, provRows.slice(0, cardBodyCount), 0, C.border);
  const rightTitle = cInnerW >= 40 ? 'COLLECTIVE GATE & TECI ENGINE' : 't(x) GATE & TECI ENGINE';
  const rightCard = renderCard(halfW, `${C.white}✦ ${BOLD}${rightTitle}`, wideCards ? `${C.sub}Live Telemetry` : `${C.sub}Live`, engineRowsAll.slice(0, cardBodyCount), 0, C.borderHi);

  const maxCardH = Math.max(leftCard.length, rightCard.length);
  for (let i = 0; i < maxCardH; i++) {
    const l = leftCard[i] || padCell('', halfW, C.bgMain);
    const r = rightCard[i] || padCell('', halfW, C.bgMain);
    rows.push(padCell(`${' '.repeat(margin)}${l}${' '.repeat(gap)}${r}`, W, C.bgMain));
  }

  if (spacerRows >= 2 && rows.length + 2 <= H) rows.push(padCell('', W, C.bgMain));
  if (showActionBar && rows.length < H) {
    const heroActions = wideCards ? [
      { key: ' Alt+1 ', col: C.white, desc: ' Leads + Side ', action: () => { ui.view = 'leads'; scheduleRender(); } },
      { key: ' Alt+4 ', col: C.white, desc: ' t(x) Gate ', action: () => { ui.view = 'offload'; scheduleRender(); } },
      { key: ' Alt+5 ', col: C.white, desc: ' System ', action: () => { ui.view = 'system'; scheduleRender(); } },
      { key: ' Alt+A ', col: C.white, desc: ' Accounts ', action: () => openAccountsModal() },
      { key: ' Alt+? ', col: C.sub,   desc: ' Help ', action: () => openHelpModal() },
    ] : [
      { key: ' Alt+1 ', col: C.white, desc: ' Leads ', action: () => { ui.view = 'leads'; scheduleRender(); } },
      { key: ' Alt+4 ', col: C.white, desc: ' t(x) ', action: () => { ui.view = 'offload'; scheduleRender(); } },
      { key: ' Alt+5 ', col: C.white, desc: ' Sys ', action: () => { ui.view = 'system'; scheduleRender(); } },
      { key: ' Alt+A ', col: C.white, desc: ' Accts ', action: () => openAccountsModal() },
      { key: ' Alt+? ', col: C.sub,   desc: ' Help ', action: () => openHelpModal() },
    ];
    const barPlainW = heroActions.reduce((acc, a) => acc + cellLen(a.key) + cellLen(a.desc) + 2, 0) - 2;
    const padL = Math.max(0, Math.floor((W - barPlainW) / 2));
    const pillRowY = startRow + rows.length;
    let hx = colOffset + padL + 1;
    let barAnsi = ' '.repeat(padL);
    heroActions.forEach((a, idx) => {
      const aw = cellLen(a.key) + cellLen(a.desc);
      localHits.push({ row: pillRowY, x1: hx, x2: hx + aw - 1, action: a.action, label: `Hero:${a.key.trim()}` });
      barAnsi += `${C.bgCard}${a.col}${BOLD}${a.key}${RST}${C.bgMain}${C.sub}${a.desc}`;
      if (idx < heroActions.length - 1) barAnsi += '  ';
      hx += aw + 2;
    });
    rows.push(padCell(barAnsi, W, C.bgMain));
  }

  while (rows.length < H) rows.push(padCell('', W, C.bgMain));
  return { lines: rows.slice(0, H), localHits };
}

let systemConnectedInflight = null;
async function fetchSystemConnectedComputers(force = false, announce = false) {
  if (systemConnectedInflight) return systemConnectedInflight;
  if (!force && ui.systemConnectLoadedAt && (Date.now() - ui.systemConnectLoadedAt) < 15_000) return;
  systemConnectedInflight = (async () => {
    try {
      const ep = force ? '/api/computers/resources?refresh=1' : '/api/computers/resources';
      const data = await apiCall(ep);
      if (Array.isArray(data?.devices)) {
        ui.systemConnectDevices = data.devices;
        for (const d of data.devices) if (d?.id) spawnConnectDevices.set(d.id, d);
      }
      if (data?.resourcesById && typeof data.resourcesById === 'object') {
        ui.systemResourcesById = data.resourcesById;
      }
      ui.systemConnectError = data?.brokerError ? 'Connect broker unavailable' : null;
      if (force) {
        const compData = await apiCall('/api/computers').catch(() => null);
        if (compData?.computers && ui.server) ui.server = { ...ui.server, computers: compData.computers };
      }
      ui.systemConnectLoadedAt = Date.now();
      if (announce) {
        const list = getSystemConnectedComputers();
        const onlineCnt = list.filter((c) => c.online).length;
        setToast(`Connected computers & resources refreshed · ${onlineCnt}/${list.length} online`, 'mint', 2400);
      }
      scheduleRender();
    } catch {
      ui.systemConnectError = 'Connect broker unavailable';
      ui.systemConnectLoadedAt = Date.now();
      if (announce) setToast('Could not probe computer resources — showing cached inventory', 'amber', 3200);
      scheduleRender();
    } finally {
      systemConnectedInflight = null;
    }
  })();
  return systemConnectedInflight;
}

function getSystemConnectedComputers(st = ui.server || {}) {
  const connectList = ui.systemConnectDevices.length
    ? ui.systemConnectDevices
    : [...spawnConnectDevices.values()];
  return allConnectedComputers({
    configured: st.computers || [],
    fleetComputers: st.fleet?.computers || [],
    connectDevices: connectList,
    resourcesById: ui.systemResourcesById,
    launchComputers: st.launchStatus?.computers || [],
    localTelemetry: st.telemetry || null,
    workspaces: getWorkspacesList(),
    localComputerId: st.fleet?.localComputerId || null,
  });
}

function fmtComputerTelemetryBrief(comp) {
  const resText = formatComputerResourcesSummary(comp?.resources, { compact: true });
  if (resText) return resText;
  if (comp?.folder) return String(comp.folder);
  if (comp?.sshTarget) return `ssh ${comp.sshTarget}`;
  if (comp?.error) return String(comp.error);
  return '';
}

function fmtWorkspaceRolesAnsi(comp, maxWidth) {
  const roles = Array.isArray(comp?.workspaceRoles) ? comp.workspaceRoles : [];
  if (!roles.length) {
    return `${RD.muted}Workspaces: ${truncPlain(comp?.roleLabel || 'Not attached to a workspace', Math.max(8, maxWidth - 12))}`;
  }
  const sep = `${RD.dim} · ${RST}${C.bgCard}`;
  let out = `${RD.muted}Workspaces: ${RST}${C.bgCard}`;
  let used = 12;
  let shown = 0;
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i];
    const roleCol = r.isPrimary ? C.mint : r.viewerOnly ? C.amber : C.white;
    const chunkPlain = `${r.workspaceName}: ${r.role}`;
    const need = (shown > 0 ? 3 : 0) + cellLen(chunkPlain);
    const remaining = roles.length - i - 1;
    const reserveMore = remaining > 0 ? 7 : 0;
    if (shown > 0 && used + need + reserveMore > maxWidth) {
      out += `${RD.dim} +${roles.length - shown}`;
      break;
    }
    if (shown > 0) { out += sep; used += 3; }
    const fitted = shown === 0 ? truncPlain(chunkPlain, Math.max(8, maxWidth - used)) : chunkPlain;
    const colonIdx = fitted.indexOf(': ');
    if (colonIdx > 0) {
      out += `${RD.sub}${fitted.slice(0, colonIdx + 2)}${roleCol}${fitted.slice(colonIdx + 2)}${RST}${C.bgCard}`;
    } else {
      out += `${RD.sub}${fitted}${RST}${C.bgCard}`;
    }
    used += cellLen(fitted);
    shown += 1;
  }
  if (Array.isArray(comp?.clis) && comp.clis.length > 0 && used + 12 < maxWidth) {
    // Whole CLI names (four at most); the ones that do not fit are counted.
    const cliText = (n) => `CLIs: ${comp.clis.slice(0, n).join(',')}${comp.clis.length > n ? `+${comp.clis.length - n}` : ''}`;
    const avail = maxWidth - used - 3;
    let cliShown = Math.min(4, comp.clis.length);
    while (cliShown > 1 && cellLen(cliText(cliShown)) > avail) cliShown -= 1;
    if (cellLen(cliText(cliShown)) <= avail) out += `${RD.dim} · ${RD.muted}${cliText(cliShown)}`;
  }
  return out;
}

function classifyDoctorJournalTag(entry, docAlerts = 0) {
  if (!entry) return { tag: 'WATCHING', tone: 'sub' };
  const rawKind = String(entry.kind || entry.type || 'EVENT').toLowerCase();
  // The tag is the whole kind (REMEDIATION, ESCALATION); only a longer one is shortened, with an ellipsis.
  const kindTag = truncPlain(rawKind.toUpperCase(), 12);
  const text = String(entry.summary || entry.detail || entry.reason || '');
  const looksGreen = docAlerts === 0 && /(?:all\s+\d+\s+doctor\s+roles\s+healthy|0\s+active\s+alert|diagnostic\s+check\s+green)/i.test(text);
  if (looksGreen) return { tag: 'OK', tone: 'mint' };
  if (/(?:fail|err|crit|stall|escalat)/.test(rawKind) || /(?:fail|error|stalled|critical)/i.test(text)) {
    return { tag: kindTag, tone: 'rose' };
  }
  if (/(?:alert|warn|limit|cooldown)/.test(rawKind)) {
    return { tag: kindTag, tone: 'amber' };
  }
  if (/(?:heal|recover|wake|remediat|clear)/.test(rawKind)) {
    return { tag: kindTag, tone: 'mint' };
  }
  return { tag: kindTag, tone: 'sub' };
}

function summarizeClusterCapacity(comps = []) {
  let workCores = 0;
  let totalMem = 0;
  let availMem = 0;
  let freeDisk = 0;
  for (const c of comps) {
    if (!c?.online || c.viewerOnly) continue;
    const r = c.resources || {};
    if (Number.isFinite(Number(r.cpuCount))) workCores += Number(r.cpuCount);
    else if (Number.isFinite(Number(r.cores))) workCores += Number(r.cores);
    if (Number.isFinite(Number(r.totalMemBytes)) && Number(r.totalMemBytes) > 0) {
      totalMem += Number(r.totalMemBytes);
      if (Number.isFinite(Number(r.availMemBytes))) availMem += Number(r.availMemBytes);
    }
    if (Number.isFinite(Number(r.freeDiskBytes)) && Number(r.freeDiskBytes) > 0) {
      freeDisk += Number(r.freeDiskBytes);
    }
  }
  const GiB = 1024 ** 3;
  const parts = [];
  if (workCores > 0) parts.push(`${workCores}c`);
  if (totalMem > 0) parts.push(`${(availMem / GiB).toFixed(0)}/${(totalMem / GiB).toFixed(0)}G`);
  if (freeDisk > 0) parts.push(`${Math.round(freeDisk / GiB)}G disk`);
  return parts.join(' · ');
}

function summarizeLeadsByComputer(leads = []) {
  const map = new Map();
  for (const l of leads || []) {
    const cid = l?.computerId || 'local';
    const cur = map.get(cid) || { total: 0, working: 0 };
    cur.total += 1;
    if (l?.status === 'working') cur.working += 1;
    map.set(cid, cur);
  }
  return map;
}

function computerPressureTone(comp) {
  if (!comp || comp.viewerOnly) return 'amber';
  const r = comp.resources || {};
  const total = Number(r.totalMemBytes);
  const avail = Number(r.availMemBytes);
  const memUsedPct = Number.isFinite(total) && total > 0 && Number.isFinite(avail)
    ? ((total - avail) / total) * 100
    : null;
  const cpuPct = comp.resources?.cpuBusyPercent != null && Number.isFinite(Number(comp.resources.cpuBusyPercent))
    ? Number(comp.resources.cpuBusyPercent)
    : null;
  if ((memUsedPct !== null && memUsedPct >= 90) || (cpuPct !== null && cpuPct >= 92)) return 'rose';
  if ((memUsedPct !== null && memUsedPct >= 75) || (cpuPct !== null && cpuPct >= 80)) return 'amber';
  return 'text';
}

function renderSystemView(W, H, startRow = 3, colOffset = 0) {
  const st = ui.server || {};
  const t = st.telemetry || {};
  const doc = st.doctor || {};
  const dRoute = doc.activeRoute || {};
  const dStats = doc.stats || {};
  const dTiers = doc.modelTiers || {};
  const dChecks = doc.checks || {};
  const rawHits = [];
  const cardInnerW = Math.max(36, W - 8);
  const docCardInnerW = Math.max(28, W - 4) - 4;
  const allRows = [];
  if (!SNAPSHOT_SIZE && (!ui.systemConnectLoadedAt || (Date.now() - ui.systemConnectLoadedAt) >= 15_000)) {
    void fetchSystemConnectedComputers(false);
  }

  // Card 0: Launch capacity. The same table as System → Launch capacity on the web: one row per computer with its
  // CPU against the limit that applies to it, load per CPU, running CLIs and whether a launch can start there now.
  {
    const iw = docCardInnerW;
    const fill = (s, w) => s + ' '.repeat(Math.max(0, w - cellLen(s)));
    const rows = [];
    const hits = [];
    const hitRow = (action, label) => hits.push({ row: rows.length, action, label });
    const keycap = k => `${C.bgLit}${C.white}${BOLD} ${k} ${RST}${C.bgCard}`;
    const wrapInto = (text, indent, color) => {
      for (const line of wrapWords(cleanTraceLine(text), Math.max(10, iw - indent))) {
        rows.push(' '.repeat(indent) + color + line + `${RST}${C.bgCard}`);
      }
    };
    const labelW = 11;
    const valueW = Math.max(8, iw - 4 - labelW);
    const settingRow = (k, title, valueAnsi) => rows.push(`${keycap(k)} ${RD.sub}${fill(title, labelW)}${valueAnsi}${RST}${C.bgCard}`);
    // Short terminals drop the spacer rows so the verdict, scope and limits stay on the first screen.
    const spacer = () => { if (H >= 24) rows.push(''); };
    let headRight = '';
    const limitsPlain = ' Limits ';
    const limitsBtn = `${C.bgLit}${C.white}${BOLD}${limitsPlain}${RST}`;
    if (st.launchStatus) {
      normalizeLaunchScope();
      const launch = currentLaunchCapacity();
      const { workspace, computer, scoped, used, waits, cpu, load, summary } = launch;
      const [hub, ...caps] = launch.caps;
      const hubFull = hub.used >= hub.limit;
      const waitText = waits.length ? `${C.amber}${waits.length} waiting` : `${RD.sub}none waiting`;
      headRight = `${hubFull ? C.amber : RD.sub}${hub.used}/${hub.limit} CLIs${RD.muted} · ${waitText}${C.bgCardTop} ${limitsBtn}`;
      if (cellLen('● LAUNCH CAPACITY') + 1 + cellLen(headRight) > iw) headRight = limitsBtn;

      // The verdict first: can a launch start now, and if one computer is picked, why not.
      const tone = !summary.known ? RD.muted : summary.total && summary.ready === summary.total ? C.white
        : summary.ready ? C.amber : C.rose;
      wrapWords(cleanTraceLine(summary.text), iw - 2).forEach((line, index) => {
        rows.push((index ? '  ' : `${tone}●${RST}${C.bgCard} `) + C.white + BOLD + line + `${RST}${C.bgCard}`);
      });
      if (computer?.reason) wrapInto(computer.reason, 2, computer.state === 'offline' ? RD.muted : C.amber);
      spacer();

      // Scope and limits: [ and ] pick the workspace and computer, L edits the limits for that pair.
      for (const [k, kind, title, name] of [
        ['[', 'workspaces', 'Workspace', workspace?.name || 'All workspaces'],
        [']', 'computers', 'Computer', computer?.name || 'All computers'],
      ]) {
        hitRow(() => cycleLaunchScope(kind), 'Launch' + title);
        const offline = kind === 'computers' && computer?.status === 'offline' ? ' · Offline' : '';
        settingRow(k, title, `${C.white}${BOLD}${truncPlain(cleanTraceLine(name) + offline, valueW)}`);
      }
      hitRow(openCliLimits, 'CliLimits');
      const limitParts = [
        `CPU ${cpu.value === 100 ? 'off' : formatLaunchCpuLimit(cpu.value)}`,
        `load ${formatLaunchLoad(load.value)} per CPU`,
        scoped ? `${used} running here` : `${hub.used}/${hub.limit} hub CLIs`,
        ...launch.additionalUsage,
      ];
      // Wrap at the ' · ' joins so a narrow card never splits one limit across lines.
      const limitLines = limitParts.reduce((out, part) => {
        const last = out.at(-1);
        if (last && cellLen(last) + 3 + cellLen(part) <= valueW) out[out.length - 1] = `${last} · ${part}`;
        else out.push(truncPlain(part, valueW));
        return out;
      }, []);
      const [firstLimit, ...moreLimits] = limitLines;
      settingRow('L', 'Limits', `${C.white}${firstLimit}`);
      for (const line of moreLimits) rows.push(`${' '.repeat(4 + labelW)}${C.white}${line}${RST}${C.bgCard}`);
      spacer();

      // One row per computer. Wide cards get aligned columns with a CPU bar and limit tick; narrow ones two lines.
      const list = launch.computers;
      const dotFor = { ready: `${C.white}●`, waiting: `${C.amber}●`, offline: `${RD.muted}○`, unknown: `${RD.muted}◌` };
      const wordFor = { ready: [C.white, 'Ready'], waiting: [C.amber, 'Waiting'], offline: [RD.muted, 'Offline'], unknown: [RD.muted, 'Unknown'] };
      const plainName = t => cleanTraceLine(t.baseName || t.name);
      const nameCell = (t, w, bgr) => {
        const tag = t.routeTag ? cleanTraceLine(t.routeTag) : '';
        const base = plainName(t);
        const showTag = tag && cellLen(base) + 1 + cellLen(tag) <= w;
        const shown = truncPlain(base, showTag ? w - cellLen(tag) - 1 : w);
        return `${C.white}${BOLD}${shown}${RST}${bgr}${showTag ? ` ${RD.muted}${tag}` : ''}${' '.repeat(Math.max(0, w - cellLen(shown) - (showTag ? cellLen(tag) + 1 : 0)))}`;
      };
      const bar = (pct, limit, w, over, bgr) => {
        const filled = Number.isFinite(pct) ? Math.round(Math.min(100, Math.max(0, pct)) / 100 * w) : 0;
        const tick = Number.isFinite(limit) && limit < 100 ? Math.min(w - 1, Math.round(limit / 100 * w)) : -1;
        let out = '';
        for (let i = 0; i < w; i += 1) {
          out += i === tick ? `${C.white}┃` : i < filled ? `${over ? C.amber : RD.sub}━` : `${RD.borderLo}━`;
        }
        return out + `${RST}${bgr}`;
      };
      const reading = (value, digits) => (Number.isFinite(value) ? value.toFixed(digits).replace(/\.0$/, '') : '—');
      const cpuCell = (t, bgr) => {
        const over = Number.isFinite(t.cpuPercent) && t.cpuLimit < 100 && t.cpuPercent > t.cpuLimit;
        const limit = t.cpuLimit === 100 ? 'off' : formatLaunchCpuLimit(t.cpuLimit);
        const shown = Number.isFinite(t.cpuPercent) ? `${reading(t.cpuPercent, 1)}%` : '—';
        return { over, ansi: `${over ? C.amber : C.white}${shown}${RD.muted}/${limit}${RST}${bgr}`,
          width: cellLen(`${shown}/${limit}`) };
      };
      const loadCell = (t, bgr) => {
        const over = Number.isFinite(t.loadPerCore) && t.loadPerCore >= t.loadLimit;
        const text = `${Number.isFinite(t.loadPerCore) ? t.loadPerCore.toFixed(2) : '—'}`;
        return { ansi: `${over ? C.amber : C.white}${text}${RD.muted}/${formatLaunchLoad(t.loadLimit)}${RST}${bgr}`,
          width: cellLen(`${text}/${formatLaunchLoad(t.loadLimit)}`) };
      };
      const fixedW = 2 + 2 + 1 + 10 + 2 + 9 + 2 + 4 + 2 + 7;
      const longestName = Math.max(8, ...list.map(t => cellLen(plainName(t)) + (t.routeTag ? cellLen(cleanTraceLine(t.routeTag)) + 1 : 0)));
      const avail = iw - fixedW;
      let nameW = Math.min(longestName, Math.max(10, avail - 10));
      const barW = Math.min(20, avail - nameW);
      const wide = barW >= 6 && iw >= 66;
      if (wide) nameW += Math.max(0, avail - nameW - barW);
      if (wide && list.length) {
        rows.push(`${RD.muted}  ${fill('COMPUTER', nameW)}  ${fill('CPU / LIMIT', barW + 11)}  ${fill('LOAD/CPU', 9)}  ${'CLIS'.padStart(4)}  ${'STATUS'.padStart(7)}${RST}${C.bgCard}`);
      }
      for (const t of list) {
        const selected = computer?.id === t.id;
        const bgr = selected ? C.bgLit : C.bgCard;
        const [wordCol, word] = wordFor[t.state] || wordFor.unknown;
        const capFull = t.slotCap && t.slotCap.used >= t.slotCap.limit;
        const clis = `${capFull ? C.amber : C.white}${String(t.used).padStart(4)}${RST}${bgr}`;
        const status = `${wordCol}${BOLD}${word.padStart(7)}${RST}${bgr}`;
        const dot = `${dotFor[t.state] || dotFor.unknown}${RST}${bgr}`;
        hitRow(() => { launchComputerId = selected ? '' : t.id; normalizeLaunchScope(); scheduleRender(); }, 'LaunchTarget');
        const cpuC = cpuCell(t, bgr);
        const loadC = loadCell(t, bgr);
        if (wide) {
          rows.push(padCell(`${bgr}${dot} ${nameCell(t, nameW, bgr)}  ${bar(t.cpuPercent, t.cpuLimit, barW, cpuC.over, bgr)} ${cpuC.ansi}${' '.repeat(Math.max(0, 10 - cpuC.width))}  ${loadC.ansi}${' '.repeat(Math.max(0, 9 - loadC.width))}  ${clis}  ${status}`, iw, bgr));
        } else {
          const nw = Math.max(4, iw - 2 - 8);
          rows.push(padCell(`${bgr}${dot} ${nameCell(t, nw, bgr)} ${status}`, iw, bgr));
          const nBar = Math.min(12, iw - 2 - 4 - 1 - cpuC.width - 30);
          const barPart = nBar >= 4 ? `${bar(t.cpuPercent, t.cpuLimit, nBar, cpuC.over, bgr)} ` : '';
          const capText = t.slotCap ? ` · cap ${t.slotCap.used}/${t.slotCap.limit}` : '';
          const figuresLine = `${bgr}  ${RD.sub}CPU ${RST}${bgr}${barPart}${cpuC.ansi}${RD.muted} · load ${RST}${bgr}${loadC.ansi}${RD.muted} · ${RST}${bgr}${C.white}${t.used}${RD.muted} running${capText}`;
          // Whole facts only when the row is too narrow for all of them.
          const figureFacts = [
            `${RD.sub}CPU ${RST}${bgr}${barPart}${cpuC.ansi}`,
            `${RD.muted}load ${RST}${bgr}${loadC.ansi}`,
            `${C.white}${t.used}${RD.muted} running`,
            ...(t.slotCap ? [`${RD.muted}cap ${t.slotCap.used}/${t.slotCap.limit}`] : []),
          ];
          rows.push(padCell(cellLen(figuresLine) <= iw ? figuresLine : `${bgr}  ${joinFitting(figureFacts, `${RD.muted} · ${RST}${bgr}`, iw - 2)}`, iw, bgr));
        }
        if (t.reason && t.state === 'waiting' && !selected) wrapInto(t.reason, 4, C.amber);
      }
      if (!list.length) rows.push(`${RD.muted}No computer in this selection can run launches.`);
      else if (launch.viewerOnlyNotice) wrapInto(launch.viewerOnlyNotice, 2, C.amber);

      // Launches that are waiting, each opens its lead or worker.
      if (waits.length) {
        spacer();
        rows.push(`${RD.muted}${BOLD}WAITING TO LAUNCH${RST}${C.bgCard} ${C.amber}${BOLD}${waits.length}${RST}${C.bgCard}`);
        for (const wait of waits) {
          const label = cleanTraceLine(wait.name) || (wait.workerId ? 'Worker' : 'Chat');
          hitRow(async () => {
            await selectLead(wait.leadId);
            if (activeLead()?.id !== wait.leadId) return;
            const workerIdx = (activeLead().workers || []).findIndex(worker => worker.id === wait.workerId);
            ui.view = workerIdx === -1 ? 'leads' : 'workers';
            if (workerIdx !== -1) ui.selectedWorkerIdx = workerIdx;
            mainViewMemo.key = '';
            scheduleRender();
          }, label);
          const where = cleanTraceLine(`${wait.workspaceName} / ${wait.computerName}`);
          const labelShown = truncPlain(label, Math.max(6, iw - 6));
          const whereRoom = iw - 4 - cellLen(labelShown) - 2;
          rows.push(`${C.amber}◷${RST}${C.bgCard} ${C.white}${BOLD}${labelShown} ›${RST}${C.bgCard}${whereRoom >= 12 ? `  ${RD.muted}${truncPlain(where, whereRoom)}` : ''}`);
          if (whereRoom < 12) wrapInto(where, 4, RD.muted);
          wrapInto(wait.reason, 4, C.amber);
        }
      }

      // Narrower CLI slot caps that apply to this selection, beyond the hub cap shown in the header.
      if (caps.length) {
        spacer();
        rows.push(`${RD.muted}${BOLD}SLOT LIMITS${RST}${C.bgCard}`);
        for (const cap of caps) {
          const full = cap.used >= cap.limit;
          const tail = `${cap.used}/${cap.limit} slots${full ? ' · Full' : ''}`;
          const name = truncPlain(cleanTraceLine(cap.name), Math.max(6, iw - cellLen(cap.scope) - cellLen(tail) - 6));
          rows.push(`${RD.sub}${cap.scope}  ${C.white}${BOLD}${name}${RST}${C.bgCard}  ${full ? C.amber : RD.muted}${tail}`);
        }
      }
    } else {
      headRight = limitsBtn;
      rows.push(`${RD.muted}This hub does not report launch capacity yet.`);
      hitRow(openCliLimits, 'CliLimits');
      settingRow('L', 'Limits', `${C.white}Edit CPU, load and CLI limits`);
    }
    const launchTitle = `${C.white}● ${BOLD}LAUNCH CAPACITY`;
    const cardStart = allRows.length;
    if (cellLen(launchTitle) + 1 + cellLen(headRight) <= iw) {
      const x2 = colOffset + W - 4;
      rawHits.push({ rowIdx: cardStart + 1, x1: x2 - cellLen(limitsPlain) + 1, x2, action: openCliLimits, label: 'CliLimitsButton' });
    }
    for (const hit of hits) {
      rawHits.push({ rowIdx: cardStart + 3 + hit.row, x1: colOffset + 1, x2: colOffset + W, action: hit.action, label: hit.label });
    }
    allRows.push(...renderCard(W, launchTitle, headRight, rows, 2, C.border));
    allRows.push(padCell('', W, C.bgMain));
  }

  // Card 1: Flagship Autonomous System Doctor (3-Role Supervisor)
  const docAlertsArr = Array.isArray(doc.activeAlerts) ? doc.activeAlerts : [];
  const docAlerts = docAlertsArr.length;
  const docBadgePlain = doc.enabled === false ? ' ● PAUSED ' : (docAlerts > 0 ? ` ▲ ${docAlerts} ALERT ` : ' ● ALIVE ');
  const docBadge = doc.enabled === false
    ? `${C.bgAmber}${C.amber}${BOLD}${docBadgePlain}${RST}`
    : (docAlerts > 0 ? `${C.bgRose}${C.rose}${BOLD}${docBadgePlain}${RST}` : `${C.bgLit}${C.white}${BOLD}${docBadgePlain}${RST}`);
  const wakePlain = ' Wake ';
  const diagPlain = ' Diagnose ';
  const clearPlain = ' Clear ';
  const showClearBtn = cardInnerW >= 70;
  const wakeBtn = `${C.bgPrimary}${C.inkDark}${BOLD}${wakePlain}${RST}`;
  const diagBtn = `${C.bgLit}${C.white}${BOLD}${diagPlain}${RST}`;
  const clearBtn = `${C.bgPill}${RD.sub}${BOLD}${clearPlain}${RST}`;
  const docHdrRight = showClearBtn
    ? `${docBadge}${C.bgCardTop} ${wakeBtn}${C.bgCardTop} ${diagBtn}${C.bgCardTop} ${clearBtn}`
    : `${docBadge}${C.bgCardTop} ${wakeBtn}${C.bgCardTop} ${diagBtn}`;
  const docTitle = cardInnerW >= 84
    ? `${C.white}✦ ${BOLD}AUTONOMOUS DOCTOR — 3-ROLE SUPERVISOR`
    : `${C.white}✦ ${BOLD}AUTONOMOUS DOCTOR`;

  const docHdrRowIdx = allRows.length + 1;
  if (cellLen(docTitle) + 1 + cellLen(docHdrRight) <= docCardInnerW) {
    const cardRightEdge = colOffset + W - 4;
    let cursorRight = cardRightEdge;
    if (showClearBtn) {
      const clearX2 = cursorRight;
      const clearX1 = clearX2 - cellLen(clearPlain) + 1;
      rawHits.push({ rowIdx: docHdrRowIdx, x1: clearX1, x2: clearX2, action: () => runDoctorAction('clear-cooldowns'), label: 'DoctorClearCooldowns' });
      cursorRight = clearX1 - 2;
    }
    const diagX2 = cursorRight;
    const diagX1 = diagX2 - cellLen(diagPlain) + 1;
    const wakeX2 = diagX1 - 2;
    const wakeX1 = wakeX2 - cellLen(wakePlain) + 1;
    rawHits.push({ rowIdx: docHdrRowIdx, x1: wakeX1, x2: wakeX2, action: () => runDoctorAction('wake'), label: 'DoctorWake' });
    rawHits.push({ rowIdx: docHdrRowIdx, x1: diagX1, x2: diagX2, action: () => runDoctorAction('diagnose'), label: 'DoctorDiagnose' });
  }

  const defaultRoles = [
    { id: 'lead-doctor', shortName: 'Lead Doctor', status: 'healthy' },
    { id: 'route-doctor', shortName: 'Route Watchdog', status: 'healthy' },
    { id: 'host-doctor', shortName: 'Host Guard', status: 'healthy' },
  ];
  const roleLabelMap = { 'lead-doctor': 'Lead Doctor', 'route-doctor': 'Route Watchdog', 'host-doctor': 'Host Guard' };
  const roleList = Array.isArray(doc.roles) && doc.roles.length > 0 ? doc.roles : defaultRoles;
  const compactRoles = cardInnerW < 78;
  const rolePills = roleList.map((r) => {
    const ok = r.status === 'healthy';
    const lbl = compactRoles ? (r.shortName || 'Role') : (roleLabelMap[r.id] || r.shortName || r.title || 'Role');
    return ok
      ? `${C.bgLit}${C.white} ● ${lbl} ${RST}`
      : `${C.bgAmber}${C.amber} ▲ ${lbl} ${RST}`;
  }).join(`${C.bgCard} `);

  const healthyClis = Array.isArray(dChecks.healthyLeadProviders) ? dChecks.healthyLeadProviders.length : (dChecks.installedClis ?? 4);
  const storeOk = dChecks.storeHealthy !== false;
  const dRouteVer = dRoute.cliVersion && cardInnerW >= 78 ? ` (v${fmtShortVer(dRoute.cliVersion)})` : '';
  const dRouteRoom = Math.max(12, cardInnerW - 10 - 2 - 2 - cellLen(`● ${healthyClis}/4 CLIs`) - cellLen(dRouteVer));
  const dRouteModel = dRoute.model || 'claude-opus-5-5';
  const dRouteText = [
    `${dRoute.provider || 'claude'} · ${dRouteModel} (${dRoute.effort || 'xhigh'})`,
    `${dRoute.provider || 'claude'} · ${dRouteModel}`,
    dRouteModel,
  ].find((txt) => cellLen(txt) <= dRouteRoom) || truncPlain(dRouteModel, dRouteRoom);
  const dPolicyPill = doc.autoHeal !== false
    ? `${C.bgLit}${C.white} ✓ ${cardInnerW >= 74 ? 'Safe Auto-Heal ON' : 'Auto-Heal ON'} ${RST}`
    : `${C.bgAmber}${C.amber} ○ Auto-Heal OFF ${RST}`;
  const dPolicyRoom = Math.max(8, cardInnerW - 9 - cellLen(dPolicyPill) - 1);
  const dPolicyParts = (storeTxt) => [
    `${RD.sub}chk ${C.white}${dStats.totalChecks ?? 0}`,
    `${RD.sub}wakes ${C.white}${dStats.totalWakes ?? 0}`,
    storeOk ? `${C.mint}✓ ${storeTxt}` : `${C.rose}✗ ${storeTxt === 'Store' ? 'Store' : 'Store ERR'}`,
  ];
  const dPolicyFacts = [dPolicyParts('Store OK'), dPolicyParts('Store')]
    .map((parts) => parts.join(`${RD.muted} · `)).find((txt) => cellLen(txt) <= dPolicyRoom)
    || joinFitting(dPolicyParts('Store'), `${RD.muted} · `, dPolicyRoom);
  const tierParts = [
    ['claude', 'claude'],
    ['codex', 'codex'],
    ['antigravity', 'gemini'],
    ['grok', 'grok'],
  ].map(([k, lbl]) => `${lbl}:${dTiers[k]?.model || 'n/a'}`);

  const latestJ = Array.isArray(doc.recentJournal) && doc.recentJournal.length > 0 ? doc.recentJournal[0] : null;
  const journalBadge = classifyDoctorJournalTag(latestJ, docAlerts);
  const journalTagStyled = journalBadge.tone === 'mint'
    ? `${C.bgLit}${C.mint}${BOLD} ${journalBadge.tag} ${RST}`
    : journalBadge.tone === 'rose'
      ? `${C.bgRose}${C.rose}${BOLD} ${journalBadge.tag} ${RST}`
      : journalBadge.tone === 'amber'
        ? `${C.bgAmber}${C.amber}${BOLD} ${journalBadge.tag} ${RST}`
        : `${C.bgPill}${C.white} ${journalBadge.tag} ${RST}`;
  const journalAt = fmtClock(latestJ?.at || doc.lastWakeAt || doc.lastCheckAt || dChecks.checkedAt);
  const journalText = latestJ
    ? String(latestJ.summary || latestJ.detail || latestJ.reason || 'Diagnostic check green')
    : `All ${roleList.length} roles healthy · ${dStats.totalChecks ?? 0} checks · ${dStats.totalWakes ?? 0} wakes · /doctor wake | diagnose`;

  const dRouteCol = PROV_COLOR[dRoute.provider || 'claude'] || C.white;
  // Values start in one column: a row that opens with a pill hangs the pill's padding one cell to the left, so the
  // text inside it lines up with the plain values above and below.
  const journalHead = `${RD.sub}Journal   ${RD.muted}${journalAt ? `${journalAt} ` : ''}${journalTagStyled}${C.bgCard} `;
  const docCardRows = [
    `${RD.sub}Roles    ${rolePills}`,
    `${RD.sub}Tier      ${dRouteCol}● ${C.white}${BOLD}${dRouteText}${RST}${C.bgCard}  ${C.white}● ${healthyClis}/4 CLIs${RD.muted}${dRouteVer}`,
    `${RD.sub}Policy   ${dPolicyPill}${C.bgCard} ${dPolicyFacts}`,
    `${RD.sub}Tiers     ${RD.sub}${joinFitting(tierParts, ' · ', Math.max(20, cardInnerW - 10))}`,
    `${journalHead}${RD.text}${truncPlain(journalText, Math.max(16, cardInnerW - cellLen(journalHead)))}`,
  ];
  if (docAlerts > 0) {
    const firstAlert = docAlertsArr[0];
    const alertDesc = typeof firstAlert === 'string'
      ? firstAlert
      : `${firstAlert?.code || 'Alert'}${firstAlert?.detail || firstAlert?.message ? ` — ${firstAlert.detail || firstAlert.message}` : ''}`;
    const extraAlerts = docAlerts > 1 ? ` (+${docAlerts - 1} more)` : '';
    docCardRows.push(`${C.rose}Alerts    ▲ ${truncPlain(`${alertDesc}${extraAlerts}`, Math.max(18, cardInnerW - 13))}`);
  }
  allRows.push(...renderCard(W, docTitle, docHdrRight, docCardRows, 2, C.borderHi));

  // Card 2: Connected Computers & Cluster Capacity (local + SSH + ToolsEnabled Connect / Fleet peers, deduplicated)
  const allComps = getSystemConnectedComputers(st);
  const onlineComps = allComps.filter((c) => c.online).length;
  const workComps = allComps.filter((c) => c.allowWorkers).length;
  const clusterSummary = summarizeClusterCapacity(allComps);
  const leadsByComp = summarizeLeadsByComputer(st.leads || []);
  const compRefPlain = ' Refresh ';
  const compSummaryPlain = cardInnerW >= 92 && clusterSummary
    ? `${onlineComps}/${allComps.length} online · ${workComps} work · ${clusterSummary}`
    : (cardInnerW >= 72 ? `${onlineComps}/${allComps.length} online · ${workComps} work` : `${onlineComps}/${allComps.length} on`);
  const compHdrRight = `${RD.sub}${compSummaryPlain}${C.bgCardTop} ${C.bgLit}${C.white}${BOLD}${compRefPlain}${RST}`;
  const compTitle = `${C.white}● ${BOLD}CONNECTED COMPUTERS`;
  allRows.push(padCell('', W, C.bgMain));
  const compHdrRowIdx = allRows.length + 1;
  if (cellLen(compTitle) + 1 + cellLen(compHdrRight) <= docCardInnerW) {
    const refX2 = colOffset + W - 4;
    const refX1 = refX2 - cellLen(compRefPlain) + 1;
    rawHits.push({ rowIdx: compHdrRowIdx, x1: refX1, x2: refX2, action: () => { void fetchSystemConnectedComputers(true, true); }, label: 'RefreshConnectedComputers' });
  }
  const hasAnyPlat = allComps.some((c) => Boolean(c.platformLabel));
  // Columns are as wide as their longest entry and two cells apart. The name shows whole when the live figures
  // still fit beside it; otherwise it keeps its usual width and the figures are cut at a whole fact.
  const compStWord = (c) => (c.online ? 'Online' : c.status === 'paused' ? 'Paused' : c.status === 'offline' ? 'Offline' : 'Check');
  const compTransOf = (c) => String(c.transportLabel || '').replace('Connect + SSH', 'Connect+SSH');
  const compNameNeed = Math.max(11, ...allComps.map((c) => cellLen(c.name || c.id)));
  const compStW = Math.max(5, ...allComps.map((c) => compStWord(c).length));
  const compPlatW = hasAnyPlat ? Math.max(1, ...allComps.map((c) => cellLen(c.platformLabel || '—'))) : 0;
  const compTransW = Math.min(cardInnerW >= 66 ? 11 : 9, Math.max(5, ...allComps.map((c) => cellLen(compTransOf(c)))));
  const compResNeed = Math.max(0, ...allComps.map((c) => cellLen(fmtComputerTelemetryBrief(c))));
  // On a narrow card the platform column, then the transport column, is left out before the name drops under its
  // usual width, so the state word always shows whole.
  const compColsW = (plat, trans) => 2 + 2 + compStW + (plat ? 2 + compPlatW : 0) + (trans ? 2 + compTransW : 0);
  const compNameFloor = Math.min(23, compNameNeed);
  const compShowPlat = compPlatW > 0 && cardInnerW - compColsW(true, true) >= compNameFloor;
  const compShowTrans = cardInnerW - compColsW(compShowPlat, true) >= compNameFloor;
  const compFixedW = compColsW(compShowPlat, compShowTrans);
  const nameColBase = Math.max(Math.min(23, compNameNeed), Math.min(compNameNeed, cardInnerW - compFixedW - (compResNeed ? 2 + compResNeed : 0)));
  // Fewer than 8 cells beside the name cannot hold a live figure, so the name takes them.
  const nameColW = cardInnerW - compFixedW - nameColBase - 2 < 8 ? Math.max(nameColBase, Math.min(compNameNeed, cardInnerW - compFixedW)) : nameColBase;
  const compRows = [];
  for (const c of allComps) {
    const dot = c.online
      ? `${C.mint}●${RST}${C.bgCard}`
      : c.status === 'paused'
        ? `${C.amber}◐${RST}${C.bgCard}`
        : c.status === 'offline'
          ? `${C.rose}○${RST}${C.bgCard}`
          : `${RD.muted}◎${RST}${C.bgCard}`;
    const stWord = compStWord(c);
    const stCol = c.online ? C.white : c.status === 'paused' ? C.amber : c.status === 'offline' ? C.rose : RD.muted;
    const nameStr = padPlain(truncPlain(c.name || c.id, nameColW), nameColW);
    const platStr = compShowPlat ? `${padPlain(c.platformLabel || '—', compPlatW)}  ` : '';
    const transStr = padPlain(truncPlain(compTransOf(c), compTransW), compTransW);
    const resBrief = fmtComputerTelemetryBrief(c);
    const tone = computerPressureTone(c);
    const resCol = tone === 'rose' ? C.rose : tone === 'amber' ? C.amber : RD.text;
    const headPart = `${dot} ${C.white}${BOLD}${nameStr}${RST}${C.bgCard}  ${stCol}${stWord.padEnd(compStW)}${RST}${C.bgCard}${compShowTrans ? `  ${RD.sub}${platStr}${transStr}` : ''}`;
    const availRight = cardInnerW - cellLen(headPart) - 2;
    const line1 = resBrief && availRight >= 8
      ? `${headPart}  ${resCol}${joinFitting(resBrief.split(' · '), ' · ', availRight)}`
      : headPart;
    compRows.push(line1);
    const compLeadIds = c.local ? ['local'] : [...new Set([c.id, ...(Array.isArray(c.ids) ? c.ids : []), ...(Array.isArray(c.sshAliasIds) ? c.sshAliasIds : [])].filter(Boolean))];
    let compLeadStats = null;
    for (const lid of compLeadIds) {
      const hit = leadsByComp.get(lid);
      if (!hit) continue;
      if (!compLeadStats) compLeadStats = { total: 0, working: 0 };
      compLeadStats.total += hit.total;
      compLeadStats.working += hit.working;
    }
    const leadTag = compLeadStats && compLeadStats.total > 0
      ? ` ${RD.dim}· ${C.white}${compLeadStats.total}L${compLeadStats.working > 0 ? `${C.mint} (${compLeadStats.working} run)` : ''}${RST}${C.bgCard}`
      : '';
    const leadTagW = leadTag ? cellLen(leadTag) : 0;
    const wsLine = fmtWorkspaceRolesAnsi(c, Math.max(20, cardInnerW - 2 - leadTagW));
    compRows.push(`  ${wsLine}${leadTag}`);
  }
  if (ui.systemConnectError) {
    compRows.push(`${C.amber}▲ ${ui.systemConnectError}${RD.muted} · showing known computers · press r to retry`);
  }
  allRows.push(...renderCard(W, compTitle, compHdrRight, compRows));
  allRows.push(padCell('', W, C.bgMain));

  // Card 3: Live Hardware, Provider Quotas & Engine Telemetry (unified with local computer resources)
  const eng = getHonestEngineSummary(st);
  const localComp = allComps.find((c) => c.local) || null;
  const localRes = localComp?.resources || {};
  const GiB = 1024 ** 3;
  const ramTotalGiB = Number.isFinite(Number(localRes.totalMemBytes)) && Number(localRes.totalMemBytes) > 0
    ? Number((Number(localRes.totalMemBytes) / GiB).toFixed(1))
    : (Number(t.hostRamTotalGiB) || 0);
  const ramAvailGiB = Number.isFinite(Number(localRes.availMemBytes)) && Number(localRes.availMemBytes) >= 0
    ? Number((Number(localRes.availMemBytes) / GiB).toFixed(1))
    : Math.max(0, Number((ramTotalGiB - (Number(t.hostRamUsedGiB) || 0)).toFixed(1)));
  const ramUsedGiB = Math.max(0, Number((ramTotalGiB - ramAvailGiB).toFixed(1)));
  const ramRatio = ramTotalGiB > 0 ? Math.max(0, Math.min(1, ramUsedGiB / ramTotalGiB)) : 0;
  const ramBarCol = ramRatio >= 0.9 ? C.rose : ramRatio >= 0.75 ? C.amber : C.white;
  const hostCores = Number(localRes.cpuCount || t.hostCpuCount || 16);
  const hostLoad = localRes.load1m ?? t.hostLoad1m ?? 0;
  const hostCpuStr = localRes.cpuBusyPercent != null && Number.isFinite(Number(localRes.cpuBusyPercent))
    ? ` (${Math.round(Number(localRes.cpuBusyPercent))}%)`
    : '';
  const hostDiskStr = Number.isFinite(Number(localRes.freeDiskBytes)) && Number(localRes.freeDiskBytes) > 0
    ? ` · ${Math.round(Number(localRes.freeDiskBytes) / GiB)}G disk`
    : '';
  const hostRamFree = ramTotalGiB > 0 ? Math.max(0, Math.round((ramAvailGiB / ramTotalGiB) * 1000) / 10) : (dChecks.hostRamFreePct ?? null);
  const execLive = getExecMode() === 'live-cli';
  const barW = cardInnerW >= 80 ? 16 : 10;
  const card3HdrRight = eng.tone === 'amber' ? `${C.amber}○ ${eng.modeLabel}` : `${C.white}${eng.tone === 'sub' ? '◎' : '●'} ${eng.modeLabel}`;
  const urlShort = truncPlain(eng.teciApiUrl.replace(/^https?:\/\//, ''), 30);
  const apiPart = eng.teciApiEnabled
    ? `${eng.teciApiReachable === false ? C.amber : C.white}● ${eng.modeLabel}${RD.muted} (${urlShort})`
    : `${RD.sub}◎ Direct CLIs (TECI Off)`;
  const byoPart = eng.byoLocalEnabled
    ? `${eng.byoLocalReachable ? C.white : C.amber}BYO Local ${eng.byoLocalReachable ? 'Live' : 'Set'}`
    : `${RD.muted}BYO Local OFF`;
  const engineRow1 = `${RD.sub}Engine    ${apiPart}${RD.muted}  ·  ${byoPart}`;
  const ramFacts = [
    `${C.white}${ramUsedGiB}/${ramTotalGiB} GiB${RD.sub}`,
    `${hostCores}c${hostCpuStr}`,
    `ld ${hostLoad}`,
    ...(cardInnerW >= 78 && hostRamFree != null ? [`${hostRamFree}% free`] : []),
    ...(hostDiskStr ? [hostDiskStr.replace(/^ · /, '')] : []),
  ];
  const ramLine = `${RD.sub}Host RAM  ${meterBar(ramRatio, barW, ramBarCol)}${C.bgCard}  ${joinFitting(ramFacts, ' · ', Math.max(12, cardInnerW - 10 - barW - 2))}`;

  // Accurate per-provider usable quota summary (matching Hero & TELogins)
  const tlAccounts = Array.isArray(st.telogins?.accounts) ? st.telogins.accounts.filter((a) => !a.catalog?.placeholder) : [];
  const quotaChunks = PROVIDER_ORDER.map((pid) => {
    const p = st.providers?.[pid];
    if (!p) return null;
    const q = p.quotaRemainingPct == null || !Number.isFinite(Number(p.quotaRemainingPct))
      ? null
      : Math.max(0, Math.min(100, Math.round(Number(p.quotaRemainingPct))));
    const accs = tlAccounts.filter((a) => a.provider === pid && a.enabled && a.catalog?.status !== 'unavailable' && !a.needsSignIn);
    const readyCnt = accs.filter((a) => !a.isLimited && a.health !== 'rate-limited').length;
    const countTag = pid !== 'teci' && accs.length > 0 ? `${RD.muted}(${readyCnt}/${accs.length})` : '';
    const qCol = q === null ? RD.muted : q === 0 ? C.rose : q < 20 ? C.amber : (PROV_COLOR[pid] || C.white);
    return `${PROV_COLOR[pid] || C.white}${BOLD}${p.short}${RST}${C.bgCard} ${qCol}${q === null ? '—' : `${q}%`}${countTag}`;
  }).filter(Boolean);
  const quotaLine = `${RD.sub}Quotas    ${joinFitting(quotaChunks, `${RD.dim} · ${RST}${C.bgCard}`, Math.max(12, cardInnerW - 10))}`;

  const totalLeads = (st.leads || []).length;
  const workingLeads = (st.leads || []).filter((l) => l?.status === 'working').length;
  const fleetModeRaw = resolveParallelismAlias(st.fleetMode || st.fleet?.mode) || 'normal';
  const leadModes = new Set((st.leads || []).filter((l) => l && !l.twinOf).map((l) => `${getLeadParallelism(l)}:${getLeadFleetCustomLimit(l) || ''}`));
  const defaultFleetLabel = st.fleetCustomLimit ? `${PARALLEL_LABELS[fleetModeRaw] || fleetModeRaw} · ${st.fleetCustomLimit}f` : (PARALLEL_LABELS[fleetModeRaw] || fleetModeRaw);
  const fleetMode = leadModes.size > 1 ? `Per-lead (${defaultFleetLabel} def)` : defaultFleetLabel;
  const execPill = execLive ? `${C.bgLit}${C.white}${BOLD} ● LIVE CLI ${RST}` : `${C.bgPill}${RD.sub} ◎ PREVIEW ${RST}`;
  const execRoom = Math.max(8, cardInnerW - 9 - cellLen(execPill) - 2);
  const execParts = (leadsTail) => [
    `${RD.sub}Leads ${C.white}${workingLeads}/${totalLeads}${leadsTail}`,
    `${RD.sub}Fleet ${C.white}${fleetMode}`,
    storeOk ? `${C.mint}✓ Store` : `${C.rose}✗ Store`,
  ];
  const execFacts = [execParts(' active'), execParts('')]
    .map((parts) => parts.join(`${RD.muted} · `)).find((txt) => cellLen(txt) <= execRoom)
    || joinFitting(execParts(''), `${RD.muted} · `, execRoom);
  const execLine = `${RD.sub}Runtime  ${execPill}${C.bgCard}  ${execFacts}`;

  const hwCardStartIdx = allRows.length;
  rawHits.push({ rowIdx: hwCardStartIdx + 4, x1: colOffset + 3, x2: colOffset + W - 3, action: () => openAccountsModal(), label: 'SystemOpenAccounts' });
  const hwRows = [engineRow1, ramLine, quotaLine, execLine];
  allRows.push(...renderCard(W, `${C.white}● ${BOLD}LIVE HARDWARE & ENGINE TELEMETRY`, card3HdrRight, hwRows));

  // Card 4: Shared Cross-Lead Board (always present — scrollable on compact viewports)
  allRows.push(padCell('', W, C.bgMain));
  const boardEntries = Array.isArray(st.board) ? st.board : [];
  const boardTagOf = (b) => String(b.tag || b.kind || 'NOTE').toUpperCase();
  const boardTagW = Math.min(12, Math.max(4, ...boardEntries.slice(0, 6).map((b) => cellLen(boardTagOf(b)))));
  const bRows = boardEntries.slice(0, 6).map((b) => {
    const head = `${RD.muted}${fmtClock(b.at)} ${C.bgPill}${C.white} ${padPlain(truncPlain(boardTagOf(b), boardTagW), boardTagW)} ${RST}${C.bgCard} `;
    return `${head}${RD.text}${truncPlain(b.text, Math.max(16, cardInnerW - cellLen(head)))}`;
  });
  if (bRows.length === 0) bRows.push(`${RD.muted}No cross-lead board events yet · /board <message> to post.`);
  const boardHdrIdx = allRows.length + 1;
  rawHits.push({ rowIdx: boardHdrIdx, x1: colOffset + 3, x2: colOffset + W - 3, action: () => openBoardModal(), label: 'OpenBoardModal' });
  const boardCountLabel = boardEntries.length === 0 ? '0 entries · /board' : `${boardEntries.length} recent · /board`;
  allRows.push(...renderCard(W, `${C.white}● ${BOLD}SHARED CROSS-LEAD BOARD`, `${RD.sub}${boardCountLabel}`, bRows));

  // Viewport slicing with scroll indicator + shortcut bar so nothing is ever silently clipped
  const needsScroll = allRows.length > H;
  const visibleH = needsScroll ? Math.max(1, H - 1) : H;
  const maxScroll = Math.max(0, allRows.length - visibleH);
  ui.systemMaxScroll = maxScroll;
  const scrollTop = Math.max(0, Math.min(maxScroll, ui.scrollOffset || 0));
  if (ui.scrollOffset !== scrollTop) ui.scrollOffset = scrollTop;

  const visibleRows = allRows.slice(scrollTop, scrollTop + visibleH);
  while (visibleRows.length < visibleH) visibleRows.push(padCell('', W, C.bgMain));

  const localHits = [];
  for (const h of rawHits) {
    const rel = h.rowIdx - scrollTop;
    if (rel >= 0 && rel < visibleH) {
      localHits.push({ row: startRow + rel, x1: h.x1, x2: h.x2, action: h.action, label: h.label });
    }
  }

  if (needsScroll) {
    const pauseLbl = doc.enabled === false ? 'Resume' : 'Pause';
    const upArrow = scrollTop > 0 ? '▲' : ' ';
    const dnArrow = scrollTop < maxScroll ? '▼' : ' ';
    const pct = maxScroll > 0 ? Math.round((scrollTop / maxScroll) * 100) : 100;
    const footerLeft = `${C.white}${upArrow}${dnArrow} ${RD.sub}${scrollTop + 1}-${Math.min(allRows.length, scrollTop + visibleH)}/${allRows.length} (${pct}%)`;
    const footerKeys = [
      ...(W >= 96 ? [`${C.white}j/k/PgDn${RD.muted} Scroll · ${C.white}w${RD.muted} Wake · ${C.white}d${RD.muted} Diag · ${C.white}c${RD.muted} Clear · ${C.white}a${RD.muted} Heal · ${C.white}p${RD.muted} ${pauseLbl} · ${C.white}r${RD.muted} Refresh · ${C.white}b${RD.muted} Board`] : []),
      `${C.white}j/k${RD.muted} Scroll · ${C.white}w/d/c/a/p/r/b${RD.muted} Actions`,
      `${C.white}j/k${RD.muted} Scroll`,
    ].find((keys) => cellLen(footerLeft) + cellLen(keys) + 4 <= W) || '';
    const gapW = Math.max(2, W - cellLen(footerLeft) - cellLen(footerKeys) - 4);
    visibleRows.push(padCell(`  ${footerLeft}${' '.repeat(gapW)}${footerKeys}`, W, C.bgMain));
  }

  return { lines: visibleRows.slice(0, H), localHits };
}

// ---------------------------------------------------------------------------
// Rendering — Bottom Control Dock + Targetable Composer
// ---------------------------------------------------------------------------
function renderBottomChrome(W, dockStartRow) {
  const lead = targetLeadForComposer();
  const isAct = (lead?.mode || 'ACT') === 'ACT';
  const effort = lead?.effort || 'high';
  const speed = lead?.speed || 'normal';
  const agents = displayedTeciSize(lead);
  const rows = [];

  // Row 0: Hairline divider
  rows.push(padCell(`${C.borderLo}${'─'.repeat(W)}`, W, C.bgMain));

  // Row 1: Control dock. One value per control; step with the arrows on screen or on the keyboard.
  // The current effort and speed are always visible, at every width.
  const rDock = dockStartRow + 1;
  let dock = `${C.bgDock} `;
  let cx = 2;

  const addSeg = (plain, styled, action, label) => {
    const pw = cellLen(plain);
    if (action && cx + pw - 1 <= W) registerHit(rDock, cx, cx + pw - 1, action, label);
    dock += styled;
    cx += pw;
  };
  const centerIn = (txt, w) => {
    const pad = Math.max(0, w - cellLen(txt));
    const l = Math.floor(pad / 2);
    return `${' '.repeat(l)}${txt}${' '.repeat(pad - l)}`;
  };
  const stepEffort = (d) => stepLeadEffort(lead, d);
  const stepSpeed = (d) => {
    const next = SPEED_MODES[(Math.max(0, SPEED_MODES.indexOf(speed)) + d + SPEED_MODES.length) % SPEED_MODES.length];
    patchTargetLead({ speed: next }, `Speed → ${SPEED_LABELS[next]}`);
  };

  // Mode Ask / Work (strictly 1-cell glyphs so VTE/gnome-terminal never wraps!)
  addSeg(' Ask ', !isAct ? `${C.bgLit}${C.white}${BOLD} Ask ${RST}` : `${C.bgPillLo}${C.muted} Ask ${RST}`, () => patchTargetLead({ mode: 'READ' }, 'Mode → Ask (read-only)'), 'Ask');
  addSeg(' ✦Work ', isAct ? `${C.bgPrimary}${C.inkDark}${BOLD} ✦Work ${RST}` : `${C.bgPillLo}${C.muted} ✦Work ${RST}`, () => patchTargetLead({ mode: 'ACT' }, 'Mode → Work'), 'Work');

  const isHero = ui.view === 'hero';
  const bDim = isHero ? C.dim : RD.muted;
  const bMuted = isHero ? C.muted : RD.sub;
  const bSub = isHero ? C.sub : RD.sub;

  // Fixed-width value fields: stepping never shifts the controls beside them.
  const EFFORT_FIELD = 6;
  const effVal = centerIn(truncPlain(EFFORT_LABELS[effort] || String(effort), EFFORT_FIELD), EFFORT_FIELD);
  const teciActive = isHero || teciApiOn();
  const agPlain = teciActive ? ` − ${agents}n + ` : ' TECI 0n ';
  const palPlain = ' ⌘ Palette ';

  let showAgents = false;
  let showPalette = false;
  let rightW = 0;

  if (isHero) {
    // Keep Hero bottom dock 100% bit-identical to scripts/hero-lock.json
    const SPEED_FIELD = W >= 56 ? 9 : 6;
    const spdVal = centerIn(truncPlain(SPEED_LABELS[speed] || String(speed), SPEED_FIELD), SPEED_FIELD);
    const coreW = (cx - 1) + 3 + (EFFORT_FIELD + 4) + 2 + (SPEED_FIELD + 4);
    showAgents = coreW + 1 + cellLen(agPlain) <= W;
    showPalette = showAgents && coreW + 1 + cellLen(agPlain) + 1 + cellLen(palPlain) <= W;
    rightW = (showAgents ? cellLen(agPlain) : 0) + (showPalette ? 1 + cellLen(palPlain) : 0);
    const showLabels = coreW + 13 + 1 + rightW + 1 <= W;
    const addStepper = (label, value, valueStyle, step, name) => {
      if (showLabels) addSeg(`${label} `, `${C.bgDock}${bDim}${label} `, null, '');
      addSeg('‹ ', `${C.bgDock}${bMuted}‹ `, () => step(-1), `${name}-`);
      addSeg(value, `${valueStyle}${BOLD}${value}${RST}`, () => step(1), name);
      addSeg(' ›', `${C.bgDock}${bMuted} ›`, () => step(1), `${name}+`);
    };
    addSeg(' │ ', `${C.bgDock}${C.borderLo} │ `, null, '');
    addStepper('Effort', effVal, `${C.bgLit}${C.white}`, stepEffort, 'Effort');
    addSeg('  ', `${C.bgDock}  `, null, '');
    addStepper('Speed', spdVal, `${C.bgLit}${bSub}`, stepSpeed, 'Speed');
  } else {
    const leadEfforts = getLeadEfforts(lead);
    const showEffort = leadEfforts.length > 0;
    const rawDisplayEffort = lead?.te?.kind === 'orch'
      ? (lead.te.effort || 'auto')
      : (isDirectTeciLead(lead) ? normalizeTeciEffortUi(lead?.effort) : lead?.effort);
    const effDisplayKey = showEffort
      ? (leadEfforts.includes(rawDisplayEffort) ? rawDisplayEffort : leadEfforts[0])
      : '';
    const workingEffVal = showEffort
      ? centerIn(truncPlain(EFFORT_LABELS[effDisplayKey] || String(effDisplayKey), EFFORT_FIELD), EFFORT_FIELD)
      : '';
    const parLevel = getLeadParallelism(lead);
    const parCustom = getLeadFleetCustomLimit(lead);
    const PAR_FIELD = W >= 96 ? 14 : (W >= 64 ? 10 : 8);
    const parText = parallelismText(parLevel, W < 96, parCustom);
    const parVal = centerIn(truncPlain(parText, PAR_FIELD), PAR_FIELD);
    const stepParallel = (d) => cycleLeadParallelism(d);

    const supportedTiers = getLeadSupportedSpeedTiers(lead);
    const curTier = getLeadSpeedTier(lead);
    const tierPlain = supportedTiers.length > 0
      ? (curTier === 'ultrafast' ? ' ▸Ultra ' : (curTier === 'fast' ? ' ▸Fast ' : ' Std '))
      : '';
    const tierW = tierPlain ? 1 + cellLen(tierPlain) : 0;

    const effPartW = showEffort ? (EFFORT_FIELD + 4) + 2 : 0;
    const labelsExtraW = (showEffort ? 7 : 0) + 6;
    const coreW = (cx - 1) + 3 + effPartW + (PAR_FIELD + 4) + tierW;
    // Non-Hero composer keeps TECI effort strictly in Low/Medium/High and moves raw n / f caps into Offload/Quota Saver.
    showAgents = false;
    showPalette = coreW + 1 + cellLen(palPlain) <= W;
    rightW = showPalette ? cellLen(palPlain) : 0;
    const showLabels = coreW + labelsExtraW + 1 + rightW + 1 <= W;
    const addStepper = (label, value, valueStyle, step, name) => {
      if (showLabels) addSeg(`${label} `, `${C.bgDock}${bDim}${label} `, null, '');
      addSeg('‹ ', `${C.bgDock}${bMuted}‹ `, () => step(-1), `${name}-`);
      addSeg(value, `${valueStyle}${BOLD}${value}${RST}`, () => step(1), name);
      addSeg(' ›', `${C.bgDock}${bMuted} ›`, () => step(1), `${name}+`);
    };
    addSeg(' │ ', `${C.bgDock}${C.borderLo} │ `, null, '');
    if (showEffort) {
      addStepper('Effort', workingEffVal, `${C.bgLit}${C.white}`, stepEffort, 'Effort');
      addSeg('  ', `${C.bgDock}  `, null, '');
    }
    addStepper('Fleet', parVal, `${C.bgLit}${parLevel === 'off' ? RD.muted : C.white}`, stepParallel, 'Fleet');
    if (tierPlain) {
      addSeg(' ', `${C.bgDock} `, null, '');
      const tierStyled = curTier === 'standard'
        ? `${C.bgPill}${RD.sub}${tierPlain}${RST}`
        : `${C.bgAmber}${C.amber}${BOLD}${tierPlain}${RST}`;
      const stepTier = () => {
        const next = supportedTiers[(Math.max(0, supportedTiers.indexOf(curTier)) + 1) % supportedTiers.length];
        setLeadSpeedTier(lead, next);
      };
      addSeg(tierPlain, tierStyled, stepTier, 'SpeedTier');
    }
  }

  // Right side: offload tree size and the palette, when they fit.
  const rem = Math.max(1, W - (cx - 1) - rightW - 1);
  dock += `${C.bgDock}${' '.repeat(rem)}`;
  const agX = cx + rem;
  if (showAgents) {
    if (teciActive) {
      registerHit(rDock, agX, agX + 2, () => stepTeciSize(-1), 'Agents-');
      registerHit(rDock, agX + cellLen(agPlain) - 3, agX + cellLen(agPlain) - 1, () => stepTeciSize(1), 'Agents+');
      dock += `${C.bgPill}${C.white}${BOLD}${agPlain}${RST}`;
    } else {
      registerHit(rDock, agX, agX + cellLen(agPlain) - 1, () => {
        ui.modal = 'offload';
        ui.modalIdx = offloadModalIdx();
        scheduleRender();
      }, 'OffloadSettings');
      dock += `${C.bgPillLo}${RD.muted}${agPlain}${RST}`;
    }
    if (showPalette) {
      const palX = agX + cellLen(agPlain) + 1;
      registerHit(rDock, palX, palX + cellLen(palPlain) - 1, () => openPaletteModal(), 'Palette');
      dock += `${C.bgDock} ${C.bgPill}${bSub}${BOLD}${palPlain}${RST}`;
    }
  } else if (showPalette) {
    registerHit(rDock, agX, agX + cellLen(palPlain) - 1, () => openPaletteModal(), 'Palette');
    dock += `${C.bgPill}${bSub}${BOLD}${palPlain}${RST}`;
  }
  rows.push(padCell(dock, W, C.bgDock));

  // Row 2: Composer Top Border with Target / Side-Unread / Paid Fast-Tier Indicator
  const targetIsSide = ui.composerTarget !== 'main';
  const sideUnreadTotal = !targetIsSide
    ? sideLeads({ forHeroLock: isHero }).reduce((acc, l) => acc + (Number(l.unread) || 0), 0)
    : 0;
  const unreadSuffixPlain = sideUnreadTotal > 0
    ? (W >= 96 ? ` (${sideUnreadTotal} new · Tab)` : ` (${sideUnreadTotal} new)`)
    : '';
  const eq = !isHero && ui.editingQueue ? ui.editingQueue : null;
  const rawTarget = eq
    ? `✎ EDIT QUEUED #${eq.index + 1}/${eq.total} → ${lead?.name || eq.leadId}`
    : lead
    ? (targetIsSide ? `║ SIDE CHAT → ${lead.name}` : `▸ MAIN LEAD → ${lead.name}`)
    : (targetIsSide ? '║ SIDE CHAT · unavailable' : '▸ TEHarness');
  const leadHue = PROV_COLOR[lead?.provider] || C.white;
  const targetCol = eq ? C.amber : leadHue;
  const provShort = ui.server?.providers?.[lead?.provider]?.short || 'TECI';
  const modelTag = lead ? ` ${resolveLeadModel(lead).short}` : '';
  const activeTier = !isHero ? getLeadSpeedTier(lead) : 'standard';
  const tierBillingHint = (!isHero && activeTier !== 'standard')
    ? ` · ${SPEED_TIER_LABELS[activeTier]} (${lead?.provider === 'claude' ? 'usage credits' : 'extra allowance'})`
    : '';
  const toastActive = ui.toast && Date.now() < ui.toastUntil;
  const hiddenQueue = !isHero && targetIsSide && !ui.lastSideColStart ? queuedTurnSummary(lead) : '';
  const targetMeta = targetIsSide && !lead ? 'Tab to switch chats' : hiddenQueue || (provShort + modelTag + tierBillingHint);
  const rawRight = ` ${toastActive ? ui.toast.msg : targetMeta} `;
  const fittedRight = truncPlain(rawRight, Math.max(10, Math.floor(W * 0.48)));
  // Outside the locked Hero screen the rule between the two labels may shrink to one cell before the name is cut.
  const fittedTarget = truncPlain(rawTarget, Math.max(10, W - cellLen(fittedRight) - cellLen(unreadSuffixPlain) - (isHero ? 10 : 7)));
  const unreadSuffixStyled = unreadSuffixPlain ? `${C.amber}${unreadSuffixPlain}${RST}${C.bgMain}` : '';
  const toastCol = toastActive
    ? (ui.toast.tone === 'rose' ? C.rose : (ui.toast.tone === 'amber' ? C.amber : C.white))
    : (tierBillingHint ? C.amber : bMuted);
  const rightMeta = toastActive
    ? `${toastCol}${BOLD}${fittedRight}${RST}`
    : `${toastCol}${fittedRight}`;

  const leftTop = `${C.borderHi}╭─ ${targetCol}${BOLD}${fittedTarget}${RST}${C.bgMain}${unreadSuffixStyled} `;
  const dashCount = Math.max(1, W - cellLen(leftTop) - cellLen(rightMeta) - 2);
  rows.push(padCell(`${leftTop}${C.borderHi}${'─'.repeat(dashCount)}${rightMeta}${C.borderHi}─╮`, W, C.bgMain));

  // Row 3: Composer Input Line with live cursor tracking
  const innerW = Math.max(12, W - 6);
  const placeholder = targetIsSide && !lead ? SIDE_CHAT_CHANGED : targetIsSide
    ? `Message side chat "${lead?.name}", or Tab to return to main…`
    : ((!isHero && !lead)
        ? 'No active leads · Press Alt+N or /new to spawn a lead…'
        : `Message "${lead?.name || 'TEHarness'}"…`);
  let shown;
  if (ui.draft) {
    const pos = Math.max(0, Math.min(ui.draft.length, ui.cursor));
    const normBefore = ui.draft.slice(0, pos).replace(/\r\n?/g, '\n');
    const normAfter = ui.draft.slice(pos).replace(/\r\n?/g, '\n');
    const extraLines = !isHero ? ((normBefore.match(/\n/g) || []).length + (normAfter.match(/\n/g) || []).length) : 0;
    const multiPlain = extraLines > 0 ? ` +${extraLines} ${extraLines === 1 ? 'line' : 'lines'} ` : '';
    const multiW = multiPlain ? cellLen(multiPlain) + 1 : 0;
    const before = normBefore.replace(/\n/g, '↵').replace(/\t/g, '→');
    const after = normAfter.replace(/\n/g, '↵').replace(/\t/g, '→');
    const viewBudget = Math.max(6, innerW - 1 - multiW);
    const visBefore = composerTail(before, Math.floor(viewBudget * 0.75));
    const visAfter = composerHead(after, viewBudget - cellLen(visBefore));
    const textPart = `${C.text}${visBefore}${C.white}${BOLD}▏${RST}${C.bgInput}${C.text}${visAfter}`;
    if (multiPlain && innerW > multiW + 6) {
      const textAreaW = innerW - multiW;
      shown = `${padCell(textPart, textAreaW, C.bgInput)}${C.bgInput} ${C.bgPill}${RD.sub}${multiPlain}${RST}`;
    } else {
      shown = textPart;
    }
  } else {
    shown = `${bDim}${truncPlain(placeholder, innerW)}`;
  }
  const promptGlyph = eq ? `${C.amber}${BOLD}✎` : `${C.white}${BOLD}›`;
  rows.push(padCell(`${C.borderHi}│${C.bgInput} ${promptGlyph}${RST}${C.bgInput} ${padCell(shown, innerW, C.bgInput)} ${C.bgMain}${C.borderHi}│`, W, C.bgMain));

  // Row 4: Dead-Simple Footer Legend
  const hasQueued = !isHero && (lead?.queue?.count || 0) > 0;
  const busyIsQueue = ui.enterBusyMode === 'queue';
  const rawLegend = eq
    ? (eq.total > 1
      ? ' Enter Save edit · ↑/↓ Prev/Next · Esc Cancel '
      : ' Enter Save edit · ↓/Esc Cancel ')
    : !isHero && lead?.status === 'working'
    ? (busyIsQueue
      ? (hasQueued ? ' Enter Queue [Alt+Q→Steer] · ↑ Edit queued · /queue ' : ' Enter Queue [Alt+Q→Steer] · /queue View pending ')
      : lead.steerMode === 'interrupt'
        ? (hasQueued ? ' Enter Steer (interrupt) [Alt+Q→Queue] · ↑ Edit · /queue ' : ' Enter Steer (interrupt) [Alt+Q→Queue] · /queue ')
        : (hasQueued ? ' Enter Steer [Alt+Q→Queue] · ↑ Edit queued · /queue ' : ' Enter Steer [Alt+Q→Queue] · /queue View pending '))
    : isHero
    ? (W >= 96
        ? ' Enter Send · Tab Main⇄Side · Alt+←/→ Effort · ↑/↓ Switch · Shift+Tab Mode · / Menu '
        : ' Enter · Tab Side · Alt+←/→ Effort · ↑/↓ Switch · / Menu ')
    : (W >= 122
        ? ' Enter · ↑/↓ Hist · Shift+↑/↓ Leads · Shift+←/→ Tabs · Alt+←/→ Fleet · Alt+↑/↓ Effort · Tab Side · / Menu '
        : (W >= 96
            ? ' Enter · ↑/↓ Hist · Shift+↑/↓ Leads · Shift+←/→ Tabs · Tab Side · / Menu '
            : ' Enter · Shift+←/→ Tabs · Tab Side · ^B Rail · / Menu '));
  const quitTag = ' /quit ';
  // Whole hints only: the first (what Enter does now) always stays, then the last (the menu or the way out); the
  // ones between are left out from the right until the row fits. The locked Hero screen keeps its footer as it is.
  const fitLegend = (legend, width) => {
    if (isHero || cellLen(legend) <= width) return truncPlain(legend, width);
    const hints = legend.trim().split(' · ');
    const joined = (list) => ` ${list.join(' · ')} `;
    while (hints.length > 2 && cellLen(joined(hints)) > width) hints.splice(hints.length - 2, 1);
    if (cellLen(joined(hints)) <= width) return joined(hints);
    if (hints.length > 1 && cellLen(joined(hints.slice(0, 1))) <= width) return joined(hints.slice(0, 1));
    return truncPlain(legend, width);
  };
  const fittedLegend = fitLegend(rawLegend, Math.max(12, W - cellLen(quitTag) - 6));
  const lDash = Math.max(1, W - cellLen(fittedLegend) - cellLen(quitTag) - 4);
  rows.push(padCell(`${C.borderHi}╰─${bDim}${fittedLegend}${C.borderHi}${'─'.repeat(lDash)}${bDim}${quitTag}${C.borderHi}─╯`, W, C.bgMain));

  return rows;
}

// ---------------------------------------------------------------------------
// Rendering — Floating Unified Slash-Command Action Menu Above Composer
// ---------------------------------------------------------------------------
function overlaySlashPopover(frameRows, W, H, bottomH) {
  if (ui.modal) return frameRows;
  const matches = getMatchingSlashCommands();
  if (!matches.length) return frameRows;

  const selIdx = ((ui.slashIdx % matches.length) + matches.length) % matches.length;
  const maxVis = Math.min(6, matches.length);
  const winStart = Math.max(0, Math.min(matches.length - maxVis, selIdx - Math.floor(maxVis / 2)));
  const visible = matches.slice(winStart, winStart + maxVis);
  const leftX = 2;
  const popW = Math.min(W - leftX, Math.max(44, Math.min(W - 6, 74)));
  const innerW = popW - 4;
  const countTag = matches.length > maxVis ? ` ${selIdx + 1}/${matches.length}` : '';
  const leadProv = targetLeadForComposer()?.provider;
  const provHdr = NATIVE_CLI_PROVIDER_TAGS[leadProv] ? ` · +${NATIVE_CLI_PROVIDER_TAGS[leadProv]}` : '';
  const hdrPlain = [
    ` ⌘ SLASH COMMANDS${provHdr}${countTag} (↑/↓ · Tab/Enter · Esc) `,
    ` ⌘ SLASH COMMANDS${provHdr}${countTag} `,
    ` ⌘ SLASH COMMANDS${countTag} `,
    ` ⌘${countTag} `,
  ].find((hdr) => cellLen(hdr) <= popW - 4) || ' ⌘ ';
  const topDash = Math.max(1, popW - 3 - cellLen(hdrPlain));
  const cmdW = Math.min(18, Math.max(11, ...visible.map((item) => item.cmd.length + 1)));

  const boxRows = [
    `${C.borderHi}${C.bgModal}╭─${C.white}${BOLD}${hdrPlain}${RST}${C.borderHi}${C.bgModal}${'─'.repeat(topDash)}╮${RST}`,
    ...visible.map((item, vi) => {
      const sel = (winStart + vi) === selIdx;
      const rBg = sel ? C.bgModalHi : C.bgModal;
      const ptr = sel ? `${C.white}${BOLD}▸ ` : '  ';
      const cmdCol = sel ? `${C.white}${BOLD}` : (item.native ? C.cyan : RD.text);
      const cmdPart = truncPlain(item.cmd, cmdW).padEnd(cmdW);
      const tagStr = item.native && item.tag ? ` [${item.tag}]` : '';
      const argW = item.native ? 0 : 9;
      const argPart = argW ? truncPlain(item.args || '', argW).padEnd(argW) : '';
      const descW = Math.max(10, innerW - 2 - cmdW - argW - tagStr.length);
      const tagRendered = tagStr ? `${C.muted}${tagStr}` : '';
      const line = `${rBg}${ptr}${cmdCol}${cmdPart}${RST}${rBg}${RD.muted}${argPart}${sel ? RD.text : RD.sub}${truncPlain(item.desc, descW)}${tagRendered}`;
      return `${C.borderHi}${C.bgModal}│ ${padCell(line, innerW, rBg)}${C.bgModal} ${C.borderHi}│${RST}`;
    }),
    `${C.borderHi}${C.bgModal}╰${'─'.repeat(popW - 2)}╯${RST}`,
  ];

  // Anchor bottom of popover directly above composer top border (row H - 3, 0-based)
  const bottomAnchor = Math.max(boxRows.length, H - 3);
  const topY = Math.max(2, bottomAnchor - boxRows.length);
  const out = [...frameRows];
  const shW = Math.max(0, Math.min(2, W - (leftX + popW)));

  for (let i = 0; i < boxRows.length; i++) {
    const ry = topY + i;
    if (ry < 0 || ry >= out.length) continue;
    // Register mouse click hitbox on each visible command row
    if (i >= 1 && i <= visible.length) {
      const picked = visible[i - 1];
      registerHit(ry + 1, leftX + 1, leftX + popW, () => {
        if (picked.cmd === '/queue remove' || picked.cmd === '/native' || (picked.native && picked.needsArg)) {
          ui.draft = picked.cmd === '/native' ? '/native /' : `${picked.cmd} `;
          ui.cursor = ui.draft.length;
          ui.slashIdx = 0;
          scheduleRender();
        } else {
          handleSlashCommand(picked.cmd);
        }
      }, `Slash:${picked.cmd}`);
    }
    const plain = stripAnsi(out[ry]);
    const pre = sliceCells(plain, 0, leftX);
    const post = sliceCells(plain, leftX + popW + shW, W);
    const dropSh = activePaletteMode === 'light' ? bg(206, 211, 222) : bg(3, 3, 5);
    const shR = shW > 0 ? `${dropSh}${' '.repeat(shW)}` : '';
    out[ry] = `${C.bgMain}${C.dim}${pre}${boxRows[i]}${shR}${C.bgMain}${C.dim}${post}${RST}`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering — Shadowed Floating Modals (Spawn / Palette / Offload / Accounts / Help)
// ---------------------------------------------------------------------------
function getPaletteItems() {
  return [
    { label: 'Spawn New Direct Lead (/spawn · Alt+N)',        action: () => { openSpawnModal(); } },
    { label: 'Resume Old Chat (/resume)',                     action: () => { void openResumeModal(); } },
    { label: 'Fork Active Lead (/fork · Alt+F)',              action: () => { ui.modal = null; forkLeadAction(activeLead()); } },
    { label: 'Fork into Side Chat (/fork --side)',            action: () => { ui.modal = null; forkLeadAction(activeLead(), { pinToSide: true }); } },
    { label: 'Switch Active Lead Model (/model · Alt+M)',     action: () => { openModelModal(); } },
    { label: 'Interrupt Running Turn on Target Lead (/stop · Esc)', action: () => { ui.modal = null; interruptLeadAction(targetLeadForComposer()); } },
    { label: 'Close / Remove Active Lead (/close · Alt+X)',   action: () => { ui.modal = null; closeLeadAction(activeLead()); } },
    { label: 'Local TELogins, Drivers & API Key (/accounts · Alt+A)', action: () => { openAccountsModal(); } },
    { label: `Toggle Exec Mode: ${getExecMode() === 'live-cli' ? 'LIVE CLI → Preview' : 'Preview → LIVE CLI'} (/mode · Alt+E)`, action: () => { ui.modal = null; toggleExecMode(); } },
    { label: `Switch Theme (${getThemeMode() === 'light' ? 'Light → Dark' : 'Dark → Light'}) (/theme)`, action: () => { ui.modal = null; setThemeAction(); } },
    { label: `Cycle Lead Fleet Mode (${parallelismText(getLeadParallelism(targetLeadForComposer()), false, getLeadFleetCustomLimit(targetLeadForComposer()))}) (/fleet · Alt+←/→)`, action: () => { ui.modal = null; cycleLeadParallelism(1); } },
    { label: 'Pin / Unpin Single Side Chat (/pin · Alt+P)', action: () => { ui.modal = null; togglePinActiveOrNext(); } },
    { label: `Cycle t(x) Activation Preset (${ui.server?.activationLayer?.preset || 'auto'}) (/tx · Alt+T)`, action: () => { ui.modal = null; cycleTxPreset(); } },
    { label: `Toggle t(x) Risk Context (${ui.server?.activationLayer?.riskContext || 'standard'}) (Alt+R)`, action: () => { ui.modal = null; toggleTxRisk(); } },
    ...(hostedWorkerEnabled() ? [{ label: 'Dispatch Hosted TECI Worker (Alt+D)', action: () => { ui.modal = null; ui.view = 'workers'; dispatchWorker('teci'); } }] : []),
    { label: `Toggle Left Sidebar Rail (${ui.showLeftRail ? 'ON' : 'OFF'}) (/sidebar · Ctrl+B · Alt+L)`, action: () => { ui.modal = null; toggleLeftSidebar(); } },
    { label: `Toggle Side Chat Pane (${ui.showSideChats ? 'ON' : 'OFF'}) (/side · Alt+V · Ctrl+\\)`, action: () => { ui.modal = null; toggleRightSideChat(); } },
    { label: 'Toggle Composer Target: Main ⇄ Side Chat (Tab)', action: () => { ui.modal = null; cycleComposerTarget(); } },
    { label: 'Copy Last Reply (/copy · Alt+C)', action: () => { ui.modal = null; copyLeadContent('last'); } },
    { label: `Toggle Tool & Thinking Trace (${ui.expandToolTrace ? 'Expanded' : 'Collapsed'}) (/trace · Ctrl+O)`, action: () => { ui.modal = null; toggleToolTrace(); } },
    { label: `Toggle Mouse-Select Mode (${ui.mouseSelectMode ? 'ON — Drag Select' : 'OFF — Clicks'}) (/select · F2)`, action: () => { ui.modal = null; toggleMouseSelectMode(); } },
    { label: `Cycle TECI scheduler cap (${displayedTeciSize(targetLeadForComposer())}n) (Alt+S)`, action: () => { ui.modal = null; stepTeciSize(1, true); } },
    { label: `Cycle Quota Saver Fleet cap (${formatFleetCapPill(currentHubFleetCap())}) (Offload)`, action: () => { ui.modal = null; void stepOffloadFleetCap(1); } },
    { label: `Turn TECI API ${teciApiOn() ? 'OFF' : 'ON'} (/offload · Alt+O)`, action: () => { ui.modal = null; toggleTeciApi(); } },
    { label: 'Open TEHarness Collective Field Hero (/hero · Alt+H)', action: () => { ui.modal = null; ui.view = 'hero'; } },
    { label: 'Inspect / Wake Autonomous System Doctor (/doctor · Alt+5)', action: () => { ui.modal = null; ui.view = 'system'; } },
    { label: 'Clear Doctor Provider Cooldowns (/doctor clear)', action: () => { ui.modal = null; runDoctorAction('clear-cooldowns'); } },
    { label: 'Fill Inline TEVault Card (/vault request · Alt+K)', action: () => { ui.modal = null; openVaultRequestForLead(targetLeadForComposer()); } },
    { label: 'Open TEVault (/vault)', action: () => { void handleVaultCommand([]); } },
    { label: 'Open Shared Board (/board)',                    action: () => { openBoardModal(); } },
    { label: 'Computers & Fleet — Toggle Work ⇄ Viewer Only (/computers · /fleet)', action: () => { void openComputersModal(); } },
    { label: 'Passkey Sharing — Per Computer or Per Workspace (/passkey)', action: () => { void openPasskeyModal(); } },
    { label: 'Workspace Isolation — Knowledge, TEVault, TELogins & Encryption (/isolation)', action: () => { void openWorkspaceIsolationModal(); } },
    { label: 'Open Settings: Exec Mode, ACT Perm, Timeout & Theme (/settings · Alt+,)', action: () => { ui.modal = 'settings'; ui.settingsIdx = 0; } },
    { label: 'Keyboard Shortcuts & Help Overlay (/help · F1)', action: () => { openHelpModal(); } },
    { label: 'Select & Copy a Chat Message (/messages · Ctrl+Shift+C)', action: () => { ui.modal = null; openMessageChoices(); } },
    { label: 'Prepare PR for Active Lead (/pr)',              action: () => { ui.modal = null; handleSlashCommand('/pr'); } },
    { label: 'Exit TEHarness (/quit · Ctrl+Esc)',             action: () => { ui.modal = null; cleanupAndExit(0); } },
  ];
}

// ---------------------------------------------------------------------------
// Menu key bar + shared list navigation
// Every menu ends in one pinned key bar. A hint is a [keys, action] pair, listed most important
// first with the way out last. A hint is shown whole or not at all: when the row is too narrow the
// least important hints are dropped (never cut mid-word) and the last one always stays.
// ---------------------------------------------------------------------------
function fitKeyHints(pairs, width, maxRows = 1) {
  const list = (pairs || []).filter((p) => Array.isArray(p) && p[0]);
  if (!list.length || width < 4) return [];
  const hintW = (h) => cellLen(h[0]) + (h[1] ? 1 + cellLen(h[1]) : 0);
  const layout = () => {
    const rows = [[]];
    let used = 0;
    for (const h of list) {
      const row = rows[rows.length - 1];
      const need = (row.length ? 3 : 0) + hintW(h);
      if (row.length && used + need > width) { rows.push([h]); used = hintW(h); }
      else { row.push(h); used += need; }
    }
    return rows;
  };
  let rows = layout();
  while (rows.length > maxRows && list.length > 1) {
    list.splice(list.length - 2, 1);
    rows = layout();
  }
  return rows.slice(0, maxRows).map((row) => truncAnsi(row.map((h) => (
    `${RD.text}${BOLD}${h[0]}${RST}${C.bgModal}${h[1] ? ` ${RD.muted}${h[1]}` : ''}`
  )).join(`${RD.dim} · `), width));
}

// One answer for the movement keys in every list menu: ↑/↓ step and wrap, PgUp/PgDn page and stop
// at the ends, Home/End jump, the mouse wheel steps without wrapping. Returns null for other keys.
function menuNavIndex(name, index, count, page = 0) {
  if (!(count > 0)) return null;
  const cur = Math.max(0, Math.min(count - 1, Number.isFinite(index) ? index : 0));
  const step = Math.max(1, page || Math.max(3, (process.stdout.rows || 36) - 18));
  switch (name) {
    case 'up': return (cur - 1 + count) % count;
    case 'down': return (cur + 1) % count;
    case 'pageup': return Math.max(0, cur - step);
    case 'pagedown': return Math.min(count - 1, cur + step);
    case 'home': return 0;
    case 'end': return count - 1;
    case 'scroll-up': return Math.max(0, cur - 1);
    case 'scroll-down': return Math.min(count - 1, cur + 1);
    default: return null;
  }
}

// The window of a list that is on screen: keeps the selected row inside `room` rows.
function menuWindow(count, selected, room) {
  const size = Math.max(1, Math.min(count, room));
  const start = Math.max(0, Math.min(count - size, selected - Math.floor(size / 2)));
  return { start, size, end: Math.min(count, start + size) };
}

function overlayModal(frameRows, W, H) {
  if (!ui.modal) return frameRows;
  const maxBoxW = (ui.modal === 'resume' || ui.modal === 'add-cli') ? 84
    : (ui.modal === 'spawn' ? 96
    : ((ui.modal === 'accounts' || ui.modal === 'computers' || ui.modal === 'passkey') ? 80
      : (ui.modal === 'help' ? 104 : (ui.modal === 'board' ? 78
        : ((ui.modal === 'vault-card' || ui.modal === 'vault-login' || ui.modal === 'vault') ? 74
          : (ui.modal === 'settings' ? 78 : 70))))));
  const boxW = ui.modal === 'cli-limits' ? Math.min(W - 2, maxBoxW) : Math.min(W - 2, Math.max(40, Math.min(W - 6, maxBoxW)));
  const innerW = boxW - 4;
  const lines = [];
  const rawModalHits = [];
  const addModalHit = (lineIdx, action, cx1 = 0, cx2 = innerW - 1) => {
    rawModalHits.push({ lineIdx, cx1, cx2, action });
  };
  // Shared menu chrome. Every menu is: title row (name left, position or count right), a rule, the
  // body, then a pinned footer (optional info rows + the key bar) that a short terminal never clips.
  let menuKeys = null;
  let menuKeyRows = 1;
  let menuInfo = [];
  const setKeys = (pairs, rows = 1) => { menuKeys = pairs; menuKeyRows = rows; };
  const setInfo = (...rows) => { menuInfo = rows.filter(Boolean); };
  const rule = () => `${RD.borderLo}${'─'.repeat(innerW)}`;
  const pushTitle = (title, status = '', titleStyle = `${C.white}${BOLD}`) => {
    const left = `${titleStyle}${truncPlain(title, innerW)}${RST}`;
    const right = status && cellLen(status) + 2 <= innerW - cellLen(left) ? `${RD.muted}${status}` : '';
    lines.push(`${left}${C.bgModal}${' '.repeat(Math.max(0, innerW - cellLen(left) - cellLen(right)))}${right}`);
    lines.push(rule());
  };
  // Info rows are kept on terminals tall enough to spare them; the key bar always stays.
  const showInfo = H >= 22;
  let infoHidden = false;
  let keyRowsCap = H >= 20 ? 2 : 1;
  // Rows a list of `count` items may use. `fixed` = the menu's other body rows, `info` = its footer
  // info rows. When everything fits, the menu stays clear of the composer dock. A longer list takes
  // the compact box (borders only), then the info rows, then the second key row, before any of its
  // own rows are hidden.
  const listRoom = (count, fixed, info = 0, keyRows = 1) => {
    const keys = 1 + Math.min(keyRows, keyRowsCap);
    const withInfo = keys + (showInfo ? info : 0);
    const clear = (H - 10) - fixed - withInfo;
    if (count <= clear) return Math.max(1, clear);
    const compact = Math.max(4, H - 3) - fixed;
    if (count <= compact - withInfo) return compact - withInfo;
    infoHidden = true;
    if (count <= compact - keys) return compact - keys;
    keyRowsCap = 1;
    return Math.max(1, compact - 2);
  };
  const selRow = (on, text, ptrColor = C.white) => {
    const rowBg = on ? C.bgModalHi : C.bgModal;
    return padCell(`${rowBg}${on ? `${ptrColor}${BOLD} ▸ ` : '   '}${on ? C.white : RD.text}${truncPlain(text, innerW - 3)}`, innerW, rowBg);
  };
  const escHint = () => ['Esc', ui.modalQuery ? 'clear filter' : 'close'];
  const posTag = (index, count) => (count > 0 ? `${index + 1}/${count}` : '');

  if (ui.modal === 'confirm-change' && ui.changeConfirmation) {
    const confirmation = ui.changeConfirmation;
    const title = stripVTControlCharacters(confirmation.title).replace(/[\x00-\x1f\x7f]/g, ' ');
    const details = confirmation.warnings.flatMap((warning) => wrapWords(`• ${warning}`, innerW));
    const visibleRows = Math.max(1, H - 9);
    confirmation.maxOffset = Math.max(0, details.length - visibleRows);
    confirmation.offset = Math.min(confirmation.offset, confirmation.maxOffset);
    pushTitle(title, confirmation.maxOffset ? `${confirmation.offset + 1}-${Math.min(details.length, confirmation.offset + visibleRows)}/${details.length}` : '', `${C.amber}${BOLD}`);
    lines.push(...details.slice(confirmation.offset, confirmation.offset + visibleRows).map((line) => `${RD.text}${line}`));
    setKeys([...(confirmation.maxOffset ? [['↑↓', 'scroll']] : []), ['Y', confirmation.action], ['Esc', 'cancel']]);
  } else if (ui.modal === 'messages') {
    const count = messageChoices.length;
    const sel = Math.max(0, Math.min(count - 1, ui.modalIdx));
    pushTitle('Select a message', posTag(sel, count));
    if (!count) lines.push(`${RD.sub}No messages in this chat yet`);
    const win = menuWindow(count, sel, listRoom(count, 2));
    messageChoices.slice(win.start, win.end).forEach((message, i) => {
      const index = win.start + i;
      addModalHit(lines.length, () => { ui.modalIdx = index; scheduleRender(); });
      lines.push(selRow(index === sel, `${message.role}  ${message.text.replace(/\s+/g, ' ')}`));
    });
    setKeys([['↑↓', 'choose'], ['Enter', 'copy message'], ['Ctrl+Shift+C', 'copy selection'], ['PgUp/PgDn', 'page'], ['Home/End', 'first/last'], ['Esc', 'close']]);
  } else if (ui.modal === 'vault' && vaultView) {
    const { section, offset, data, status } = vaultView;
    const rows = vaultSectionRows(vaultView);
    const page = Math.max(2, H - 14);
    const first = Math.max(0, Math.min(offset, rows.length - page));
    pushTitle('◆ TEVAULT', rows.length ? `${first + 1}–${Math.min(rows.length, first + page)} of ${rows.length}` : '', `${C.mint}${BOLD}`);
    lines.push(vaultModalTabs.map((name, index) => (index === section
      ? `${C.bgLit}${C.white}${BOLD} ${name} ${RST}`
      : `${C.bgPillLo}${RD.muted} ${name} ${RST}`)).join(' '));
    if (status) lines.push(`${RD.sub}${truncPlain(cleanTraceLine(status), innerW)}`);
    if (data && !rows.length) lines.push(`${RD.muted}No entries`);
    lines.push(...rows.slice(first, first + page).map(row => `${RD.text}${truncPlain(cleanTraceLine(row), innerW)}`));
    setKeys([['←/→', 'section'], ['↑↓', 'browse'], ['a', 'add login'], ['r', 'refresh'], ['PgUp/PgDn', 'page'], ['Home/End', 'first/last'], ['Esc', 'close']]);
  } else if (ui.modal === 'vault-login' && vaultDraft) {
    const { keys, fields, index, replace, notifyAgent, reveal, status, messageId } = vaultDraft;
    pushTitle(`◆ TEVAULT · ${replace ? 'UPDATE LOGIN' : 'PROTECTED LOGIN'}`, '', `${C.mint}${BOLD}`);
    lines.push(truncAnsi(`${C.bgMint}${C.mint}${BOLD} OPAQUE ${RST}${C.bgModal} ${RD.sub}Encrypted locally · chat & model never see credentials`, innerW));
    if (messageId) {
      lines.push(`${RD.sub}Site       ${C.white}${BOLD}${truncPlain(cleanTraceLine(fields.site), Math.max(10, innerW - 11))}${RST}`);
    }
    lines.push('');
    const labelW = 11;
    const valW = Math.max(12, innerW - labelW - 5);
    for (const [i, key] of keys.entries()) {
      const sel = i === index;
      const rBg = sel ? C.bgModalHi : C.bgModal;
      const raw = String(fields[key] || '');
      const isSecret = key === 'password';
      const shown = isSecret && !reveal
        ? '•'.repeat(Math.min(raw.length, Math.max(8, valW - 2)))
        : cleanTraceLine(raw);
      const fitted = shown.length > valW - 1 ? `…${shown.slice(-(valW - 2))}` : shown;
      const lbl = `${key[0].toUpperCase() + key.slice(1)}${key === 'label' ? '' : '*'}`;
      const cursor = sel ? `${C.mint}▏${RST}${rBg}` : '';
      const placeholder = !raw ? `${RD.dim}${isSecret ? 'hidden secret' : (key === 'site' ? 'example.com' : (key === 'label' ? 'optional' : 'enter value'))}` : `${C.white}${fitted}`;
      const row = `${rBg}${sel ? `${C.mint}${BOLD}▸ ` : '  '}${sel ? `${C.white}${BOLD}` : RD.sub}${lbl.padEnd(labelW)}${RST}${rBg}${placeholder}${cursor}`;
      lines.push(padCell(row, innerW, rBg));
    }
    lines.push('');
    const toggleItems = [
      `${replace ? `${C.mint}[x]` : `${RD.muted}[ ]`} ${RD.sub}Replace existing (Ctrl+U)`,
      ...(messageId ? [`${notifyAgent ? `${C.mint}[x]` : `${RD.muted}[ ]`} ${RD.sub}Notify agent (Ctrl+N)`] : []),
      `${reveal ? `${C.amber}[shown]` : `${RD.muted}[masked]`} ${RD.sub}Peek (Ctrl+R)`,
    ];
    lines.push(truncAnsi(toggleItems.join(`  ${RD.dim}·  `), innerW));
    if (status) {
      const stCol = /Saving|Encrypting/i.test(status) ? C.mint : C.amber;
      lines.push(`${stCol}${truncPlain(cleanTraceLine(status), innerW)}${RST}`);
    }
    setKeys([['Tab/↑↓', 'field'], ['Enter', 'save'], ['Ctrl+V', 'paste'], ['Esc', 'cancel']]);
  } else if (ui.modal === 'vault-card' && vaultDraft && vaultDraft.card) {
    const { card, fieldDefs, fields, index, notifyAgent, reveal, status } = vaultDraft;
    pushTitle(`◆ TEVAULT · ${card.kind === 'answers' ? 'OPAQUE ANSWERS' : 'OPAQUE CAPTURE'}`, `${index + 1}/${fieldDefs.length}`, `${C.mint}${BOLD}`);
    const titleStr = card.site
      ? `${C.white}${BOLD}${cleanTraceLine(card.title)}${RST}${C.bgModal} ${RD.muted}· ${RD.sub}${cleanTraceLine(card.site)}`
      : `${C.white}${BOLD}${cleanTraceLine(card.title)}${RST}`;
    lines.push(truncAnsi(titleStr, innerW));
    if (card.note) {
      lines.push(`${RD.sub}${truncPlain(cleanTraceLine(card.note), innerW)}`);
    }
    lines.push(truncAnsi(`${C.bgMint}${C.mint}${BOLD} OPAQUE ${RST}${C.bgModal} ${RD.sub}Encrypted in TEVault · chat & model never see entered values`, innerW));
    lines.push('');

    const maxVisibleFields = Math.max(3, Math.min(fieldDefs.length, Math.floor((H - 16) / 2)));
    const scroll = Math.max(0, Math.min(
      Math.max(0, fieldDefs.length - maxVisibleFields),
      Math.min(vaultDraft.scroll || 0, index),
    ));
    const adjScroll = index >= scroll + maxVisibleFields ? index - maxVisibleFields + 1 : scroll;
    vaultDraft.scroll = adjScroll;
    const visibleDefs = fieldDefs.slice(adjScroll, adjScroll + maxVisibleFields);
    if (adjScroll > 0) lines.push(`${RD.muted}  ▲ ${adjScroll} earlier field${adjScroll === 1 ? '' : 's'}`);

    for (let vi = 0; vi < visibleDefs.length; vi++) {
      const fi = adjScroll + vi;
      const f = visibleDefs[vi];
      const sel = fi === index;
      const rBg = sel ? C.bgModalHi : C.bgModal;
      const reqMark = f.required ? `${C.mint}*` : '';
      const badge = f.type === 'select'
        ? ` ${RD.muted}[←/→ pick]`
        : (f.secret ? ` ${RD.muted}[secret]` : '');
      const lblLine = `${rBg}${sel ? `${C.mint}${BOLD}▸ ` : '  '}${sel ? `${C.white}${BOLD}` : RD.sub}${truncPlain(cleanTraceLine(f.label), Math.max(12, innerW - 18))}${reqMark}${RST}${rBg}${badge}`;
      lines.push(padCell(lblLine, innerW, rBg));

      if (f.type === 'select' && Array.isArray(f.options)) {
        const curVal = fields[f.key];
        const pills = f.options.map(opt => (opt === curVal
          ? `${C.bgPrimary}${C.inkDark}${BOLD} ${opt} ${RST}`
          : `${C.bgPillLo}${RD.muted} ${opt} ${RST}`)).join(`${rBg} `);
        lines.push(padCell(`${rBg}    ${truncAnsi(pills, Math.max(12, innerW - 4))}`, innerW, rBg));
      } else {
        const raw = String(fields[f.key] || '');
        const valW = Math.max(12, innerW - 6);
        const shown = f.secret && !reveal
          ? '•'.repeat(Math.min(raw.length, Math.max(8, valW - 2)))
          : cleanTraceLine(raw);
        const fitted = shown.length > valW - 1 ? `…${shown.slice(-(valW - 2))}` : shown;
        const cursor = sel ? `${C.mint}▏${RST}${rBg}` : '';
        const valDisp = raw
          ? `${C.white}${fitted}`
          : `${RD.dim}${truncPlain(cleanTraceLine(f.placeholder || (f.secret ? 'masked input' : 'type value')), valW - 1)}`;
        lines.push(padCell(`${rBg}    ${valDisp}${cursor}`, innerW, rBg));
      }
    }
    const belowCnt = fieldDefs.length - (adjScroll + visibleDefs.length);
    if (belowCnt > 0) lines.push(`${RD.muted}  ▼ ${belowCnt} more field${belowCnt === 1 ? '' : 's'}`);
    lines.push('');
    const optsRow = [
      `${notifyAgent ? `${C.mint}[x]` : `${RD.muted}[ ]`} ${RD.sub}Notify agent with ref (Ctrl+N)`,
      `${reveal ? `${C.amber}[shown]` : `${RD.muted}[masked]`} ${RD.sub}Peek secrets (Ctrl+R)`,
    ].join(`  ${RD.dim}·  `);
    lines.push(truncAnsi(optsRow, innerW));
    if (status) {
      const stCol = /Saving|Encrypting/i.test(status) ? C.mint : C.amber;
      lines.push(`${stCol}${truncPlain(cleanTraceLine(status), innerW)}${RST}`);
    }
    setKeys([['Tab/↑↓', 'field'], ['←/→', 'pick'], ['Enter', 'next / save'], ['Ctrl+S', 'save'], ['Ctrl+U', 'clear field'], ['Esc', 'cancel']]);
  } else if (ui.modal === 'workspace-files' && folderPicker) {
    lines.push(...folderPicker.lines(H).map(line => truncPlain(line, innerW)));
  } else if (ui.modal === 'workspace-list') {
    const items = [...getWorkspacesList(), ...terminalTesiWorkspaces].map(ws => (ws.name || ws.id) + (ws.managedBy === 'tesi' ? ' · TECI' : ''));
    const sel = Math.max(0, Math.min(items.length - 1, Number(ui.workspaceIndex) || 0));
    pushTitle('Workspaces', posTag(sel, items.length));
    if (!items.length) lines.push(`${RD.sub}No workspaces yet · press n to add one`);
    const win = menuWindow(items.length, sel, listRoom(items.length, 2));
    items.slice(win.start, win.end).forEach((label, i) => {
      const index = win.start + i;
      addModalHit(lines.length, () => { ui.workspaceIndex = index; scheduleRender(); });
      lines.push(selRow(index === sel, label));
    });
    setKeys([['↑↓', 'select'], ['Enter', 'open/edit'], ['s', 'switch'], ['n', 'new local'], ['i', 'details'],
      ...(terminalTesiHome ? [['f', 'files'], ['t', 'open TECI']] : []), ['Esc', 'close']]);
  } else if (ui.modal === 'workspace-edit') {
    const d = ui.workspaceDraft;
    const managed = d.ws?.managedBy === 'tesi';
    const scopesLocked = workspaceConnectorScopesLocked(d.ws, d.isolationMode);
    const scopeHint = scopesLocked ? '(locked by isolation)' : '(←/→)';
    const items = managed ? [] : ['Name: ' + d.name, 'Folder setup: ' + ({keep: d.ws ? 'Keep current folders' : 'Add folders later', existing: 'Use existing folder', new: 'Create new folder'}[d.folderMode]) + ' (←/→)', 'Folder path: ' + (d.folderMode === 'keep' ? '—' : d.path), ...d.hosts.map(h => {
      const attached = d.attached.has(h.id);
      const permission = attached ? (d.attached.get(h.id) ? 'workers allowed' : 'viewer only') : '';
      return `[${attached ? 'x' : ' '}] ${h.name || h.id} ${permission}${h.id === d.computerId ? ' · primary' : ''}`;
    }), `Knowledge: ${scopesLocked ? 'Isolated per workspace' : ({ host: 'Shared host (live sync)', synced: 'Synced workspace (global rules + projects)', isolated: 'Isolated per workspace' }[d.knowledgeMode || 'host'] || 'Shared host')} ${scopeHint}`, `Isolation: ${({ standard: 'Standard', 'encrypted-folder': 'Fenced Folder + key (not encrypted on disk)', 'microvm-luks2': 'MicroVM + LUKS2' })[d.isolationMode] || d.isolationMode} (←/→)`, `TEVault: ${scopesLocked ? 'Workspace-only vault' : ({ shared: 'Shared user vault', workspace: 'Workspace-only vault', off: 'Off (disabled)' }[d.vaultScope || (d.isolatedVault ? 'workspace' : 'shared')] || 'Shared user vault')} ${scopeHint}`, `Passkey: ${({ inherit: 'Follow hub scope', on: 'Allowed in this workspace', off: 'Blocked in this workspace' })[d.passkeySharing || 'inherit'] || 'Follow hub scope'} (←/→)`, `Computer Cards: ${({ auto: 'Auto (MicroVM when ready)', microvm: 'MicroVM only (strict KVM)', 'host-isolated': 'Isolated host browser', off: 'Disabled' }[d.computerCardIsolation || 'auto'] || 'Auto')} (←/→)`, `Folder Access: ${scopesLocked || d.folderAccess === 'workspace' ? 'Workspace folders only' : 'Easy access (any folder)'} ${scopeHint}`, `Cross-Computer: ${scopesLocked ? 'Workspace computers only' : ({ shared: 'All online computers', workspace: 'Workspace computers only', local: 'This computer only' }[d.crossComputerAccess || 'workspace'] || 'Workspace computers only')} ${scopeHint}`, `Board & MCPs: ${scopesLocked || d.boardSharing === 'workspace' ? 'Workspace-only' : 'Shared (easy access)'} ${scopeHint}`];
    items.push(...workspaceFolders(d.ws).map(f => `Folder: ${f.name || f.path} · ${d.ws?.computers?.find(c => c.computerId === f.computerId)?.name || f.computerId}`),
      ...workspacePeople(d.ws).map(person => 'Workspace access: ' + person));
    if (managed && tesiWorkspaceUrl(d.ws)) items.push(tesiWorkspaceUrl(d.ws));
    const sel = Math.max(0, Math.min(items.length - 1, d.index));
    pushTitle(managed ? `${d.name} · managed in TECI` : d.ws ? 'Edit workspace' : 'New workspace', posTag(sel, items.length));
    const win = menuWindow(items.length, sel, listRoom(items.length, 2, 0, 2));
    items.slice(win.start, win.end).forEach((label, i) => lines.push(selRow(win.start + i === sel, label)));
    const hostCount = managed ? 0 : d.hosts.length;
    const onHost = !managed && sel >= 3 && sel < 3 + hostCount;
    const onFolder = !managed && sel >= 11 + hostCount && sel < 11 + hostCount + workspaceFolders(d.ws).length;
    setKeys(managed
      ? [['↑↓', 'select'], ['Enter', 'open TECI workspace'], ['Esc', 'close']]
      : [['↑↓/Tab', 'select'], ['Enter', 'save'],
        ...(onHost ? [['Space', 'attach'], ['w', 'allow workers'], ['p', 'set primary']] : []),
        ...(onFolder ? [['s', 'move active lead here'], ['l', 'new lead here']] : []),
        ...(sel === 0 || sel === 2 ? [['Type', 'edit'], ['Ctrl+U', 'clear']] : []),
        ...(sel === 1 || (sel >= 3 + hostCount && sel < 11 + hostCount) ? [['←/→', 'change']] : []),
        ['Esc', 'cancel']], 2);
  } else if (ui.modal === 'workspace-isolation' && ui.isolationDraft) {
    const d = ui.isolationDraft;
    const encLabels = {
      standard: 'Standard (host disk)',
      'encrypted-folder': 'Fenced Folder + workspace key (local)',
      'microvm-luks2': 'MicroVM + LUKS2 (encrypted at rest)',
    };
    const pkLabels = { inherit: 'Follow hub scope', on: 'Allowed in workspace', off: 'Blocked in workspace' };
    const wsCount = Array.isArray(ui.server?.workspaces) ? ui.server.workspaces.length : 1;
    const compNames = (d.computers || []).map((c) => c.name || c.id).join(', ');
    const items = [
      `Workspace: ${d.wsName}${wsCount > 1 ? ' (←/→)' : ''}`,
      `Knowledge: ${d.knowledgeMode === 'isolated' ? 'Isolated per workspace' : 'Shared host'} ${d.locked?.knowledge ? '(locked)' : '(←/→)'}`,
      `TEVault:   ${d.tevaultMode === 'isolated' ? 'Isolated per workspace' : 'Shared host'} ${d.locked?.tevault ? '(locked)' : '(←/→)'}`,
      `TELogins:  ${d.teloginsMode === 'workspace' ? `Workspace allowlist (${d.selectedAccounts.size} seats)` : 'All accounts across paired computers'} (←/→)`,
      `Encryption: ${encLabels[d.encryptionMode] || d.encryptionMode} (←/→)`,
      `Passkey:   ${pkLabels[d.passkeySharing || 'inherit'] || 'Follow hub scope'} (←/→)`,
    ];
    if (d.teloginsMode === 'workspace' && Array.isArray(d.accounts) && d.accounts.length > 0) {
      for (const acc of d.accounts) {
        const checked = d.selectedAccounts.has(acc.id);
        items.push(`  [${checked ? 'x' : ' '}] ${acc.label || acc.id} (${acc.provider} · ${acc.computerId || 'local'})`);
      }
    }
    const sel = Math.max(0, Math.min(items.length - 1, d.index));
    pushTitle(`◈ WORKSPACE ISOLATION — ${d.wsName}`, posTag(sel, items.length));
    if (compNames) lines.push(`  ${RD.sub}Systems: ${compNames}${d.loading ? ' · loading…' : ''}`);
    const win = menuWindow(items.length, sel, listRoom(items.length, compNames ? 3 : 2, 0, 2));
    items.slice(win.start, win.end).forEach((label, i) => lines.push(selRow(win.start + i === sel, label)));
    setKeys([['↑↓/Tab', 'select'], ['←/→/Space', 'change'], ['Enter', 'save'], ['Esc', 'cancel']], 2);
  } else if (ui.modal === 'spawn' && !getAllowedDispatchWorkerComputersForLead(ui.spawnScope).length) {
    const choices = spawnWorkspaceChoices();
    const wsRow = spawnWorkspaceRow(innerW, (_f, lbl) => `${C.white}${BOLD}▸ ${C.white}${lbl.padEnd(10)}`, choices);
    pushTitle('◈ SPAWN DIRECT LEAD');
    if (wsRow) lines.push(wsRow);
    lines.push(...spawnComputerRows(innerW, `  ${RD.sub}${'Computer:'.padEnd(10)}`, `${C.amber}No direct lead host`, []));
    setKeys([...(choices.length > 1 ? [['←/→', 'choose another workspace']] : []), ['Esc', 'close']]);
  } else if (ui.modal === 'spawn') {
    const comps = getAllowedDispatchWorkerComputersForLead(ui.spawnScope);
    const cIdx = ((ui.spawnComputerIdx % comps.length) + comps.length) % comps.length;
    const comp = comps[cIdx] || { id: 'local', name: 'This computer', status: 'online' };
    const vendors = getSpawnVendorsForComputer(comp);
    const vIdx = ((ui.spawnProviderIdx % vendors.length) + vendors.length) % vendors.length;
    const vendor = vendors[vIdx] || vendors[0];
    const provModels = vendor.models || getProviderModels(vendor.provider);
    const mIdx = ((ui.spawnModelIdx % provModels.length) + provModels.length) % provModels.length;
    const chosenModel = provModels[mIdx] || provModels[0];
    const accounts = spawnAccountChoices(ui.server?.telogins?.accounts, comp, vendor.provider, chosenModel?.id);
    const efforts = getModelEfforts(chosenModel);
    const eIdx = efforts.length ? ((ui.spawnEffortIdx % efforts.length) + efforts.length) % efforts.length : 0;
    const wsVal = comp.id === 'auto' ? 'Workspace folder on selected computer' : 'Default folder';
    const fieldW = Math.max(18, innerW - 16);
    const curField = spawnFields(accounts).includes(ui.spawnField) ? ui.spawnField : 'name';
    const rowLead = (f, lbl) => `${curField === f ? `${C.white}${BOLD}▸ ` : '  '}${curField === f ? C.white : RD.sub}${lbl.padEnd(10)}`;
    const wsRow = spawnWorkspaceRow(innerW, rowLead, spawnWorkspaceChoices());
    const renderPillWindow = spawnPillWindow;

    const pickBudget = Math.max(20, innerW - 21);
    const compRow = renderPillWindow(
      comps, cIdx, pickBudget,
      (c) => `● ${c.name || c.id}`,
      (c) => `${C.bgLit}${C.white}${BOLD} ● ${c.name || c.id} ${RST}`,
      (c) => `${C.bgPillLo}${RD.muted} ${c.name || c.id} ${RST}`
    );
    const vendRow = renderPillWindow(
      vendors, vIdx, pickBudget,
      (v) => v.short,
      (v) => `${PROV_BG[v.provider] || C.bgLit}${PROV_COLOR[v.provider] || C.white}${BOLD} ${v.short} ${RST}`,
      (v) => `${C.bgPillLo}${RD.muted} ${v.short} ${RST}`
    );
    const modRow = renderPillWindow(
      provModels, mIdx, pickBudget,
      (m) => m.short || m.label,
      (m) => `${C.bgLit}${C.white}${BOLD} ${m.short || m.label} ${RST}`,
      (m) => `${C.bgPillLo}${RD.muted} ${m.short || m.label} ${RST}`
    );
    const effRow = efforts.length > 0
      ? efforts.map((ef, i) => (
          i === eIdx
            ? `${C.bgLit}${C.white}${BOLD} ${EFFORT_LABELS[ef] || ef} ${RST}`
            : `${C.bgPillLo}${RD.muted} ${EFFORT_LABELS[ef] || ef} ${RST}`
        )).join(' ')
      : `${C.bgPillLo}${RD.muted} Default (fixed by model) ${RST}`;

    const nameFocus = curField === 'name';
    const wsFocus = curField === 'folder';
    const nameTxt = ui.spawnName
      ? `${C.white}${BOLD}${truncPlain(ui.spawnName, fieldW - 1)}${nameFocus ? `${C.white}▏` : ''}`
      : `${RD.muted}${truncPlain('Automatic name', fieldW - 1)}${nameFocus ? `${C.white}▏` : ''}`;
    const wsTxt = ui.spawnWorkspace
      ? `${C.white}${wsFocus ? BOLD : ''}${truncPlain(ui.spawnWorkspace, fieldW - 1)}${wsFocus ? `${C.white}▏` : ''}`
      : `${RD.muted}${truncPlain(wsVal, fieldW - 1)}${wsFocus ? `${C.white}▏` : ''}`;
    const isActSpawn = ui.spawnMode !== 'READ';
    const modeRow = `${!isActSpawn ? `${C.bgLit}${C.white}${BOLD} Ask ${RST}` : `${C.bgPillLo}${RD.muted} Ask ${RST}`} ${isActSpawn ? `${C.bgPrimary}${C.inkDark}${BOLD} ✦Work ${RST}` : `${C.bgPillLo}${RD.muted} ✦Work ${RST}`}  ${RD.muted}· ${ui.spawnPinSide ? `${C.white}║ Pin Side` : `${RD.sub}▸ Main`} ${RD.muted}(^S)`;

    pushTitle('◈ SPAWN DIRECT LEAD', `${vendor.label}${vendor.protocol ? ` · ${vendor.protocol}` : ''}`);
    // Exact Twin Order: Workspace -> Computer -> Vendor -> Model -> Effort -> Name -> Folder -> Mode
    if (wsRow) lines.push(wsRow);
    lines.push(...spawnComputerRows(innerW, rowLead('computer', 'Computer:'), `${compRow} ${RD.muted}(←/→)`, comps));
    lines.push(`${rowLead('vendor',   'Vendor:')}${vendRow} ${RD.muted}(←/→)`);
    lines.push(`${rowLead('model',    'Model:')}${modRow} ${RD.muted}(←/→)`);
    lines.push(`${rowLead('effort',   'Effort:')}${effRow}`);
    if (accounts.length || ui.spawnAccountId) {
      const selected = accounts.find(account => account.id === ui.spawnAccountId);
      const label = selected?.label || (ui.spawnAccountId ? 'Subscription unavailable' : 'Automatic (failover)');
      lines.push(`${rowLead('account', 'Account:')}${truncPlain(label, fieldW)} ${RD.muted}(←/→)`);
    }
    lines.push(`${rowLead('name',     'Name:')}${C.bgInput} ${padCell(nameTxt, fieldW, C.bgInput)} ${RST}`);
    lines.push(`${rowLead('folder',   'Folder:')}${C.bgInput} ${padCell(wsTxt, fieldW, C.bgInput)} ${RST}`);
    lines.push(`${rowLead('mode',     'Mode:')}${modeRow}`);
    setKeys([['↑↓/Tab', 'field'], ['←/→', 'change'], ['Enter', 'create'], ['Ctrl+S', 'pin to side'], ['Ctrl+U', 'clear text'], ['Esc', 'cancel']]);
  } else if (ui.modal === 'model') {
    const lead = activeLead();
    const prov = resolveLeadProviderInfo(lead);
    const pCol = PROV_COLOR[lead?.provider] || C.white;
    const { items: allItems, groups } = getAllModelPickerItems(lead);
    const items = filterModelPickerItems(allItems, ui.modalQuery);
    const selIdx = items.length ? ((ui.modalIdx % items.length) + items.length) % items.length : 0;
    const selItem = items[selIdx] || null;
    pushTitle('◈ SWITCH LEAD MODEL', ui.modalQuery ? `${items.length}/${allItems.length} matched` : posTag(selIdx, items.length));
    const leadHead = `${RD.sub}Lead: ${C.white}${BOLD}${truncPlain(lead?.name || 'Active Lead', Math.max(12, innerW - 34))}${RST}${C.bgModal}  ${pCol}${BOLD}● ${prov.short}${RST}${C.bgModal}`;
    const leadTail = ` ${RD.muted}→ cross-vendor handoff`;
    lines.push(cellLen(leadHead + leadTail) <= innerW ? leadHead + leadTail : truncAnsi(leadHead, innerW));

    // Vendor quick-jump pill bar
    const gBar = groups.map((g, gi) => {
      const act = selItem && selItem.groupIdx === gi;
      const gCol = PROV_COLOR[g.provider] || C.white;
      return act
        ? `${PROV_BG[g.provider] || C.bgLit}${gCol}${BOLD} ● ${g.short} ${RST}`
        : `${C.bgPillLo}${RD.muted} ${g.short} ${RST}`;
    }).join(' ');
    lines.push(truncAnsi(gBar, innerW));

    // Type-to-filter live search bar
    const qFieldW = Math.max(16, innerW - 10);
    const qTxt = ui.modalQuery
      ? `${C.white}${BOLD}${truncPlain(ui.modalQuery, qFieldW - 1)}${C.white}▏`
      : `${RD.muted}${truncPlain('Type to filter models or vendors…', qFieldW)}`;
    lines.push(`${RD.sub}Filter: ${C.bgInput} ${padCell(qTxt, qFieldW, C.bgInput)} ${RST}`);
    lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);

    if (items.length === 0) {
      lines.push(`${RD.muted}  No matching models for "${truncPlain(ui.modalQuery, Math.max(10, innerW - 32))}" (Esc clears filter)`);
    } else {
      const win = menuWindow(items.length, selIdx, listRoom(items.length, 6, 1));
      const winStart = win.start;
      const visItems = items.slice(win.start, win.end);
      visItems.forEach((it, vi) => {
        const i = winStart + vi;
        const sel = i === selIdx;
        const rowBg = sel ? C.bgModalHi : C.bgModal;
        const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
        const itCol = PROV_COLOR[it.provider] || C.white;
        const dot = it.customKind === 'custom-cli' ? '▸' : (it.customKind === 'api-key' ? '◆' : '●');
        const vBadge = `${itCol}${BOLD}${dot} ${it.providerShort.padEnd(4)}${RST}${rowBg}`;
        const showShort = innerW >= 52;
        const lblW = showShort ? Math.max(16, Math.min(26, innerW - 34)) : Math.max(10, Math.min(26, innerW - 20));
        const shortBadge = showShort ? `${C.bgPill}${sel ? C.white : RD.sub} ${truncPlain(it.short, 13).padEnd(13)} ${RST}${rowBg} ` : '';
        const activeTag = it.isCurrent ? `${C.white}${BOLD}✓ Active${RST}` : '';
        const rowStr = `${rowBg}${ptr}${vBadge} ${sel ? `${BOLD}${C.white}` : RD.text}${truncPlain(it.label, lblW).padEnd(lblW)}${RST}${rowBg} ${shortBadge}${activeTag}`;
        addModalHit(lines.length, () => {
          ui.modal = null;
          ui.modalQuery = '';
          if (lead && it) selectLeadTarget(lead, it);
          scheduleRender();
        });
        lines.push(padCell(rowStr, innerW, rowBg));
      });
    }

    setInfo(`${RD.muted}${truncPlain('Switching vendor resets session & hands off context · /use <agent>', innerW)}`);
    setKeys([['↑↓', 'choose'], ['Enter', 'switch'], ['Type', 'filter'], ['←/→', 'vendor'], ['PgUp/PgDn', 'page'], ['Home/End', 'first/last'], escHint()]);
  } else if (ui.modal === 'palette') {
    const allItems = getPaletteItems();
    const items = filterPaletteItems(allItems, ui.modalQuery);
    const selIdx = items.length ? ((ui.modalIdx % items.length) + items.length) % items.length : 0;
    pushTitle('⌘ COMMAND PALETTE', ui.modalQuery ? `${items.length}/${allItems.length} matched` : posTag(selIdx, items.length));
    const qFieldW = Math.max(16, innerW - 10);
    const qTxt = ui.modalQuery
      ? `${C.white}${BOLD}${truncPlain(ui.modalQuery, qFieldW - 1)}${C.white}▏`
      : `${RD.muted}${truncPlain('Type to filter commands…', qFieldW)}`;
    lines.push(`${RD.sub}Filter: ${C.bgInput} ${padCell(qTxt, qFieldW, C.bgInput)} ${RST}`);
    lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);
    if (items.length === 0) {
      lines.push(`${RD.muted}  No matching commands for "${truncPlain(ui.modalQuery, Math.max(10, innerW - 34))}" (Esc clears filter)`);
    } else {
      const win = menuWindow(items.length, selIdx, listRoom(items.length, 4));
      const visItems = items.slice(win.start, win.end);
      const parts = visItems.map((it) => splitPaletteLabel(it.label));
      visItems.forEach((it, vi) => {
        const i = win.start + vi;
        const sel = i === selIdx;
        const rowBg = sel ? C.bgModalHi : C.bgModal;
        addModalHit(lines.length, () => {
          ui.modalIdx = i;
          ui.modalQuery = '';
          it.action();
          scheduleRender();
        });
        const keys = innerW >= 44 ? truncPlain(parts[vi].keys, Math.max(0, innerW - 30)) : '';
        const name = truncPlain(parts[vi].name, Math.max(8, innerW - 4 - (keys ? cellLen(keys) + 2 : 0)));
        const gap = Math.max(1, innerW - 4 - cellLen(name) - cellLen(keys));
        lines.push(padCell(`${rowBg}${sel ? `${C.white}${BOLD} ▸ ` : '   '}${sel ? '' : RD.sub}${name}${RST}${rowBg}${' '.repeat(gap)}${sel ? RD.text : RD.muted}${keys}`, innerW, rowBg));
      });
    }
    setKeys([['↑↓', 'choose'], ['Enter', 'run'], ['Type', 'filter'], ['PgUp/PgDn', 'page'], ['Home/End', 'first/last'], escHint()]);
  } else if (ui.modal === 'resume') {
    const allItems = Array.isArray(ui.archivedChats) ? ui.archivedChats : [];
    const items = filterArchivedChatsList(allItems, ui.modalQuery);
    const selIdx = items.length ? ((ui.modalIdx % items.length) + items.length) % items.length : 0;
    const selItem = items[selIdx] || null;
    pushTitle('↺ RESUME OLD CHAT', ui.modalQuery ? `${items.length}/${allItems.length} matched`
      : (allItems.length ? `${selIdx + 1}/${allItems.length} closed chat${allItems.length === 1 ? '' : 's'}` : ''));
    const qFieldW = Math.max(16, innerW - 10);
    const qTxt = ui.modalQuery
      ? `${C.white}${BOLD}${truncPlain(ui.modalQuery, qFieldW - 1)}${C.white}▏`
      : `${RD.muted}${truncPlain('Filter by title, model, workspace, or computer…', qFieldW)}`;
    lines.push(`${RD.sub}Filter: ${C.bgInput} ${padCell(qTxt, qFieldW, C.bgInput)} ${RST}`);
    lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);

    if (ui.archivedChatsLoading && allItems.length === 0) {
      lines.push(`${C.bgModal}${RD.sub}  Loading closed chats…`);
    } else if (ui.archivedChatsError && allItems.length === 0) {
      lines.push(`${C.bgModal}${C.rose}  ${truncPlain(ui.archivedChatsError, innerW - 2)}`);
    } else if (allItems.length === 0) {
      lines.push(`${C.bgModal}${RD.sub}  No closed chats saved yet.`);
      lines.push(`${C.bgModal}${RD.muted}  ${truncPlain('Closing a lead (/close or Alt+X) records its title, model, workspace, computer & history here.', innerW - 2)}`);
    } else if (items.length === 0) {
      lines.push(`${C.bgModal}${RD.muted}  No matching chats for "${truncPlain(ui.modalQuery, Math.max(10, innerW - 34))}" (Esc clears filter)`);
    } else {
      const twoLine = H >= 24 && listRoom(items.length * 2, 4, 2) >= Math.min(4, items.length * 2);
      const availRows = listRoom(items.length * (twoLine ? 2 : 1), 4, 2);
      const win = menuWindow(items.length, selIdx, twoLine ? Math.floor(availRows / 2) : availRows);
      const winStart = win.start;
      const visItems = items.slice(win.start, win.end);
      visItems.forEach((it, vi) => {
        const i = winStart + vi;
        const sel = i === selIdx;
        const rowBg = sel ? C.bgModalHi : C.bgModal;
        const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
        const itCol = PROV_COLOR[it.provider] || C.white;
        const pCode = shortProviderCode(it.provider, it.customProviderLabel);
        const mShort = it.modelShort || it.modelLabel || it.model || pCode;
        const age = formatShortAge(it.closedAt || it.lastMessageAt || it.updatedAt);
        const msgStr = `${it.messageCount || 0} msgs${age ? ` · ${age}` : ''}`;
        const modelTagPlain = `● ${pCode} ${mShort}`;
        const rightBudget = Math.min(Math.floor(innerW * 0.56), cellLen(modelTagPlain) + cellLen(msgStr) + 4);
        const titleBudget = Math.max(10, innerW - 4 - rightBudget);
        const titleTxt = truncPlain(it.title || it.name || it.id, titleBudget);
        const modelStr = truncPlain(mShort, Math.max(8, rightBudget - cellLen(pCode) - cellLen(msgStr) - 6));
        const leftPart = `${rowBg}${ptr}${sel ? `${BOLD}${C.white}` : RD.text}${titleTxt}${RST}${rowBg}`;
        const rightPart = `${itCol}${BOLD}● ${pCode}${RST}${rowBg} ${sel ? C.white : RD.sub}${modelStr}${RST}${rowBg} ${RD.muted}${msgStr}${RST}`;
        const gap = Math.max(1, innerW - cellLen(leftPart) - cellLen(rightPart));
        addModalHit(lines.length, () => { ui.modalIdx = i; void resumeArchivedChatAction(it, { pinToSide: false }); });
        lines.push(padCell(`${leftPart}${rowBg}${' '.repeat(gap)}${rightPart}`, innerW, rowBg));
        if (twoLine) {
          const wsName = it.workspaceName || workspaceBasename(it.workspace || '') || 'Default';
          const compName = it.computerName || 'This computer';
          const folderPart = it.workspace ? ` · ${it.workspace}` : '';
          const sessTag = it.hasNativeSession ? ' · session' : '';
          const metaPlain = `${wsName} · ${compName}${folderPart}${sessTag}`;
          lines.push(padCell(`${rowBg}   ${RD.muted}${truncPlain(metaPlain, innerW - 4)}${RST}`, innerW, rowBg));
        }
      });
    }

    if (selItem) {
      const mFull = [selItem.providerLabel || selItem.provider, selItem.modelLabel || selItem.model, selItem.effort].filter(Boolean).join(' · ');
      const wsFull = [selItem.workspaceName || 'Workspace', selItem.computerName || 'This computer', selItem.workspace].filter(Boolean).join(' · ');
      const sessLbl = selItem.hasNativeSession ? 'Native session' : 'History + handoff';
      setInfo(`${C.bgModal}${RD.sub}${truncPlain(`Model: ${mFull}  (${sessLbl})`, innerW)}`,
        `${C.bgModal}${RD.muted}${truncPlain(`Where: ${wsFull}${selItem.preview ? `  ·  "${selItem.preview}"` : ''}`, innerW)}`);
    }
    setKeys([['↑↓', 'choose'], ['Enter', 'resume'], ['Ctrl+S', 'resume in side'], ['Type', 'filter'], ['Ctrl+R', 'refresh'], ['PgUp/PgDn', 'page'], escHint()]);
  } else if (ui.modal === 'needs') {
    const items = needsAttention(ui.server);
    const selected = Math.min(ui.modalIdx, Math.max(0, items.length - 1));
    pushTitle('Needs you', items.length ? `${selected + 1}/${items.length} waiting` : '');
    if (!items.length) lines.push(`${RD.sub}Nothing needs you`);
    const win = menuWindow(items.length, selected, listRoom(items.length, 2));
    for (const [offset, item] of items.slice(win.start, win.end).entries()) {
      const index = win.start + offset;
      addModalHit(lines.length, () => { ui.modalIdx = index; void openNeedsItem(item); });
      lines.push(selRow(index === selected, `${index + 1}. ${needsLabel(item)}`, C.amber));
    }
    setKeys([['↑↓', 'select'], ['Enter', 'open'], ['PgUp/PgDn', 'page'], ['Esc', 'close']]);
  } else if (ui.modal === 'needs-item') {
    const item = needsAttention(ui.server).find(row => row.key === focusedNeed?.key);
    pushTitle('Needs you', item?.kind === 'approval' ? 'approval' : '');
    lines.push(...wrapWords(item ? needsDetails(ui.server, item) : 'This item has cleared', innerW).map(line => `${RD.text}${line}`));
    setKeys([...(item?.kind === 'approval' ? [['a', 'approve'], ['d', 'deny']] : []), ['Esc', 'back to lead']]);
  } else if (ui.modal === 'queue') {
    const items = ui.queueItems;
    const sel = items.length ? Math.max(0, Math.min(items.length - 1, ui.modalIdx)) : 0;
    const win = menuWindow(items.length, sel, listRoom(items.length, 2));
    pushTitle('Message queue', items.length ? `${win.start + 1}–${win.end} of ${items.length}` : '');
    if (!items.length) lines.push(`${RD.sub}${queueDialog?.loading ? 'Loading queue…' : 'No messages queued'}`);
    items.slice(win.start, win.end).forEach((item, index) => {
      const idx = win.start + index;
      const selected = idx === sel;
      const rowBg = selected ? C.bgModalHi : C.bgModal;
      const ptr = selected ? `${C.white}${BOLD} ▸ ` : '   ';
      const rowText = queueRowText(idx + 1, item.displayLabel || item.text, item.statusLine, Math.max(12, innerW - 3));
      addModalHit(lines.length, () => { ui.modalIdx = idx; scheduleRender(); });
      lines.push(padCell(`${rowBg}${ptr}${selected ? C.white : RD.text}${rowText}${RST}`, innerW, rowBg));
    });
    setKeys(items.length
      ? [['↑↓', 'select'], ['Enter/e', 'edit'], ['d', 'remove'], ['[ ]', 'reorder'], ['c', 'clear all'], ['PgUp/PgDn', 'page'], ['Esc', 'close']]
      : [['Esc', 'close']]);
  } else if (ui.modal === 'board') {
    const entries = Array.isArray(ui.server?.board) ? ui.server.board : [];
    const selIdx = entries.length ? ((ui.modalIdx % entries.length) + entries.length) % entries.length : 0;
    pushTitle('◈ SHARED CROSS-LEAD BOARD', entries.length ? `${selIdx + 1}/${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}` : '');
    if (entries.length === 0) {
      lines.push('');
      lines.push(`  ${RD.sub}◎ No shared board entries yet.`);
      lines.push(`  ${RD.muted}${truncPlain('Type /board <message> to post a note visible across all leads & GUI.', Math.max(16, innerW - 2))}`);
      lines.push('');
    } else {
      const win = menuWindow(entries.length, selIdx, Math.floor(listRoom(entries.length * 3, 2) / 3));
      const winStart = win.start;
      const visEntries = entries.slice(win.start, win.end);
      visEntries.forEach((b, vi) => {
        const i = winStart + vi;
        const sel = i === selIdx;
        const rowBg = sel ? C.bgModalHi : C.bgModal;
        const ptr = sel ? `${C.white}${BOLD}▸ ` : '  ';
        const clock = fmtClock(b.at) || '--:--';
        const tag = String(b.tag || b.kind || 'NOTE').toUpperCase().slice(0, 9);
        const author = String(b.author || b.provider || 'operator');
        const aCol = PROV_COLOR[b.provider] || C.white;
        const headPrefix = `${ptr}${RD.muted}${clock} ${C.bgPill}${C.white}${BOLD} ${tag.padEnd(9)} ${RST}${rowBg} ${aCol}${BOLD}${truncPlain(author, 16)}${RST}${rowBg}`;
        const rawTxt = cleanTraceLine(b.text || '');
        const wrapped = wrapWords(rawTxt || '(empty)', Math.max(14, innerW - 6));
        lines.push(padCell(headPrefix, innerW, rowBg));
        for (const wl of wrapped.slice(0, 2)) {
          lines.push(padCell(`${rowBg}    ${sel ? C.white : RD.text}${wl}`, innerW, rowBg));
        }
      });
    }
    setKeys([...(entries.length > 1 ? [['↑↓', 'browse'], ['PgUp/PgDn', 'page'], ['Home/End', 'first/last']] : []), ['/board <msg>', 'post'], ['Enter/Esc', 'close']]);
  } else if (ui.modal === 'offload') {
    const teciOnNow = teciApiOn();
    const curPreset = ui.server?.activationLayer?.preset || 'auto';
    const presetLabel = TX_PRESETS.find((p) => p.id === curPreset)?.label || curPreset;
    const hubCap = currentHubFleetCap();
    const effN = displayedTeciSize(targetLeadForComposer());
    const savedN = savedTeciNodesPref();
    const offloadRows = [
      {
        label: `TECI API: ${teciOnNow ? 'ON (Free)' : 'OFF'}`,
        desc: teciOnNow ? 'Free hosted TECI takes checkable tasks; per-request depth uses Effort (low/med/high)' : 'Every worker runs on your CLI subscriptions (0n TECI scheduler cap)',
        act: () => void setOffloadMode(teciOnNow ? 'off' : 'on'),
      },
      {
        label: `Quota Saver Mode: ${presetLabel}`,
        desc: 'Cycle t(x) activation preset: Quota Saver / Auto t(x) / Max Frontier',
        act: () => cycleTxPreset(),
      },
      {
        label: `Fleet Agent Cap (f): ${formatFleetCapPill(hubCap)}`,
        desc: hubCap ? `Hub-wide Fleet cap pinned to ${hubCap}f (←/→ steps f(x), 1f..32f; /fleet 12f for custom)` : 'Dynamic f(x) hardware-aware Fleet sizing (←/→ pins 1f..32f cap)',
        act: () => void stepOffloadFleetCap(1),
      },
      {
        label: `TECI Scheduler Cap (n): ${teciOnNow ? `${effN}n` : `0n (saved ${savedN}n)`}`,
        desc: 'Max simultaneous TECI workers in Quota Saver (never caps frontier agents; effort sets per-request depth)',
        act: () => stepTeciSize(1, true),
      },
    ];
    pushTitle('◈ QUOTA SAVER & OFFLOAD', teciOnNow ? `${formatFleetCapPill(hubCap)} · ${effN}n` : `${formatFleetCapPill(hubCap)} · 0n`);
    setKeys([['↑↓', 'row'], ['←/→/Space', 'change'], ['Enter', 'apply & close'], ['Esc', 'close']]);
    const selRow = ((ui.modalIdx % offloadRows.length) + offloadRows.length) % offloadRows.length;
    offloadRows.forEach((row, i) => {
      const sel = i === selRow;
      addModalHit(lines.length, () => { ui.modalIdx = i; row.act(); });
      lines.push(sel
        ? `${C.bgModalHi}${C.white}${BOLD} ▸ ${row.label}`
        : `${C.bgModal}${RD.text}   ${row.label}`);
      lines.push(`${C.bgModal}     ${RD.muted}${truncPlain(row.desc, innerW - 5)}`);
    });
  } else if (ui.modal === 'accounts') {
    const tl = getTeloginsModel();
    const winTag = ui.usageWindow === '5h' ? '5h' : '7d';
    const eng = tl.engine;
    const accts = tl.accounts;
    const selIdx = accts.length ? ((ui.modalIdx % accts.length) + accts.length) % accts.length : 0;
    const selAcct = accts[selIdx] || null;
    const anyLimited = accts.some((a) => a.isLimited);
    const hasDetailRow = Boolean(selAcct && (selAcct.isLimited || selAcct.profileDir || selAcct.note || (selAcct.computerId && selAcct.computerId !== 'local')));
    // On a short terminal the block under the list gives up its optional rows (Security, Add Any,
    // BYO Local) before any account is hidden.
    let blockRows = 4 + (H > 24 ? 1 : 0);
    const acctFixed = () => 4 + (hasDetailRow ? 1 : 0) + blockRows;
    while (blockRows > 2 && accts.length > Math.max(4, H - 3) - acctFixed() - (1 + Math.min(2, keyRowsCap))) blockRows -= 1;
    const acctWin = menuWindow(accts.length, selIdx, listRoom(accts.length, acctFixed(), 0, 2));
    const winStart = acctWin.start;
    const visAccts = accts.slice(acctWin.start, acctWin.end);
    pushTitle('◈ LOCAL TELOGINS & TECI API', posTag(selIdx, accts.length));
    setKeys(ui.apiKeyEditing
      ? [['Enter', 'save key'], ['Ctrl+U', 'clear'], ['Esc', 'cancel']]
      : [['↑↓', 'select'], ['Space', 'on/off'], ['[ ]', 'priority'], ['k', 'API key'],
        ...(anyLimited ? [['l', 'clear limit']] : []),
        ['w', winTag === '5h' ? 'show 7d usage' : 'show 5h usage'], ['r', 'test CLIs'], ['e', 'exec mode'], ['t', 'TECI API'],
        ...(selAcct?.isCustom ? [['d', 'remove']] : []), ['x', 'clear key'], ['Esc', 'close']], 2);

    const wide = innerW >= 74;
    const hasProfiles = accts.some((a) => a.profileDir || a.quotaPct == null);
    // Narrow menus keep what the keys act on (quota, priority, ON/OFF): the driver text goes first
    // (its status dot stays), then the quota meter (the percentage stays).
    const showStat = innerW >= 64;
    const showBar = innerW >= 46;
    const statW = wide ? 14 : 12;
    const barW = wide ? 10 : (showStat ? 8 : 6);
    const midColW = showBar ? barW + 5 : 4;
    const baseNameW = wide ? 21 : (showStat ? 15 : Math.max(4, Math.min(15, innerW - 23 - midColW)));
    const acctNameNeed = Math.max(0, ...accts.map((a) => cellLen(`${a.name}${(a.computerId && a.computerId !== 'local') ? ` @${a.computerId}` : ''}`)));
    const acctRowSpare = Math.max(0, innerW - (baseNameW + midColW + 23 + (showStat ? statW + 1 : 0)));
    const nameW = Math.min(Math.max(baseNameW, acctNameNeed), baseNameW + acctRowSpare);
    const midColHdr = !showBar ? winTag : (anyLimited ? `${winTag} / RESET` : (hasProfiles && tl.honest ? 'PROFILE' : `QUOTA ${winTag}`));
    lines.push(`${RD.muted}   ${'CLI'.padEnd(6)} ${'PROVIDER'.padEnd(nameW)} ${showStat ? `${'DRIVER / VER'.padEnd(statW + 2)} ` : '  '}${truncPlain(midColHdr, midColW).padEnd(midColW)} ${showBar ? 'PRIORITY' : 'PRIO'}`);

    const fmtCompactProfile = (dir, budget) => {
      if (!dir) return 'default profile';
      if (cellLen(dir) <= budget) return dir;
      const parts = dir.split(/[\\/]/).filter(Boolean);
      const tail = parts[parts.length - 1] || dir;
      const shortTail = `…/${tail}`;
      return cellLen(shortTail) <= budget ? shortTail : truncPlain(tail, budget);
    };

    visAccts.forEach((a, vi) => {
      const i = winStart + vi;
      const sel = !ui.apiKeyEditing && i === selIdx;
      const rowBg = sel ? C.bgModalHi : C.bgModal;
      const col = PROV_COLOR[a.provider] || C.white;
      const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
      const badge = a.isCustom
        ? `${C.bgLit}${C.white}${BOLD}[${truncPlain(a.short, 3).padEnd(3)}]${RST}${rowBg} `
        : `${col}${BOLD}● ${a.short.padEnd(4)}${RST}${rowBg}`;
      const detIcon = !a.enabled ? `${RD.dim}○` : (a.isLimited ? `${C.amber}▲` : (a.detected ? `${C.white}●` : `${C.amber}○`));
      const detTxt = truncPlain(a.statusText, statW).padEnd(statW);
      const detStyled = a.isLimited ? `${C.amber}${BOLD}${detTxt}${RST}${rowBg}` : `${RD.sub}${detTxt}`;
      let midCell;
      if (a.isLimited) {
        const resetLbl = a.limitedResetText ? `resets ${a.limitedResetText}` : 'rate-limited';
        midCell = `${C.amber}${truncPlain(resetLbl, midColW).padEnd(midColW)}${rowBg}`;
      } else if (a.quotaWindowMissing) {
        midCell = `${RD.dim}${truncPlain(showBar ? `no ${winTag} window` : '—', midColW).padEnd(midColW)}`;
      } else if (a.quotaPct != null) {
        const qPct = `${String(a.quotaPct).padStart(3)}%`;
        midCell = showBar ? `${meterBar(a.quotaPct / 100, barW, col, C.bgPillLo)}${rowBg} ${RD.sub}${qPct}` : `${RD.sub}${qPct}`;
      } else {
        const profTxt = fmtCompactProfile(a.profileDir, midColW);
        midCell = `${RD.sub}${truncPlain(profTxt, midColW).padEnd(midColW)}`;
      }
      const statePill = a.enabled
        ? `${C.bgLit}${C.white}${BOLD} ON  ${RST}`
        : `${C.bgPillLo}${RD.muted} OFF ${RST}`;
      const prio = `${RD.muted}#${String(a.priority).padEnd(2)}`;
      const remoteSuffix = (a.computerId && a.computerId !== 'local') ? ` @${a.computerId}` : '';
      const dispName = truncPlain(`${a.name}${remoteSuffix}`, nameW).padEnd(nameW);
      addModalHit(lines.length, () => { ui.modalIdx = i; void toggleTeloginAccount(a); });
      lines.push(`${rowBg}${ptr}${badge} ${sel ? `${BOLD}${C.white}` : RD.text}${dispName}${rowBg} ${detIcon} ${showStat ? `${detStyled} ` : ''}${midCell} ${prio} ${statePill}`);
    });

    if (hasDetailRow) {
      const detailParts = [
        selAcct.isLimited ? `▲ LIMITED${selAcct.limitedResetText ? ` · resets ${selAcct.limitedResetText}` : ''} · press l to clear limit` : null,
        selAcct.computerId && selAcct.computerId !== 'local' ? `Computer: @${selAcct.computerId}` : null,
        selAcct.profileDir ? `Profile: ${selAcct.profileDir}` : null,
        selAcct.note ? selAcct.note : null,
      ].filter(Boolean).join(' · ');
      const detailCol = selAcct.isLimited ? C.amber : RD.sub;
      lines.push(`${RD.muted}  ▸ ${detailCol}${truncPlain(detailParts, Math.max(20, innerW - 4))}`);
    }

    lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);
    const apiBadge = eng.localGpuLive
      ? `${C.bgLocal}${C.local}${BOLD} ● Local GPU (${tl.localSeats}s) ${RST}`
      : (eng.teciApiEnabled
          ? (eng.teciApiReachable === false
              ? `${C.bgAmber}${C.amber}${BOLD} ○ TECI API Offline ${RST}`
              : `${C.bgLit}${C.white}${BOLD} ● ${eng.modeLabel} ${RST}`)
          : (tl.honest
              ? `${C.bgPill}${RD.sub} ◎ Direct CLIs (TECI Off) ${RST}`
              : `${C.bgLit}${C.white}${BOLD} ● TECI Free ${RST}`));
    const isLiveCli = getExecMode() === 'live-cli';
    const execBadge = isLiveCli
      ? `${C.bgLit}${C.white}${BOLD} ● LIVE CLI ${RST}`
      : `${C.bgPill}${RD.sub} ◎ PREVIEW ${RST}`;
    const urlShort = truncPlain(eng.teciApiUrl.replace(/^https?:\/\//, ''), 24);
    const apiRowWide = `${C.white}${BOLD}✦ TECI API:${RST}${C.bgModal} ${apiBadge}${C.bgModal} ${RD.muted}(t)${C.bgModal}  ${RD.sub}Exec:${RST}${C.bgModal} ${execBadge}${C.bgModal} ${RD.muted}(e)`;
    const apiRowTight = `${C.white}${BOLD}✦ API:${RST}${C.bgModal} ${apiBadge}${C.bgModal} ${RD.muted}(t)${C.bgModal} ${RD.sub}Exec:${RST}${C.bgModal} ${execBadge}${C.bgModal} ${RD.muted}(e)`;
    const apiRowBare = `${C.white}${BOLD}✦ API:${RST}${C.bgModal} ${apiBadge}${C.bgModal} ${RD.sub}Exec:${RST}${C.bgModal} ${execBadge}`;
    lines.push([apiRowWide, apiRowTight, apiRowBare].find((row) => cellLen(row) <= innerW) || truncAnsi(apiRowBare, innerW));
    const byoBadge = eng.byoLocalEnabled
      ? (eng.byoLocalReachable ? `${C.white}● Live (${truncPlain(eng.byoLocalModel || eng.byoLocalUrl, 22)})` : `${C.amber}○ Enabled (${truncPlain(eng.byoLocalUrl || 'url', 20)})`)
      : `${RD.muted}OFF (optional Ollama/OpenAI URL)`;
    if (blockRows >= 3) lines.push(`${RD.sub}  BYO Local: ${joinFitting([byoBadge, `${RD.muted}${eng.teciApiEnabled ? urlShort : 'TECI Off'}`], `${RD.muted} · `, Math.max(12, innerW - 13))}`);
    if (ui.apiKeyEditing) {
      const fieldW = Math.max(20, innerW - 26);
      const maskedDraft = maskApiKeyDraft(ui.apiKeyDraft);
      const inputShown = maskedDraft
        ? `${C.white}${BOLD}${truncPlain(maskedDraft, fieldW - 1)}${C.white}▏`
        : `${RD.muted}Type or paste TECI_API_KEY…${C.white}▏`;
      lines.push(`${C.white}${BOLD}▸ API Key:${RST}${C.bgModal} ${C.bgInput} ${padCell(inputShown, fieldW, C.bgInput)} ${RST}${C.bgModal} ${C.white}Enter${RD.muted}/${C.amber}Esc`);
    } else {
      const keyInfo = tl.keyConfigured
        ? joinFitting([`${C.white}✓ Configured${tl.keyMasked ? ` (${tl.keyMasked})` : ''}`, `${C.white}k${RD.muted} update`, `${C.amber}x${RD.muted} clear`], `${RD.muted} · `, Math.max(12, innerW - 13))
        : ([
          `${C.amber}Key required${RD.muted} · ${C.white}${BOLD}k${RST}${C.bgModal}${RD.muted} set key · free: ${C.cyan}toolsenabled.ai/account/#teci-api`,
          `${C.amber}Key required${RD.muted} · ${C.white}${BOLD}k${RST}${C.bgModal}${RD.muted} set key`,
        ].find((txt) => cellLen(txt) <= innerW - 13) || `${C.amber}Key required`);
      lines.push(`${RD.sub}  API Key:   ${keyInfo}`);
    }
    const extraBins = (tl.detectedExtraClis || []).filter((c) => c && c.installed).map((c) => c.bin || c.id).slice(0, 4);
    const addHint = extraBins.length > 0
      ? `/add-api <lbl> <url> <model> [key] · /add-cli (found: ${extraBins.join(',')})`
      : '/add-api <label> <baseUrl> <model> [key] · /add-cli <label> <cmd> [args]';
    const acctToastActive = ui.toast && Date.now() < ui.toastUntil;
    const acctToastCol = acctToastActive
      ? (ui.toast.tone === 'rose' ? C.rose : (ui.toast.tone === 'amber' ? C.amber : C.white))
      : RD.muted;
    const acctToastLine = acctToastActive
      ? `  ${acctToastCol}${BOLD}▸ ${truncPlain(ui.toast.msg, Math.max(20, innerW - 4))}${RST}`
      : null;
    const addRow = `${RD.muted}  Add Any:   ${truncPlain(addHint, Math.max(20, innerW - 13))}`;
    if (blockRows >= 4) lines.push(acctToastLine || addRow);
    else if (acctToastLine && !ui.apiKeyEditing) lines[lines.length - 1] = acctToastLine;
    if (blockRows >= 5) lines.push(`${RD.muted}  Security:  Local TELogins · zero vendor OAuth token reads.`);
  } else if (ui.modal === 'add-cli') {
    const stAdd = ui.addCliState || { vendor: 'all', loading: false, adding: false, candidates: [], note: '' };
    const items = Array.isArray(stAdd.candidates) ? stAdd.candidates : [];
    const selIdx = items.length ? ((ui.modalIdx % items.length) + items.length) % items.length : 0;
    const vTitle = stAdd.vendor === 'all' ? 'ALL VENDORS' : String(stAdd.vendor || 'all').toUpperCase();
    pushTitle(`◈ ADD CLI — ${vTitle}`, stAdd.loading ? 'scanning…' : `${items.length} found`);
    lines.push(`${RD.muted}  Cross-platform search (PATH + Desktop Apps + Homebrew/nvm/Bun/Volta)`);
    lines.push(rule());
    if (stAdd.loading) {
      lines.push(`${C.amber}  Scanning installed ${vTitle} CLIs…`);
    } else if (!items.length) {
      lines.push(`${RD.sub}  ${truncPlain(stAdd.note || 'No matching CLI binaries found on this computer.', Math.max(20, innerW - 4))}`);
      lines.push(`${RD.muted}  Tip: install a CLI or run /add-cli <label> <command> [args]`);
    } else {
      const room = listRoom(items.length, 4);
      const win = menuWindow(items.length, selIdx, room);
      for (let i = win.start; i < win.end; i++) {
        const it = items[i];
        const sel = i === selIdx;
        const rowBg = sel ? C.bgLit : C.bgModal;
        const badge = it.alreadyAdded ? `${C.mint}✓ Added` : `${C.cyan}+ Add`;
        const tag = `${String(it.bin || it.vendor).padEnd(7)} [${it.source || 'PATH'}]`;
        const rightW = cellLen(badge) + 2;
        const pathBudget = Math.max(12, innerW - 4 - cellLen(tag) - 2 - rightW);
        const pathTxt = truncPlain(it.path || '', pathBudget);
        const leftTxt = `${sel ? `${C.white}${BOLD}▸ ` : '  '}${C.white}${BOLD}${tag}${RST}${rowBg}  ${RD.sub}${pathTxt}`;
        const gap = Math.max(1, innerW - cellLen(leftTxt) - cellLen(badge) - 1);
        lines.push(padCell(`${rowBg}${leftTxt}${' '.repeat(gap)}${badge} `, innerW, rowBg));
      }
    }
    if (stAdd.note) {
      lines.push(rule());
      lines.push(`${C.white}  ${truncPlain(stAdd.note, Math.max(20, innerW - 4))}`);
    }
    setKeys([...(items.length ? [['↑↓', 'choose'], ['Enter', 'add selected'], ['a', 'add all']] : []), ['r', 'rescan'], escHint()]);
  } else if (ui.modal === 'help') {
    // Every shortcut, grouped. One column on a narrow terminal, two newspaper columns on a wide one.
    // ↑/↓, PgUp/PgDn, Home/End scroll; typing filters (keys, action or section name).
    const all = helpRows(ui.modalQuery);
    const cols = innerW >= 99 ? 2 : 1;
    const colW = cols === 2 ? Math.floor((innerW - 3) / 2) : innerW;
    const keyW = Math.min(18, Math.max(6, ...all.map((row) => (row.keys ? cellLen(row.keys) : 0))));
    const perCol = listRoom(Math.ceil(all.length / cols), 4);
    const pageRows = perCol * cols;
    const maxTop = Math.max(0, all.length - pageRows);
    const top = Math.max(0, Math.min(maxTop, ui.modalIdx));
    ui.helpMaxTop = maxTop;
    ui.helpPage = Math.max(1, pageRows - 1);
    const shown = all.slice(top, top + pageRows);
    pushTitle('◈ TEHARNESS TUI — KEYBOARD SHORTCUTS', ui.modalQuery
      ? `${all.filter((row) => row.keys).length} matched`
      : (maxTop > 0 ? `${top + 1}–${top + shown.length} of ${all.length}` : ''));
    const qFieldW = Math.max(16, innerW - 10);
    const qTxt = ui.modalQuery
      ? `${C.white}${BOLD}${truncPlain(ui.modalQuery, qFieldW - 1)}${C.white}▏`
      : `${RD.muted}${truncPlain('Type to find a shortcut…', qFieldW)}`;
    lines.push(`${RD.sub}Filter: ${C.bgInput} ${padCell(qTxt, qFieldW, C.bgInput)} ${RST}`);
    lines.push(rule());
    const cell = (row) => {
      if (!row) return '';
      if (!row.keys) return row.head ? `${C.white}${BOLD}${truncPlain(row.head, colW)}${RST}${C.bgModal}` : '';
      const kCol = row.tone === 'rose' ? C.rose : (row.tone === 'amber' ? C.amber : RD.text);
      return `${kCol}${BOLD}${truncPlain(row.keys, keyW).padEnd(keyW)}${RST}${C.bgModal} ${RD.sub}${truncPlain(row.desc, Math.max(4, colW - keyW - 1))}`;
    };
    if (!all.length) lines.push(`${RD.muted}  No shortcut matches "${truncPlain(ui.modalQuery, Math.max(10, innerW - 34))}" (Esc clears filter)`);
    const usedRows = cols === 2 ? Math.ceil(shown.length / 2) : shown.length;
    for (let r = 0; r < usedRows; r++) {
      lines.push(cols === 2
        ? `${padCell(cell(shown[r]), colW, C.bgModal)}${C.bgModal} ${RD.borderLo}│${C.bgModal} ${padCell(cell(shown[usedRows + r]), colW, C.bgModal)}`
        : cell(shown[r]));
    }
    setKeys([...(maxTop > 0 ? [['↑↓', 'scroll'], ['PgUp/PgDn', 'page'], ['Home/End', 'top/bottom']] : []), ['Type', 'filter'], ['F1', 'close'], escHint()]);
  } else if (ui.modal === 'computers') {
    const rows = Array.isArray(ui.computersModalData) && ui.computersModalData.length
      ? ui.computersModalData
      : buildComputersModalRows();
    const selIdx = rows.length ? ((ui.modalIdx % rows.length) + rows.length) % rows.length : 0;
    const selRow = rows[selIdx] || null;
    const workCnt = rows.filter((r) => r.policyAllowWorkers !== false).length;
    const viewerCnt = rows.length - workCnt;
    pushTitle('◈ COMPUTERS & FLEET ROLE', `${workCnt} work · ${viewerCnt} viewer-only`);
    if (ui.computersModalError) {
      lines.push(`${C.rose}${truncPlain(ui.computersModalError, innerW)}`);
    }
    const compWin = menuWindow(rows.length, selIdx, listRoom(rows.length, 5 + (ui.computersModalError ? 1 : 0), 0, 2));
    const winStart = compWin.start;
    const visRows = rows.slice(compWin.start, compWin.end);
    visRows.forEach((row, vi) => {
      const idx = winStart + vi;
      const sel = idx === selIdx;
      const rBg = sel ? C.bgModalHi : C.bgModal;
      const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
      const busy = ui.computersModalBusyId === row.id;
      const policyAllow = row.policyAllowWorkers !== false;
      const effectiveAllow = row.allowWorkers !== false;
      const pillPlain = busy
        ? ' SAVING '
        : (!policyAllow ? ' VIEWER ONLY ' : (effectiveAllow ? ' WORK COMPUTER ' : ' WORK* (DEV OFF) '));
      const pill = busy
        ? `${C.bgPill}${RD.muted}${pillPlain}${RST}${rBg}`
        : (!policyAllow
          ? `${C.bgPillLo}${C.amber}${BOLD}${pillPlain}${RST}${rBg}`
          : (effectiveAllow
            ? `${C.bgLit}${C.white}${BOLD}${pillPlain}${RST}${rBg}`
            : `${C.bgPillLo}${C.amber}${pillPlain}${RST}${rBg}`));
      const pkState = ui.server?.passkeySharing || ui.passkeyModalData || {};
      const pkTargets = Array.isArray(pkState.effectiveTargetComputerIds)
        ? pkState.effectiveTargetComputerIds
        : (Array.isArray(pkState.targetComputerIds) ? pkState.targetComputerIds : []);
      const isPkSrc = pkState.enabled && pkState.sourceComputerId && pkState.sourceComputerId !== 'auto'
        && (pkState.sourceComputerId === row.id || pkState.sourceComputerId === row.computerId);
      const isPkOn = pkState.enabled && !isPkSrc && (pkTargets.includes(row.id) || (row.computerId && pkTargets.includes(row.computerId)));
      const pkTagPlain = isPkSrc ? ' ◆ KEY SRC ' : (isPkOn ? (pkState.scopeMode === 'workspaces' ? ' ● KEY ON (WS) ' : ' ● KEY ON ') : '');
      const pkTag = isPkSrc
        ? `${C.bgPill}${C.mint}${BOLD}${pkTagPlain}${RST}${rBg} `
        : (isPkOn ? `${C.bgPill}${C.mint}${pkTagPlain}${RST}${rBg} ` : '');
      const dot = row.status === 'offline' || row.status === 'paused' ? `${C.amber}○` : `${C.mint}●`;
      const meta = `${row.platform === 'win32' ? 'win32' : row.platform} · ${row.transport === 'FRA / ToolsEnabled Connect' ? 'FRA' : row.transport}`;
      const rightCells = cellLen(pillPlain) + (pkTagPlain ? cellLen(pkTagPlain) + 1 : 0);
      const leftBudget = Math.max(14, innerW - rightCells - 5);
      const leftTxt = truncPlain(`${row.name} (${meta})`, leftBudget);
      const gap = Math.max(1, innerW - 3 - 2 - cellLen(leftTxt) - rightCells);
      addModalHit(lines.length, () => { ui.modalIdx = idx; void toggleComputerWorkerMode(row); });
      lines.push(padCell(`${rBg}${ptr}${dot} ${sel ? `${BOLD}${C.white}` : RD.text}${leftTxt}${RST}${rBg}${' '.repeat(gap)}${pkTag}${pill}`, innerW, rBg));
    });
    if (!rows.length) {
      lines.push(`${RD.muted}${truncPlain(ui.computersModalLoading ? 'Loading computers…' : 'No computers found.', innerW)}`);
    }
    lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);
    if (selRow) {
      const policyAllow = selRow.policyAllowWorkers !== false;
      const effectiveAllow = selRow.allowWorkers !== false;
      const roleDesc = !policyAllow
        ? 'Viewer only: excluded from workers & Fleet dispatch'
        : (effectiveAllow
          ? 'Work computer: eligible for workers & Fleet dispatch'
          : 'Allowed here, but work sharing is off on this device');
      lines.push(`${RD.sub}${truncPlain(`${selRow.name}: ${roleDesc}`, innerW)}`);
      if (selRow.folder) {
        lines.push(`${RD.muted}${truncPlain(`Folder: ${selRow.folder} · Status: ${selRow.status}`, innerW)}`);
      }
    }
    setKeys([['↑↓', 'select'], ['Enter', 'work ⇄ viewer only'], ['k', 'passkey target'], ['p', 'passkey menu'], ['r', 'sync'], ['Esc', 'close']], 2);
  } else if (ui.modal === 'passkey') {
    const pk = ui.passkeyModalData || ui.server?.passkeySharing || { enabled: false, scopeMode: 'computers', sourceComputerId: 'auto', targetComputerIds: ['local'], targetWorkspaceIds: [], devices: [], workspaces: [] };
    const scopeMode = pk.scopeMode === 'workspaces' ? 'workspaces' : 'computers';
    const passkeyRows = Array.isArray(pk.rows) ? pk.rows : [];
    const devs = passkeyRows.length
      ? passkeyRows.map((row) => ({ ...row, displayLabel: row.label || row.name }))
      : (Array.isArray(pk.devices) && pk.devices.length
      ? pk.devices
      : buildComputersModalRows().map((r) => ({
          id: r.id,
          name: r.name,
          transport: r.transport,
          status: r.status,
          isSource: pk.sourceComputerId === r.id,
          targetEnabled: (pk.targetComputerIds || []).includes(r.id),
          relayConnected: (pk.activeTargets || []).includes(r.id),
          canBeSource: r.id !== 'local',
          canBeTarget: true,
        })));
    const wsRows = passkeyRows.length
      ? passkeyRows.map((row) => ({
          ...row,
          id: row.workspaceId,
          displayLabel: row.label || row.name,
          policy: row.policy || 'inherit',
          targetEnabled: Boolean(row.workspaceTargetEnabled),
          effectiveAllowed: Boolean(row.workspaceEffectiveAllowed),
          attachedComputerNames: [],
        }))
      : (Array.isArray(pk.workspaces) && pk.workspaces.length
      ? pk.workspaces
      : getWorkspacesList().map((w) => ({
          id: w.id,
          name: w.name || w.id,
          policy: w.passkeySharing || 'inherit',
          targetEnabled: w.passkeySharing === 'on' || (w.passkeySharing !== 'off' && (pk.targetWorkspaceIds || []).includes(w.id)),
          effectiveAllowed: Boolean(pk.enabled) && w.passkeySharing !== 'off' && (w.passkeySharing === 'on' || (pk.targetWorkspaceIds || []).includes(w.id)),
          attachedComputerNames: [],
        })));
    const activeRows = scopeMode === 'workspaces' ? wsRows : devs;
    const selIdx = activeRows.length ? ((ui.modalIdx % activeRows.length) + activeRows.length) % activeRows.length : 0;
    const selItem = activeRows[selIdx] || null;
    pushTitle('◈ PASSKEY SHARING', posTag(selIdx, activeRows.length));
    const masterPill = pk.enabled
      ? `${C.bgLit}${C.mint}${BOLD} ON ${RST}${C.bgModal}`
      : `${C.bgPillLo}${C.amber}${BOLD} OFF ${RST}${C.bgModal}`;
    const selectedSource = (pk.devices || []).find((device) => device.id === pk.sourceComputerId);
    const srcLabel = pk.resolvedSource?.name || selectedSource?.name || (pk.sourceComputerId === 'auto' ? 'Auto (view computer)' : 'Connected computer');
    const localSharePill = viewPasskeyCfg.enabled
      ? `${C.bgPill}${C.mint} ON ${RST}${C.bgModal}`
      : `${C.bgPillLo}${RD.muted} OFF ${RST}${C.bgModal}`;
    addModalHit(lines.length, () => { void mutatePasskeySharing({ action: 'set-enabled', enabled: !pk.enabled }); }, 0, 15);
    const shareHead = `${RD.sub}Sharing: ${masterPill}  ${RD.sub}Source: ${C.white}${srcLabel}${RST}${C.bgModal}`;
    const shareClient = `${RD.sub}Share this client: ${localSharePill}`;
    const shareSplit = cellLen(shareHead) + 2 + cellLen(shareClient) > innerW;
    const pkFixed = 9 + (shareSplit ? 1 : 0) + (pk.touchRequired ? 1 : 0) + (ui.passkeyModalError ? 1 : 0);
    if (shareSplit) lines.push(truncAnsi(shareHead, innerW), truncAnsi(shareClient, innerW));
    else lines.push(`${shareHead}  ${shareClient}`);
    const compScopePill = scopeMode === 'computers'
      ? `${C.bgLit}${C.white}${BOLD} Per Computer ${RST}${C.bgModal}`
      : `${C.bgPillLo}${RD.muted} Per Computer ${RST}${C.bgModal}`;
    const wsScopePill = scopeMode === 'workspaces'
      ? `${C.bgLit}${C.white}${BOLD} Per Workspace ${RST}${C.bgModal}`
      : `${C.bgPillLo}${RD.muted} Per Workspace ${RST}${C.bgModal}`;
    addModalHit(lines.length, () => {
      if (scopeMode !== 'computers') { ui.modalIdx = 0; void mutatePasskeySharing({ action: 'set-scope-mode', scopeMode: 'computers' }, 'Passkey scope → Per computer'); }
    }, 9, 22);
    addModalHit(lines.length, () => {
      if (scopeMode !== 'workspaces') { ui.modalIdx = 0; void mutatePasskeySharing({ action: 'set-scope-mode', scopeMode: 'workspaces' }, 'Passkey scope → Per workspace'); }
    }, 24, 38);
    const scopeHead = `${RD.sub}Scope:   ${compScopePill} ${wsScopePill}`;
    const scopeTail = `  ${RD.muted}(m or ←/→ switches scope)`;
    lines.push(cellLen(scopeHead + scopeTail) <= innerW ? scopeHead + scopeTail : truncAnsi(scopeHead, innerW));
    if (pk.touchRequired) {
      lines.push(`${C.amber}${BOLD}${truncPlain(`◆ ${pk.touchLine || 'Touch your security key to continue'}`, innerW)}${RST}`);
    }
    if (ui.passkeyModalError) {
      lines.push(`${C.rose}${truncPlain(ui.passkeyModalError, innerW)}`);
    }
    lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);
    if (scopeMode === 'workspaces') {
      lines.push(`${RD.muted}${truncPlain('Workspaces that receive the shared hardware passkey:', innerW)}`);
      const pkWin = menuWindow(wsRows.length, selIdx, listRoom(wsRows.length, pkFixed, 0, 2));
      const winStart = pkWin.start;
      wsRows.slice(pkWin.start, pkWin.end).forEach((ws, vi) => {
        const idx = winStart + vi;
        const sel = idx === selIdx;
        const rBg = sel ? C.bgModalHi : C.bgModal;
        const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
        const pillPlain = ws.policy === 'off'
          ? ' ○ BLOCKED (WS POLICY) '
          : (ws.effectiveAllowed
            ? ' ● PASSKEY ON '
            : (ws.targetEnabled ? ' ● SELECTED (HUB OFF) ' : ' ○ PASSKEY OFF '));
        const pill = ws.policy === 'off'
          ? `${C.bgPillLo}${C.amber}${BOLD}${pillPlain}${RST}${rBg}`
          : (ws.targetEnabled
            ? `${C.bgLit}${ws.effectiveAllowed ? C.mint : C.white}${BOLD}${pillPlain}${RST}${rBg}`
            : `${C.bgPillLo}${RD.muted}${pillPlain}${RST}${rBg}`);
        const dot = ws.effectiveAllowed ? `${C.mint}●` : (ws.policy === 'off' ? `${C.amber}○` : `${RD.muted}○`);
        const compSuffix = Array.isArray(ws.attachedComputerNames) && ws.attachedComputerNames.length
          ? ` (${ws.attachedComputerNames.join(', ')})`
          : '';
        const leftBudget = Math.max(14, innerW - cellLen(pillPlain) - 5);
        const leftTxt = truncPlain(ws.displayLabel || `${ws.name}${compSuffix}`, leftBudget);
        const gap = Math.max(1, innerW - 3 - 2 - cellLen(leftTxt) - cellLen(pillPlain));
        addModalHit(lines.length, () => {
          ui.modalIdx = idx;
          if (ws.policy === 'off') setToast(`"${ws.name}" blocks passkeys by workspace policy — edit in /workspace`, 'amber', 3200);
          else void mutatePasskeySharing({ action: 'toggle-workspace', workspaceId: ws.workspaceId || ws.id });
        });
        lines.push(padCell(`${rBg}${ptr}${dot} ${sel ? `${BOLD}${C.white}` : RD.text}${leftTxt}${RST}${rBg}${' '.repeat(gap)}${pill}`, innerW, rBg));
      });
      lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);
      if (selItem) {
        const desc = selItem.policy === 'off'
          ? `${selItem.name} explicitly blocks hardware passkey sharing (edit Passkey policy in /workspace)`
          : (selItem.targetEnabled
            ? `${selItem.name} allows relayed WebAuthn / FIDO2 passkey assertions (isolated from disabled workspaces)`
            : `${selItem.name} is isolated from hardware passkey assertions`);
        lines.push(`${RD.sub}${truncPlain(desc, innerW)}`);
      }
      setKeys([['↑↓', 'select'], ['Enter', 'workspace on/off'], ['t', 'sharing on/off'], ['m', 'per computer'],
        ['v', 'share my key'], ['r', 'refresh'], ['Esc', 'close']], 2);
    } else {
      lines.push(`${RD.muted}${truncPlain('Devices that receive the shared hardware passkey:', innerW)}`);
      const pkWin = menuWindow(devs.length, selIdx, listRoom(devs.length, pkFixed, 0, 2));
      const winStart = pkWin.start;
      devs.slice(pkWin.start, pkWin.end).forEach((dev, vi) => {
        const idx = winStart + vi;
        const sel = idx === selIdx;
        const rBg = sel ? C.bgModalHi : C.bgModal;
        const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
        const pillPlain = dev.isSource
          ? ' ◆ VIEW SOURCE '
          : (dev.targetEnabled
            ? (dev.relayConnected ? ' ● PASSKEY ON (LIVE) ' : (dev.enabledViaWorkspace ? ' ● PASSKEY ON (WS) ' : ' ● PASSKEY ON '))
            : ' ○ PASSKEY OFF ');
        const pill = dev.isSource
          ? `${C.bgPill}${C.mint}${BOLD}${pillPlain}${RST}${rBg}`
          : (dev.targetEnabled
            ? `${C.bgLit}${dev.relayConnected ? C.mint : C.white}${BOLD}${pillPlain}${RST}${rBg}`
            : `${C.bgPillLo}${RD.muted}${pillPlain}${RST}${rBg}`);
        const dot = dev.status === 'offline' ? `${C.amber}○` : `${C.mint}●`;
        const leftBudget = Math.max(14, innerW - cellLen(pillPlain) - 5);
        const leftTxt = truncPlain(dev.displayLabel || `${dev.name} (${dev.transport || 'local'})`, leftBudget);
        const gap = Math.max(1, innerW - 3 - 2 - cellLen(leftTxt) - cellLen(pillPlain));
        addModalHit(lines.length, () => {
          ui.modalIdx = idx;
          if (!dev.isSource) void mutatePasskeySharing({ action: 'toggle-target', computerId: dev.id });
        });
        lines.push(padCell(`${rBg}${ptr}${dot} ${sel ? `${BOLD}${C.white}` : RD.text}${leftTxt}${RST}${rBg}${' '.repeat(gap)}${pill}`, innerW, rBg));
      });
      lines.push(`${RD.borderLo}${'─'.repeat(innerW)}`);
      if (selItem) {
        const desc = selItem.isSource
          ? `${selItem.name} is providing its hardware security key (press s to change source)`
          : (selItem.targetEnabled
            ? `${selItem.name} receives relayed WebAuthn / FIDO2 passkey assertions`
            : `${selItem.name} will NOT receive the shared passkey`);
        lines.push(`${RD.sub}${truncPlain(desc, innerW)}`);
      }
      setKeys([['↑↓', 'select'], ['Enter', 'device on/off'], ['t', 'sharing on/off'], ['m', 'per workspace'],
        ['s', 'set source'], ['a', 'auto source'], ['v', 'share my key'], ['r', 'refresh'], ['Esc', 'close']], 2);
    }
  } else if (ui.modal === 'cli-limits' && cliEditor) {
    // Same layout as the web dialog: what this edits, the scope pickers, one row per limit with its value or the
    // inherited default, then what the selected value would do right now. Extra spacing only when the screen is tall.
    const roomy = H >= 26;
    lines.push(`${C.white}${BOLD}◈ LAUNCH LIMITS${RST}`);
    const choices = launchScopeChoices();
    const wsRow = choices.workspaces.find(row => row.id === launchWorkspaceId);
    const compRow = choices.computers.find(row => row.id === launchComputerId);
    if (roomy) {
      const scopeText = launchWorkspaceId && launchComputerId ? `Applies to the ${wsRow?.name} workspace on ${compRow?.name}`
        : launchWorkspaceId ? `Applies to the ${wsRow?.name} workspace on every computer`
          : launchComputerId ? `Applies to ${compRow?.name} in every workspace` : 'Hub defaults for every workspace and computer';
      for (const line of wrapWords(cleanTraceLine(scopeText), innerW)) lines.push(`${RD.sub}${line}${RST}`);
      lines.push(`${RD.borderLo}${'─'.repeat(innerW)}${RST}`);
    }
    const keycap = k => `${C.bgLit}${C.white}${BOLD} ${k} ${RST}${C.bgModal}`;
    for (const [key, title, row] of [['W', 'Workspace', wsRow], ['C', 'Computer', compRow]]) {
      addModalHit(lines.length, () => {
        if (!cliEditor.saving) cycleLaunchScope(key === 'W' ? 'workspaces' : 'computers');
      });
      lines.push(`${keycap(key)} ${RD.sub}${title.padEnd(11)}${C.white}${BOLD}${truncPlain(cleanTraceLine(row?.name || '—'), Math.max(4, innerW - 15))}${RST}`);
    }
    if (roomy) lines.push('');
    cliLimitFields.forEach(([field, label, unit], index) => {
      const selected = cliEditor.index === index;
      addModalHit(lines.length, () => {
        if (!cliEditor.original || cliEditor.saving) return;
        cliEditor.index = index;
        cliEditor.replace = true;
        scheduleRender();
      });
      const inherited = cliEditor.profile?.inherited[field];
      const own = cliEditor.values[index];
      const value = own ? own + unit : (cliEditor.original
        ? inherited == null ? 'no extra cap' : `default ${inherited}${unit}` : '…');
      const bgr = selected ? C.bgLit : C.bgModal;
      const gap = innerW < 36 ? ' ' : '  ';
      const labelPart = `${selected ? `${C.white}${BOLD}› ` : `${RD.sub}  `}${label.padEnd(cliLimitLabelWidth)}${RST}${bgr}${gap}`;
      const valuePart = own ? `${C.white}${BOLD}${value}` : `${RD.muted}${value}`;
      lines.push(padCell(`${bgr}${labelPart}${valuePart}${RST}${bgr}`, innerW, bgr));
    });
    const effect = cliLimitEffect(cliEditor);
    if (effect.text) {
      if (roomy) lines.push('');
      wrapWords(effect.text, innerW - 2).slice(0, 3).forEach((line, index) => {
        lines.push(`${index ? '  ' : `${effect.warn ? C.amber : RD.muted}● `}${effect.warn ? C.amber : RD.sub}${line}${RST}`);
      });
    }
    if (roomy) lines.push('');
    if (cliEditor.status) lines.push(`${C.amber}${truncPlain(cliEditor.status, innerW)}${RST}`);
    setKeys([['Enter', 'save'], ['↑↓/Tab', 'field'], ['0-9', 'type a value'],
      ...(cliEditor.scoped ? [['i', 'use default']] : []), ['w', 'workspace'], ['c', 'computer'], ['Esc', 'cancel']], 2);
  } else if (ui.modal === 'settings') {
    const st = ui.server || {};
    const execMode = getExecMode();
    const actPerm = st.actPermission || 'accept-edits';
    const timeoutSec = Number(st.turnTimeoutSec ?? 1800);
    const timeoutLabel = formatDurationSec(timeoutSec);
    const contValue = String(st.doctor?.policy?.maxTurnTimeoutContinuations ?? 2);
    const themeMode = getThemeMode();
    const comps = getComputersList();
    const selIdx = ((ui.settingsIdx % SETTINGS_ROWS) + SETTINGS_ROWS) % SETTINGS_ROWS;
    pushTitle('◈ TEHARNESS SETTINGS', posTag(selIdx, SETTINGS_ROWS));

    const fleetLimits = st.fleetLimits || DEFAULT_PARALLEL_CAPS;
    const mkPill = (val, cur) => (val === cur ? `${C.bgLit}${C.white}${BOLD} ${val} ${RST}` : `${C.bgPillLo}${RD.muted} ${val} ${RST}`);
    const microVmLabel = st.microVmMode ? 'on (KVM+LUKS2)' : 'off (enc-folder)';
    const fleetRows = buildComputersModalRows(null, ui.lastConnectedDevices || ui.systemConnectDevices || null);
    const workCount = fleetRows.filter((r) => r.policyAllowWorkers !== false).length;
    const viewerCount = fleetRows.length - workCount;
    const pkScopeLabel = st.passkeySharing?.scopeMode === 'workspaces'
      ? `Per Workspace · ${(st.passkeySharing?.targetWorkspaceIds || []).length} ws`
      : `Per Computer · ${(st.passkeySharing?.targetComputerIds || []).length} target`;
    const rowItems = [
      { lbl: 'Exec Mode', pills: [mkPill('preview', execMode), mkPill('live-cli', execMode)] },
      { lbl: 'ACT Perm', pills: [mkPill('ask', actPerm), mkPill('accept-edits', actPerm), mkPill('full', actPerm)] },
      { lbl: 'Time Limit', pills: [...TIMEOUT_CHOICES.map((s) => mkPill(formatDurationSec(s), timeoutLabel)),
        ...(TIMEOUT_CHOICES.includes(timeoutSec) ? [] : [mkPill(timeoutLabel, timeoutLabel)])] },
      { lbl: 'Continue', pills: [...CONTINUATION_CHOICES.map((c) => mkPill(String(c), contValue)),
        ...(CONTINUATION_CHOICES.map(String).includes(contValue) ? [] : [mkPill(contValue, contValue)])] },
      { lbl: 'Theme', pills: [mkPill('dark', themeMode), mkPill('light', themeMode)], note: '(/theme)' },
      { lbl: 'MicroVM', pills: [mkPill('off (enc-folder)', microVmLabel), mkPill('on (KVM+LUKS2)', microVmLabel)] },
      { lbl: 'Computers', pills: [`${C.bgPill}${C.white} ${workCount} work · ${viewerCount} viewer ${RST}`], opens: 'computers' },
      { lbl: 'Passkey', pills: [mkPill('off', st.passkeySharing?.enabled ? 'on' : 'off'), mkPill('on', st.passkeySharing?.enabled ? 'on' : 'off')], note: pkScopeLabel, opens: 'passkey sharing' },
      ...FLEET_SETTING_ROWS.map((row) => {
        const raw = Object.prototype.hasOwnProperty.call(fleetLimits, row.key) ? fleetLimits[row.key] : row.fallback;
        const curStr = raw === null || raw === undefined ? String(row.fallback) : String(raw);
        const choiceStrs = row.choices.map(String);
        const pills = [...choiceStrs.map((c) => mkPill(c, curStr)),
          ...(choiceStrs.includes(curStr) ? [] : [mkPill(curStr, curStr)])];
        return { lbl: row.lbl, pills };
      }),
      { lbl: 'Auto compute', pills: [mkPill('on', st.automaticComputeManagement === false ? 'off' : 'on'), mkPill('off', st.automaticComputeManagement === false ? 'off' : 'on')] },
    ];
    const settingsLabelW = Math.max(11, ...rowItems.map((it) => cellLen(it.lbl)));
    // A row of choices is shown whole: when it is wider than the menu, the window of pills slides so
    // the chosen one stays visible (‹ / › mark hidden choices) instead of the row being cut mid-word.
    const pillRoom = Math.max(8, innerW - 4 - settingsLabelW);
    const fitPills = (pills, note = '') => {
      const widths = pills.map((pill) => cellLen(pill));
      const total = (from, to) => widths.slice(from, to).reduce((sum, w) => sum + w + 1, -1);
      const whole = total(0, pills.length);
      if (whole <= pillRoom) {
        const noteRoom = pillRoom - whole - 1;
        return `${pills.join(' ')}${note && noteRoom >= 4 ? ` ${RD.muted}${truncPlain(note, noteRoom)}` : ''}`;
      }
      const on = Math.max(0, pills.findIndex((pill) => pill.startsWith(C.bgLit)));
      let from = on; let to = on + 1;
      for (;;) {
        const more = (from > 0 ? 2 : 0) + (to < pills.length ? 2 : 0);
        if (to < pills.length && total(from, to + 1) + more <= pillRoom) to += 1;
        else if (from > 0 && total(from - 1, to) + more <= pillRoom) from -= 1;
        else break;
      }
      return `${from > 0 ? `${RD.muted}‹ ` : ''}${pills.slice(from, to).join(' ')}${to < pills.length ? `${RD.muted} ›` : ''}`;
    };
    const setWin = menuWindow(rowItems.length, selIdx, listRoom(rowItems.length, 2, 4));
    rowItems.slice(setWin.start, setWin.end).forEach((it, wi) => {
      const i = setWin.start + wi;
      const sel = i === selIdx;
      const rBg = sel ? C.bgModalHi : C.bgModal;
      const ptr = sel ? `${C.white}${BOLD} ▸ ` : '   ';
      addModalHit(lines.length, () => {
        ui.settingsIdx = i;
        handleKey(' ', { name: (i === 6 || i === 7) ? 'return' : 'space', ctrl: false, meta: false, shift: false });
      });
      lines.push(padCell(`${rBg}${ptr}${sel ? `${BOLD}${C.white}` : RD.sub}${it.lbl.padEnd(settingsLabelW)}${RST}${rBg} ${fitPills(it.pills, it.note)}`, innerW, rBg));
    });
    const selOpens = rowItems[selIdx]?.opens;
    setKeys([['↑↓', 'select'], ['←/→', 'change'], ['Enter', selOpens ? `open ${selOpens}` : 'next choice'],
      ['Home/End', 'first/last'], ['Esc', 'close']]);
    const seenSummary = new Set();
    const summaryItems = [];
    for (const c of comps) {
      const lbl = c.name || c.id;
      const nk = String(lbl).trim().toLowerCase();
      if (nk) seenSummary.add(nk);
      summaryItems.push(`${c.reachable === false ? C.amber : C.white}● ${lbl}`);
    }
    for (const r of fleetRows) {
      if (r.kind === 'local' || r.policyAllowWorkers === false || r.allowWorkers === false) continue;
      const lbl = r.name || r.id;
      const nk = String(lbl).trim().toLowerCase();
      if (!nk || seenSummary.has(nk)) continue;
      seenSummary.add(nk);
      const col = r.status === 'offline' || r.status === 'paused' ? C.amber : C.white;
      summaryItems.push(`${col}● ${lbl}`);
    }
    const compSummary = summaryItems.join(`${RD.muted} · `);
    const wsSummary = getWorkspacesList().map((w) => `${w.name}@${w.computerId || 'local'}`).join(' · ') || 'auto from leads';
    const customHint = [
      'Custom: /settings timeout 45m|unlimited · /settings fleet normal|extra|max|auto|unlimited <n>',
      'Custom: /settings timeout 45m · /settings fleet normal <n>',
      'Custom values: /settings',
    ].find((text) => cellLen(text) <= innerW) || '';
    setInfo(truncAnsi(`${RD.sub}Computers: ${compSummary}`, innerW),
      `${RD.sub}Workspaces: ${RD.muted}${truncPlain(wsSummary, Math.max(16, innerW - 12))}`,
      customHint && `${RD.muted}${customHint}`,
      `${RD.muted}${truncPlain('Feedback: /feedback <msg> → support@toolsenabled.ai', innerW)}`);
  }
  if (!lines.length) {
    // A menu whose data has not arrived (or is not available here) still gets a frame and a way out.
    const label = ({ vault: '◆ TEVAULT', 'vault-login': '◆ TEVAULT', 'vault-card': '◆ TEVAULT', 'cli-limits': '◈ LAUNCH LIMITS', 'workspace-files': 'Workspace files' })[ui.modal] || String(ui.modal).toUpperCase();
    pushTitle(label);
    lines.push(`${RD.sub}Loading…`);
    setKeys([['Esc', 'close']]);
  }

  // Pinned footer: one rule, the info rows when there is room for them, then the key bar.
  const footerFor = (withInfo, keyRows) => {
    const keyBar = menuKeys ? fitKeyHints(menuKeys, innerW, keyRows) : [];
    return keyBar.length || (withInfo && menuInfo.length) ? [rule(), ...(withInfo ? menuInfo : []), ...keyBar] : [];
  };
  const bodyLimit = Math.max(4, H - 3);
  let footer = footerFor(showInfo && !infoHidden, Math.min(menuKeyRows, keyRowsCap));
  if (lines.length + footer.length > bodyLimit) footer = footerFor(false, Math.min(menuKeyRows, keyRowsCap));
  if (lines.length + footer.length > bodyLimit) footer = footerFor(false, 1);

  const compactPad = lines.length + footer.length + 4 > H - 6;
  const maxBodyLines = Math.max(2, Math.max(4, H - (compactPad ? 3 : 5)) - footer.length);
  const bodyLines = lines.length > maxBodyLines ? lines.slice(0, maxBodyLines) : lines;
  const clampedLines = [...bodyLines, ...footer];
  const boxH = clampedLines.length + (compactPad ? 2 : 4);
  const availSpan = H - 5; // keep floating modals cleanly above the 5-row bottom dock/composer whenever they fit
  const topY = boxH <= availSpan
    ? Math.max(1, Math.floor((availSpan - boxH) / 2) + 1)
    : Math.max(1, Math.floor((H - boxH) / 2));
  const leftX = Math.max(1, Math.floor((W - boxW) / 2));
  // Record exact 1-based modal rectangle so SGR mouse clicks NEVER pass through to background views!
  ui.modalBounds = { x1: leftX + 1, x2: leftX + boxW, y1: topY + 1, y2: topY + boxH };
  const contentTopRow1 = topY + (compactPad ? 2 : 3);
  const contentLeftCol1 = leftX + 3;
  for (const mh of rawModalHits) {
    if (mh.lineIdx >= 0 && mh.lineIdx < bodyLines.length) {
      ui.modalHitBoxes.push({
        row: contentTopRow1 + mh.lineIdx,
        x1: contentLeftCol1 + mh.cx1,
        x2: contentLeftCol1 + mh.cx2,
        action: mh.action,
      });
    }
  }
  // Dim entire backdrop cleanly using cell-safe slicing so modal never overflows W
  const out = frameRows.map((row) => {
    const plain = sliceCells(stripAnsi(row), 0, W);
    return `${C.bgShadow}${C.dim}${plain}${RST}`;
  });

  const modalBox = [
    `${C.borderHi}${C.bgModal}╭${'─'.repeat(boxW - 2)}╮${RST}`,
    ...(compactPad ? [] : [`${C.borderHi}${C.bgModal}│${' '.repeat(boxW - 2)}│${RST}`]),
    ...clampedLines.map((l) => `${C.borderHi}${C.bgModal}│ ${padCell(fitRowEllipsis(l, innerW), innerW, C.bgModal)}${C.bgModal} ${C.borderHi}│${RST}`),
    ...(compactPad ? [] : [`${C.borderHi}${C.bgModal}│${' '.repeat(boxW - 2)}│${RST}`]),
    `${C.borderHi}${C.bgModal}╰${'─'.repeat(boxW - 2)}╯${RST}`,
  ];

  const dropSh = activePaletteMode === 'light' ? bg(206, 211, 222) : bg(3, 3, 5);
  const shadowRightW = Math.max(0, Math.min(2, W - (leftX + boxW)));
  for (let i = 0; i < modalBox.length; i++) {
    const ry = topY + i;
    if (ry >= 0 && ry < out.length) {
      const plain = stripAnsi(frameRows[ry]);
      const pre = sliceCells(plain, 0, leftX);
      const post = sliceCells(plain, leftX + boxW + shadowRightW, W);
      const shR = shadowRightW > 0 ? `${dropSh}${' '.repeat(shadowRightW)}` : '';
      out[ry] = `${C.bgShadow}${C.dim}${pre}${modalBox[i]}${shR}${C.bgShadow}${C.dim}${post}${RST}`;
    }
  }
  const shadowY = topY + modalBox.length;
  if (shadowY >= 0 && shadowY < out.length) {
    const plain = stripAnsi(frameRows[shadowY]);
    const shStart = Math.min(W, leftX + 2);
    const shEnd = Math.min(W, shStart + boxW);
    const pre = sliceCells(plain, 0, shStart);
    const post = sliceCells(plain, shEnd, W);
    out[shadowY] = `${C.bgShadow}${C.dim}${pre}${dropSh}${' '.repeat(Math.max(0, shEnd - shStart))}${C.bgShadow}${C.dim}${post}${RST}`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Master Frame Compositor (3-Column Responsive TEHarness TUI)
// ---------------------------------------------------------------------------
function buildFrame(rawW, rawH) {
  // NEVER exceed actual terminal columns/rows (prevents line-wrap cascading glitches!)
  const W = Math.max(40, rawW || 120);
  const H = Math.max(16, rawH || 36);
  syncActivePalette(getThemeMode());
  outsideHero = ui.view !== 'hero';
  ui.hitBoxes = [];
  ui.modalHitBoxes = [];
  ui.modalBounds = null;

  const topRows = renderTopChrome(W);
  const bottomH = 5;
  const bodyH = Math.max(6, H - topRows.length - bottomH);
  const bodyStartRow = topRows.length + 1;

  const useLeft = ui.showLeftRail && W >= 96;
  const useSide = ui.showSideChats && W >= 122 && ui.view === 'leads';
  const leftW = useLeft ? Math.min(27, Math.max(W >= 118 ? 26 : 22, Math.floor(W * 0.17))) : 0;
  ui.lastRailWidth = leftW;
  const sideW = useSide ? Math.min(46, Math.max(34, Math.floor(W * 0.28))) : 0;
  const centerW = Math.max(24, W - leftW - sideW);

  const leftRows = useLeft ? renderLeftRail(leftW, bodyH, bodyStartRow) : null;
  let centerRes;
  if (ui.view === 'workers') centerRes = renderWorkersView(centerW, bodyH, bodyStartRow, leftW);
  else if (ui.view === 'diffs') centerRes = renderDiffsView(centerW, bodyH, bodyStartRow, leftW);
  else if (ui.view === 'offload') centerRes = renderOffloadView(centerW, bodyH, bodyStartRow, leftW);
  else if (ui.view === 'system') centerRes = renderSystemView(centerW, bodyH, bodyStartRow, leftW);
  else if (ui.view === 'hero') {
    if (
      !SNAPSHOT_SIZE
      && heroViewCache
      && heroViewCache.W === centerW
      && heroViewCache.H === bodyH
      && heroViewCache.startRow === bodyStartRow
      && heroViewCache.colOffset === leftW
      && heroViewCache.animTimeMs === ui.heroTimeMs
      && heroViewCache.theme === ui.theme
      && heroViewCache.server === ui.server
    ) {
      centerRes = { lines: heroViewCache.lines.slice(), localHits: heroViewCache.localHits };
    } else {
      const rendered = renderHeroView(centerW, bodyH, bodyStartRow, leftW);
      heroViewCache = {
        W: centerW,
        H: bodyH,
        startRow: bodyStartRow,
        colOffset: leftW,
        animTimeMs: ui.heroTimeMs,
        theme: ui.theme,
        server: ui.server,
        lines: rendered.lines.slice(),
        localHits: rendered.localHits,
      };
      centerRes = rendered;
    }
  }
  else if (away.digest) centerRes = away.draw(centerW, bodyH, ui.server?.leads || [],
    { renderCard, padCell, wrapWords, cellLen, colors: C, muted: RD.muted, bold: BOLD }, needsAttention(ui.server));
  else centerRes = renderMainLeadsView(centerW, bodyH, bodyStartRow, leftW);

  for (const h of centerRes.localHits || []) {
    registerHit(h.row, h.x1, h.x2, h.action, h.label);
  }

  let sideRes = null;
  ui.lastSideColStart = useSide ? (leftW + centerW + 1) : 0;
  if (useSide) {
    sideRes = renderSideLeadsColumn(sideW, bodyH, bodyStartRow);
    const sideOffset = leftW + centerW;
    for (const h of sideRes.localHits || []) {
      registerHit(h.row, sideOffset + h.lx1, sideOffset + h.lx2, h.action, h.label);
    }
  }

  const bodyRows = [];
  for (let i = 0; i < bodyH; i++) {
    const l = leftRows ? leftRows[i] : '';
    const c = centerRes.lines[i] || padCell('', centerW, C.bgMain);
    const r = sideRes ? sideRes.lines[i] : '';
    bodyRows.push(`${l}${c}${r}`);
  }

  const dockStartRow = topRows.length + bodyH + 1;
  ui.textRows = {first: bodyStartRow, dock: dockStartRow};
  const bottomRows = renderBottomChrome(W, dockStartRow);

  let full = [...topRows, ...bodyRows, ...bottomRows].slice(0, H);
  // Menus and the command list get the same finish over every view. The locked Hero screen itself has neither.
  const viewOutsideHero = outsideHero;
  outsideHero = true;
  full = overlaySlashPopover(full, W, H, bottomH);
  full = overlayModal(full, W, H);
  outsideHero = viewOutsideHero;
  return full;
}

let renderQueued = false;
let lastRenderedLines = [];
let lastRenderedDims = '';
let heroAnimTimer = null;

function syncHeroTimer() {
  const wantAnim = !SNAPSHOT_SIZE && !ui.closing && ui.view === 'hero' && !ui.modal;
  if (wantAnim && !heroAnimTimer) {
    heroAnimTimer = setInterval(() => {
      if (ui.closing || ui.view !== 'hero' || ui.modal) {
        clearInterval(heroAnimTimer);
        heroAnimTimer = null;
        return;
      }
      ui.heroTimeMs = (ui.heroTimeMs + 125) % FIELD_PERIOD_MS;
      scheduleRender();
    }, 125);
    heroAnimTimer.unref();
  } else if (!wantAnim && heroAnimTimer) {
    clearInterval(heroAnimTimer);
    heroAnimTimer = null;
  }
}

let heroViewCache = null;
let stdoutBackpressured = false;
let renderDeferredForDrain = false;

function scheduleRender(forceFull = false) {
  syncComposerDraft();
  syncHeroTimer();
  if (forceFull) {
    lastRenderedLines = [];
    lastRenderedDims = '';
    heroViewCache = null;
  }
  if (renderQueued || ui.closing || SNAPSHOT_SIZE) return;
  if (stdoutBackpressured) {
    renderDeferredForDrain = true;
    return;
  }
  renderQueued = true;
  setImmediate(() => {
    renderQueued = false;
    renderLive();
  });
}

function renderLive() {
  if (ui.closing || terminalSuspended) return;
  if (stdoutBackpressured) {
    renderDeferredForDrain = true;
    return;
  }
  const W = process.stdout.columns || 120;
  const H = process.stdout.rows || 36;
  const lines = buildFrame(W, H);
  highlightSelection(lines, W, H);
  const dims = `${W}x${H}`;
  const fullRedraw = dims !== lastRenderedDims || lastRenderedLines.length !== lines.length;

  let out = '';
  for (let i = 0; i < lines.length; i++) {
    if (fullRedraw || lines[i] !== lastRenderedLines[i]) {
      out += `\x1b[${i + 1};1H${lines[i]}\x1b[0m\x1b[K`;
    }
  }
  if (!out && !fullRedraw) return;

  lastRenderedLines = lines;
  lastRenderedDims = dims;
  const prefix = fullRedraw ? '\x1b[?2026h\x1b[?7l\x1b[?25l\x1b[2J' : '\x1b[?2026h\x1b[?7l\x1b[?25l';
  const ok = process.stdout.write(`${prefix}${out}\x1b[?7h\x1b[?2026l`);
  if (ok === false && !stdoutBackpressured) {
    stdoutBackpressured = true;
    process.stdout.once('drain', () => {
      stdoutBackpressured = false;
      if (renderDeferredForDrain && !ui.closing) {
        renderDeferredForDrain = false;
        scheduleRender();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Mouse & Keyboard Handling
// ---------------------------------------------------------------------------
function handleMouseClick(col, row) {
  // Strictly isolate SGR mouse clicks when a modal is open — NEVER click through to background tabs/rail/views!
  if (ui.modal) {
    for (let i = ui.modalHitBoxes.length - 1; i >= 0; i--) {
      const h = ui.modalHitBoxes[i];
      if (row === h.row && col >= h.x1 && col <= h.x2) {
        h.action();
        return true;
      }
    }
    const b = ui.modalBounds;
    const inside = Boolean(b && col >= b.x1 && col <= b.x2 && row >= b.y1 && row <= b.y2);
    if (!inside) {
      if (ui.changeConfirmation) {
        finishChangeConfirmation(false);
        return true;
      }
      if ((ui.modal === 'vault-login' || ui.modal === 'vault-card') && vaultDraft?.saving) return true;
      if (ui.modal === 'vault-login' || ui.modal === 'vault-card') { clearVaultDraftSecrets(); vaultDraft = null; }
      if (ui.modal === 'vault' || ui.modal === 'vault-login' || ui.modal === 'vault-card') vaultView = null;
      ui.modal = null;
      ui.modalQuery = '';
      ui.apiKeyEditing = false;
      ui.apiKeyDraft = '';
      scheduleRender();
    }
    return true;
  }
  for (let i = ui.hitBoxes.length - 1; i >= 0; i--) {
    const h = ui.hitBoxes[i];
    if (row === h.row && col >= h.x1 && col <= h.x2) {
      h.action();
      return true;
    }
  }
  return false;
}

function insertDraftText(text) {
  ui.draft = ui.draft.slice(0, ui.cursor) + text + ui.draft.slice(ui.cursor);
  ui.cursor += text.length;
  ui.slashIdx = 0;
  ui.histIdx = -1;
  scheduleRender();
}

function insertPaste(text, leadId) {
  if (ui.modal === 'workspace-files') { folderPicker?.paste(text); return; }
  if (!text) return;
  if (leadId || !ui.modal) {
    const normalized = text.replace(/\r\n?/g, '\n').replace(/\u258F+(?=\s*$)/u, '');
    if (leadId && leadId !== draftLeadId) {
      const saved = savedDrafts.get(leadId) || { text: '', cursor: 0 };
      savedDrafts.set(leadId, {
        text: saved.text.slice(0, saved.cursor) + normalized + saved.text.slice(saved.cursor),
        cursor: saved.cursor + normalized.length,
      });
    } else {
      insertDraftText(normalized);
      if (normalized.includes('\n')) {
        const lineCnt = normalized.split('\n').length;
        setToast(`Pasted ${lineCnt} lines · Enter to send`, 'white', 2200);
      }
    }
  } else if (ui.modal === 'accounts' && ui.apiKeyEditing) {
    ui.apiKeyDraft += text.replace(/\s+/g, '');
    scheduleRender();
  } else if (ui.modal === 'spawn' && ['folder', 'name'].includes(ui.spawnField)) {
    const singleLine = text.replace(/\r\n|[\r\n\t]/g, ' ');
    if (ui.spawnField === 'folder') ui.spawnWorkspace += singleLine;
    else editSpawnName(singleLine);
    scheduleRender();
  } else if (ui.modal === 'model' || ui.modal === 'palette' || ui.modal === 'resume') {
    ui.modalQuery += text.replace(/\r\n|[\r\n\t]/g, ' ');
    ui.modalIdx = 0;
    scheduleRender();
  }
}

let pasteBuffer = null;
function handleKey(str, key = {}) {
  if (terminalSuspended) return;
  syncComposerDraft();
  const retry = promptAttempts.get(draftLeadId);
  if (retry && !retry.pending && retry.rawText !== ui.draft) promptAttempts.delete(draftLeadId);
  const name = key.name || '';
  if (key.ctrl && name === 'z' && pasteBuffer === null && hasJobControl) {
    suspendTerminal(true);
    return;
  }
  if (name === 'paste-start') {
    const isVaultCapture = ui.modal === 'vault-login' || ui.modal === 'vault-card';
    pasteBuffer = { text: '', leadId: ui.modal ? null : draftLeadId, vault: isVaultCapture ? vaultDraft : null };
    return;
  }
  if (name === 'paste-end') {
    const isVaultCapture = ui.modal === 'vault-login' || ui.modal === 'vault-card';
    if (pasteBuffer?.vault) {
      if (isVaultCapture && vaultDraft === pasteBuffer.vault && !vaultDraft.saving) enterVaultText(pasteBuffer.text);
    } else if (pasteBuffer && !isVaultCapture) insertPaste(pasteBuffer.text, pasteBuffer.leadId);
    pasteBuffer = null;
    return;
  }
  if (pasteBuffer !== null) {
    if (key.ctrl && !key.shift && !key.meta && name === 'c') {
      pasteBuffer = null;
      setToast('Paste cancelled', 'white', 1800);
      scheduleRender();
      return;
    }
    if (str && !key.ctrl && !key.meta) pasteBuffer.text += str;
    return;
  }
  if (key.ctrl && name === 'escape') { cleanupAndExit(0); return; }
  if (ui.changeConfirmation) {
    const confirmation = ui.changeConfirmation;
    if (name === 'escape' || (name === 'n' && !key.ctrl && !key.meta)) {
      finishChangeConfirmation(false);
    } else if (name === 'y' && !key.ctrl && !key.meta) {
      finishChangeConfirmation(true);
    } else if (['up', 'down', 'scroll-up', 'scroll-down'].includes(name)) {
      const step = name.endsWith('up') ? -1 : 1;
      confirmation.offset = Math.max(0, Math.min(confirmation.maxOffset, confirmation.offset + step));
      scheduleRender();
    }
    return;
  }
  if (key.ctrl && name === 'c') {
    if (key.shift && !key.meta) {
      const text = currentSelectionText() || (ui.modal === 'messages' && messageChoices[ui.modalIdx]?.text)
        || (ui.modal === 'queue' && ui.queueItems[ui.modalIdx]?.text);
      if (text) {
        copyToTerminalClipboard(text);
        setToast('Copied selection', 'mint');
      } else if (!ui.modal) {
        setToast('Drag to select text or choose a message with /messages', 'white');
      }
      scheduleRender();
      return;
    }
    if (key.meta) return;
    selection = null;
    if (ui.editingQueue) {
      cancelEditingQueuedMessage();
      return;
    }
    const target = targetLeadForComposer();
    if (target?.status === 'working') {
      void interruptLeadAction(target);
    } else {
      setToast('No active turn · Use /quit to exit', 'white', 2200);
    }
    scheduleRender();
    return;
  }
  if (key.ctrl && name === 'v') {
    if (key.meta) return;
    pasteFromClipboard();
    return;
  }
  selection = null;
  if (ui.modal === 'messages') {
    if (name === 'escape') ui.modal = null;
    const nav = menuNavIndex(name, ui.modalIdx, messageChoices.length, Math.max(1, (process.stdout.rows || 36) - 12));
    if (nav !== null) ui.modalIdx = nav;
    if (name === 'return' && messageChoices[ui.modalIdx]) {
      copyToTerminalClipboard(messageChoices[ui.modalIdx].text);
      ui.modal = null;
      setToast('Copied message', 'mint');
    }
    scheduleRender();
    return;
  }
  if (ui.modal === 'vault-login' && vaultDraft) {
    const draft = vaultDraft;
    if (draft.saving) return;
    const keyName = draft.keys[draft.index];
    if (name === 'escape') {
      clearVaultDraftSecrets(draft);
      vaultDraft = null;
      ui.modal = draft.messageId || !vaultView ? null : 'vault';
    } else if (name === 'tab' || name === 'up' || name === 'down') {
      const step = key.shift || name === 'up' ? -1 : 1;
      draft.index = (draft.index + step + draft.keys.length) % draft.keys.length;
    } else if (key.ctrl && name === 'r') {
      draft.reveal = !draft.reveal;
    } else if (key.ctrl && name === 'u') {
      draft.replace = !draft.replace;
    } else if (key.ctrl && name === 'n' && draft.messageId) {
      draft.notifyAgent = !draft.notifyAgent;
    } else if (name === 'backspace') {
      draft.fields[keyName] = [...draft.fields[keyName]].slice(0, -1).join('');
    } else if (name === 'return' || name === 'enter') {
      if (['site', 'username', 'password'].every(field => draft.fields[field].trim())) void saveVaultDraft(draft);
      else if (draft.index < draft.keys.length - 1 && draft.fields[keyName].trim()) {
        draft.index += 1;
        draft.status = '';
      } else draft.status = 'Enter a site, username and password.';
    } else if (str && !key.ctrl && !key.meta) enterVaultText(str);
    scheduleRender();
    return;
  }
  if (ui.modal === 'vault-card' && vaultDraft) {
    const draft = vaultDraft;
    if (draft.saving) return;
    const def = draft.fieldDefs[draft.index];
    const keyName = draft.keys[draft.index];
    if (name === 'escape') {
      clearVaultDraftSecrets(draft);
      vaultDraft = null;
      ui.modal = null;
    } else if (name === 'tab' || name === 'up' || name === 'down') {
      const step = key.shift || name === 'up' ? -1 : 1;
      draft.index = (draft.index + step + draft.keys.length) % draft.keys.length;
    } else if (key.ctrl && name === 'r') {
      draft.reveal = !draft.reveal;
    } else if (key.ctrl && name === 'n') {
      draft.notifyAgent = !draft.notifyAgent;
    } else if (key.ctrl && name === 's') {
      void saveVaultCardDraft(draft);
    } else if (key.ctrl && name === 'u' && def && def.type !== 'select') {
      draft.fields[keyName] = '';
    } else if (def?.type === 'select' && (name === 'left' || name === 'right' || name === 'space' || str === ' ')) {
      const opts = def.options || [];
      if (opts.length) {
        const cur = Math.max(0, opts.indexOf(draft.fields[keyName]));
        const delta = name === 'left' ? -1 : 1;
        draft.fields[keyName] = opts[(cur + delta + opts.length) % opts.length];
        draft.status = '';
      }
    } else if (name === 'backspace' && def && def.type !== 'select') {
      draft.fields[keyName] = [...String(draft.fields[keyName] || '')].slice(0, -1).join('');
    } else if (name === 'return' || name === 'enter') {
      const nextMissing = draft.fieldDefs.findIndex((f, i) => i > draft.index && f.required && !String(draft.fields[f.key] || '').trim());
      if (nextMissing >= 0) {
        draft.index = nextMissing;
        draft.status = '';
      } else {
        void saveVaultCardDraft(draft);
      }
    } else if (str && !key.ctrl && !key.meta) enterVaultText(str);
    scheduleRender();
    return;
  }
  if (ui.modal === 'vault' && vaultView) {
    const view = vaultView;
    if (name === 'escape') { ui.modal = null; vaultView = null; }
    else if (name === 'a') openVaultLogin();
    else if (name === 'r') void refreshVault(view);
    else if (name === 'left' || name === 'right') {
      view.section = (view.section + (name === 'left' ? -1 : 1) + vaultModalTabs.length) % vaultModalTabs.length;
      view.offset = 0;
    } else {
      // The offset is a scroll position, so the movement keys stop at the ends instead of wrapping.
      const rows = vaultSectionRows(view).length;
      const page = Math.max(2, (process.stdout.rows || 36) - 14);
      const last = Math.max(0, rows - page);
      const cur = Math.max(0, Math.min(last, view.offset));
      if (name === 'up' || name === 'scroll-up') view.offset = Math.max(0, cur - 1);
      else if (name === 'down' || name === 'scroll-down') view.offset = Math.min(last, cur + 1);
      else if (name === 'pageup') view.offset = Math.max(0, cur - page);
      else if (name === 'pagedown') view.offset = Math.min(last, cur + page);
      else if (name === 'home') view.offset = 0;
      else if (name === 'end') view.offset = last;
    }
    scheduleRender();
    return;
  }
  if (ui.modal === 'workspace-files') {
    if (name === 'escape') {
      folderPicker?.close();
      folderPicker = null;
      ui.modal = null;
      scheduleRender();
    } else folderPicker?.key(str, key);
    return;
  }
  // Modal input handling
  if (ui.modal) {
    // Inline masked TECI_API_KEY entry inside Alt+A Accounts modal
    if (ui.modal === 'accounts' && ui.apiKeyEditing) {
      if (name === 'escape') {
        ui.apiKeyEditing = false;
        ui.apiKeyDraft = '';
        scheduleRender();
        return;
      }
      if (name === 'backspace') {
        ui.apiKeyDraft = ui.apiKeyDraft.slice(0, previousCharacter(ui.apiKeyDraft, ui.apiKeyDraft.length));
        scheduleRender();
        return;
      }
      if (key.ctrl && name === 'u') {
        ui.apiKeyDraft = '';
        scheduleRender();
        return;
      }
      if (name === 'return') {
        const keyVal = ui.apiKeyDraft.trim();
        ui.apiKeyEditing = false;
        ui.apiKeyDraft = '';
        if (keyVal) saveTeciApiKey(keyVal);
        else setToast('API key entry cancelled (empty)', 'amber', 1800);
        scheduleRender();
        return;
      }
      if (str && !key.ctrl && !key.meta && str >= ' ') {
        const clean = str.replace(/\s+/g, '');
        if (clean) ui.apiKeyDraft += clean;
        scheduleRender();
      }
      return;
    }

    if (name === 'escape') {
      if ((ui.modal === 'model' || ui.modal === 'palette' || ui.modal === 'resume' || ui.modal === 'help') && ui.modalQuery) {
        ui.modalQuery = '';
        ui.modalIdx = 0;
        scheduleRender();
        return;
      }
      ui.modal = null;
      ui.modalQuery = '';
      ui.apiKeyEditing = false;
      ui.apiKeyDraft = '';
      scheduleRender();
      return;
    }
    if (ui.modal === 'needs') {
      const items = needsAttention(ui.server);
      const index = Math.min(ui.modalIdx, Math.max(0, items.length - 1));
      const nav = menuNavIndex(name, index, items.length, Math.max(1, (process.stdout.rows || 36) - 10));
      if (name === 'return') void openNeedsItem(items[index]);
      else if (nav !== null) {
        ui.modalIdx = nav;
        scheduleRender();
      }
      return;
    }
    if (ui.modal === 'needs-item') {
      const item = needsAttention(ui.server).find(row => row.key === focusedNeed?.key);
      if (item?.kind === 'approval' && !key.ctrl && !key.meta && (name === 'a' || name === 'd')) {
        ui.modal = null;
        scheduleRender();
        void apiCall(needsApprovalEndpoint(item), 'POST', { decision: name === 'a' ? 'approve' : 'deny' })
          .catch(error => setToast(error.message, 'rose'));
      }
      return;
    }
    if (ui.modal === 'queue') {
      const items = ui.queueItems;
      const pageSize = Math.max(1, (process.stdout.rows || 40) - 10);
      if (['up', 'down', 'pageup', 'pagedown', 'home', 'end', 'scroll-up', 'scroll-down'].includes(name)) {
        ui.modalIdx = menuNavIndex(name, ui.modalIdx, items.length, pageSize) ?? 0;
        scheduleRender();
        return;
      }
      const leadId = queueDialog?.leadId;
      const sel = items.length ? Math.max(0, Math.min(items.length - 1, ui.modalIdx)) : -1;
      const item = sel >= 0 ? items[sel] : null;
      if (leadId && item && !key.ctrl && !key.meta && (name === 'return' || str === 'e')) {
        loadQueuedItemIntoComposer(leadId, items, sel);
        return;
      }
      if (leadId && item && !key.ctrl && !key.meta && (str === 'd' || name === 'delete' || name === 'backspace')) {
        void apiCall(`/api/leads/${encodeURIComponent(leadId)}/queue/${encodeURIComponent(item.id)}`, 'DELETE')
          .then(() => {
            if (queueDialog?.leadId === leadId) queueDialog.summary = null;
            ui.modalIdx = Math.max(0, Math.min(Math.max(0, items.length - 2), sel));
            setToast(`Removed queued message ${sel + 1}`);
            return refreshQueueDialog();
          })
          .catch((err) => setToast(`Queue remove failed · ${err.message}`, 'rose'));
        return;
      }
      if (leadId && item && items.length > 1 && !key.ctrl && !key.meta && (str === '[' || str === ']' || str === 'K' || str === 'J')) {
        const dir = (str === '[' || str === 'K') ? -1 : 1;
        const nextPos = Math.max(1, Math.min(items.length, sel + 1 + dir));
        if (nextPos !== sel + 1) {
          void apiCall(`/api/leads/${encodeURIComponent(leadId)}/queue/${encodeURIComponent(item.id)}`, 'PATCH', { position: nextPos })
            .then(() => {
              if (queueDialog?.leadId === leadId) queueDialog.summary = null;
              ui.modalIdx = nextPos - 1;
              setToast(`Moved queued message to position ${nextPos}`);
              return refreshQueueDialog();
            })
            .catch((err) => setToast(`Queue reorder failed · ${err.message}`, 'rose'));
        }
        return;
      }
      if (leadId && items.length && !key.ctrl && !key.meta && str === 'c') {
        void apiCall(`/api/leads/${encodeURIComponent(leadId)}/queue/clear`, 'POST', {})
          .then(({ removed }) => {
            if (queueDialog?.leadId === leadId) queueDialog.summary = null;
            ui.modalIdx = 0;
            setToast(`Cleared ${removed} queued message${removed === 1 ? '' : 's'}`);
            return refreshQueueDialog();
          })
          .catch((err) => setToast(`Queue clear failed · ${err.message}`, 'rose'));
        return;
      }
      return;
    }
    if (ui.modal === 'workspace-list') {
      const items = [...getWorkspacesList(), ...terminalTesiWorkspaces];
      const ws = items[ui.workspaceIndex];
      if (str === 'f' && ws?.managedBy === 'tesi') openFolderPicker(ws.id);
      else if (str === 't' && terminalTesiHome) openTesiWorkspace({managedBy:'tesi', workspaceUrl:terminalTesiHome});
      else if (str === 'n') openWorkspaceEditor(null);
      else if (ws?.managedBy === 'tesi' && (name === 'return' || str === 's')) openTesiWorkspace(ws);
      else if ((name === 'return' || str === 'i') && ws) openWorkspaceEditor(ws);
      else if (str === 's' && ws) {
        const folders = workspaceFolders(ws);
        if (folders.length <= 1) void switchWorkspace(ws, folders[0]);
        else {
          openWorkspaceEditor(ws);
          ui.workspaceDraft.index = ws.managedBy === 'tesi' ? 0 : 6 + ui.workspaceDraft.hosts.length;
        }
      }
      else {
        const nav = menuNavIndex(name, ui.workspaceIndex, items.length, Math.max(1, (process.stdout.rows || 36) - 10));
        if (nav !== null) ui.workspaceIndex = nav;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'workspace-edit') return workspaceEditorKey(str, key);
    if (ui.modal === 'workspace-isolation') return workspaceIsolationModalKey(str, key);
    if (ui.modal === 'spawn') {
      const comps = getAllowedDispatchWorkerComputersForLead(ui.spawnScope);
      if (!comps.length) {
        // Only the Workspace row is live: move to a workspace with a computer that can run the lead.
        if (name === 'left' || name === 'right') {
          stepSpawnWorkspace(name === 'right' ? 1 : -1);
          ui.spawnField = getAllowedDispatchWorkerComputersForLead(ui.spawnScope).length ? 'workspace' : ui.spawnField;
          scheduleRender();
          return;
        }
        if (name === 'return') return setToast('No computer in this workspace can run a new lead', 'amber');
        return;
      }
      const cIdx = ((ui.spawnComputerIdx % comps.length) + comps.length) % comps.length;
      const comp = comps[cIdx] || { id: 'local', name: 'This computer' };
      const vendors = getSpawnVendorsForComputer(comp);
      const vIdx = ((ui.spawnProviderIdx % vendors.length) + vendors.length) % vendors.length;
      const vendor = vendors[vIdx] || vendors[0];
      const provModels = vendor.models || getProviderModels(vendor.provider);
      const mIdx = ((ui.spawnModelIdx % provModels.length) + provModels.length) % provModels.length;
      const chosenModel = provModels[mIdx] || provModels[0];
      const accounts = spawnAccountChoices(ui.server?.telogins?.accounts, comp, vendor.provider, chosenModel?.id);
      const efforts = getModelEfforts(chosenModel);
      const eIdx = efforts.length ? ((ui.spawnEffortIdx % efforts.length) + efforts.length) % efforts.length : 0;
      const fields = spawnFields(accounts);
      const curField = fields.includes(ui.spawnField) ? ui.spawnField : 'name';
      const fIdx = fields.indexOf(curField);
      const resetSpawnEffortFor = (mObj) => {
        const effs = getModelEfforts(mObj);
        const defIdx = mObj?.defaultEffort ? effs.indexOf(mObj.defaultEffort) : effs.indexOf('high');
        ui.spawnEffortIdx = defIdx >= 0 ? defIdx : 0;
      };

      if (key.meta && name === 'n') {
        ui.modal = null;
      } else if (name === 'home' || name === 'pageup' || name === 'end' || name === 'pagedown') {
        ui.spawnField = fields[name === 'home' || name === 'pageup' ? 0 : fields.length - 1];
      } else if (name === 'up' || name === 'down' || name === 'tab') {
        const d = (name === 'up' || (name === 'tab' && key.shift)) ? -1 : 1;
        ui.spawnField = fields[(fIdx + d + fields.length) % fields.length];
        scheduleRender();
      } else if (name === 'left' || name === 'right') {
        const d = name === 'right' ? 1 : -1;
        if (['workspace', 'computer', 'vendor'].includes(curField)) ui.spawnAccountId = '';
        if (curField === 'workspace') {
          stepSpawnWorkspace(d);
        } else if (curField === 'computer') {
          ui.spawnUserPickedComputer = true;
          ui.spawnComputerIdx = (cIdx + d + comps.length) % comps.length;
          const nextComp = comps[ui.spawnComputerIdx];
          const ws = workspaceForLead(getWorkspacesList(), ui.spawnScope);
          const wsFolder = workspaceFolders(ws).find(f => f.computerId === nextComp?.id)?.path || '';
          if (nextComp?.id === 'auto' || wsFolder || nextComp?.folder || Array.isArray(ws?.folders)) {
            ui.spawnWorkspace = wsFolder || nextComp?.folder || '';
          }
          ui.spawnScope = { ...ui.spawnScope, computerId: nextComp.id, workspace: ui.spawnWorkspace };
          ui.spawnProviderIdx = 0;
          ui.spawnModelIdx = 0;
          ui.spawnEffortIdx = 0;
        } else if (curField === 'vendor') {
          const nextVIdx = (vIdx + d + vendors.length) % vendors.length;
          ui.spawnProviderIdx = nextVIdx;
          ui.spawnModelIdx = 0;
          const nextModels = vendors[nextVIdx]?.models || getProviderModels(vendors[nextVIdx]?.provider);
          resetSpawnEffortFor(nextModels?.[0]);
        } else if (curField === 'model') {
          const nextMIdx = (mIdx + d + provModels.length) % provModels.length;
          ui.spawnModelIdx = nextMIdx;
          resetSpawnEffortFor(provModels[nextMIdx]);
        } else if (curField === 'effort') {
          if (efforts.length > 0) ui.spawnEffortIdx = (eIdx + d + efforts.length) % efforts.length;
        } else if (curField === 'account') {
          const ids = ['', ...accounts.map(account => account.id)];
          const current = ids.indexOf(ui.spawnAccountId);
          ui.spawnAccountId = current < 0 ? '' : ids[(current + d + ids.length) % ids.length];
        } else if (curField === 'mode') {
          ui.spawnMode = ui.spawnMode === 'READ' ? 'ACT' : 'READ';
        } else {
          if (curField === 'folder') {
            const ws = workspaceForLead(getWorkspacesList(), ui.spawnScope);
            const folders = workspaceFolders(ws).filter(f => f.computerId === comp.id);
            if (folders.length) {
              const at = folders.findIndex(f => f.path === ui.spawnWorkspace);
              ui.spawnWorkspace = folders[(at + d + folders.length) % folders.length].path;
              scheduleRender();
              return;
            }
          }
          const nextMIdx = (mIdx + d + provModels.length) % provModels.length;
          ui.spawnModelIdx = nextMIdx;
          resetSpawnEffortFor(provModels[nextMIdx]);
        }
        scheduleRender();
      } else if (key.ctrl && name === 's') {
        ui.spawnPinSide = !ui.spawnPinSide;
        scheduleRender();
      } else if (key.ctrl && name === 'u') {
        if (curField === 'folder') ui.spawnWorkspace = '';
        else editSpawnName('', 'clear');
        scheduleRender();
      } else if (name === 'backspace') {
        if (curField === 'folder') ui.spawnWorkspace = ui.spawnWorkspace.slice(0, previousCharacter(ui.spawnWorkspace, ui.spawnWorkspace.length));
        else editSpawnName('', 'backspace');
        scheduleRender();
      } else if (name === 'return') {
        if (ui.spawnAccountId && !accounts.some(account => account.id === ui.spawnAccountId)) {
          return setToast('Choose an available subscription or Automatic', 'amber');
        }
        const chosenName = ui.spawnNameSelected ? '' : ui.spawnName.trim();
        const chosenWs = ui.spawnWorkspace.trim() || undefined;
        const chosenEffort = efforts.length > 0 ? efforts[eIdx] : null;
        const chosenMode = ui.spawnMode === 'READ' ? 'READ' : 'ACT';
        const pinToSide = ui.spawnPinSide;
        const payload = {
          name: chosenName,
          ...(ui.spawnAccountId ? { accountId: ui.spawnAccountId } : {}),
          provider: vendor.provider,
          ...(vendor.customProviderId ? { customProviderId: vendor.customProviderId } : {}),
          model: chosenModel?.id,
          ...(chosenEffort ? { effort: chosenEffort } : {}),
          mode: chosenMode,
          computerId: comp.id || 'local',
          workspace: comp.id === 'auto' ? undefined : chosenWs,
          pinComputer: comp.id !== 'auto',
          workspaceId: ui.spawnScope?.workspaceId || undefined,
          pinToSide,
        };
        const prevActiveId = activeLead()?.id || null;
        ui.modal = null;
        apiCall('/api/leads', 'POST', payload)
          .then((data) => {
            const lead = data?.lead;
            if (lead?.id) {
              const pinnedToSide = Boolean(
                pinToSide && (
                  Array.isArray(data?.state?.sideLeadIds)
                    ? data.state.sideLeadIds.includes(lead.id)
                    : (prevActiveId && prevActiveId !== lead.id)
                )
              );
              pendingChatSelection = null;
              ui.view = 'leads';
              ui.sideEmptyFocused = false;
              ui.histIdx = -1;
              ui.histDraftBackup = '';
              if (pinnedToSide) {
                ui.showSideChats = true;
                if (!data?.state && ui.server) {
                  if (!Array.isArray(ui.server.leads)) ui.server.leads = [];
                  if (!ui.server.leads.some((l) => l.id === lead.id)) ui.server.leads.push(lead);
                  ui.server.sideLeadIds = [lead.id];
                  ui.server.sideChatsExplicit = true;
                }
                ui.composerTarget = lead.id;
                ui.sideScrollOffset = 0;
                ui.sideHasNewOutput = false;
              } else {
                if (!data?.state && ui.server) {
                  if (!Array.isArray(ui.server.leads)) ui.server.leads = [];
                  if (!ui.server.leads.some((l) => l.id === lead.id)) ui.server.leads.push(lead);
                  ui.server.activeLeadId = lead.id;
                }
                if (prevActiveId && prevActiveId !== lead.id) {
                  ui.prevMainLeadId = prevActiveId;
                  ui.justSwitchedLead = true;
                }
                ui.composerTarget = 'main';
                ui.scrollOffset = 0;
                ui.mainHasNewOutput = false;
                ui.selectedDiffIdx = 0;
                ui.selectedWorkerIdx = 0;
              }
              mainViewMemo.key = '';
              scheduleRender(true);
            }
            setToast(`Spawned "${lead?.name || chosenName || 'Lead'}" (${chosenModel?.short || vendor.short} · ${workspaceBasename(chosenWs)})`, 'mint', 2800);
          })
          .catch((e) => setToast(e.message, 'rose'));
        scheduleRender();
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        if (curField === 'folder') ui.spawnWorkspace += str;
        else editSpawnName(str);
        scheduleRender();
      }
      return;
    }
    if (ui.modal === 'model') {
      const lead = activeLead();
      const { items: allItems, groups } = getAllModelPickerItems(lead);
      const items = filterModelPickerItems(allItems, ui.modalQuery);
      const n = items.length;
      const curIdx = n > 0 ? ((ui.modalIdx % n) + n) % n : 0;
      const nav = menuNavIndex(name, curIdx, n);
      if (nav !== null) ui.modalIdx = nav;
      else if (name === 'left' || name === 'right' || name === 'tab') {
        if (!ui.modalQuery && groups.length > 1 && n > 0) {
          const curG = items[curIdx]?.groupIdx ?? 0;
          const d = (name === 'left' || (name === 'tab' && key.shift)) ? -1 : 1;
          const nextG = groups[(curG + d + groups.length) % groups.length];
          ui.modalIdx = nextG.startIdx;
        } else if (name === 'tab' && n > 0) {
          ui.modalIdx = (curIdx + (key.shift ? -1 : 1) + n) % n;
        }
      } else if (key.ctrl && name === 'u') {
        ui.modalQuery = '';
        ui.modalIdx = 0;
      } else if (name === 'backspace') {
        ui.modalQuery = ui.modalQuery.slice(0, previousCharacter(ui.modalQuery, ui.modalQuery.length));
        ui.modalIdx = 0;
      } else if (key.meta && name === 'm') {
        ui.modal = null;
        ui.modalQuery = '';
      } else if (name === 'return') {
        if (n > 0) {
          const chosen = items[curIdx];
          ui.modal = null;
          ui.modalQuery = '';
          if (lead && chosen) selectLeadTarget(lead, chosen);
        }
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        ui.modalQuery += str;
        ui.modalIdx = 0;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'palette') {
      const items = filterPaletteItems(getPaletteItems(), ui.modalQuery);
      const n = items.length;
      const curIdx = n > 0 ? ((ui.modalIdx % n) + n) % n : 0;
      const nav = menuNavIndex(name, curIdx, n);
      if (nav !== null) ui.modalIdx = nav;
      else if (key.ctrl && name === 'p') {
        ui.modal = null;
        ui.modalQuery = '';
      } else if (key.ctrl && name === 'u') {
        ui.modalQuery = '';
        ui.modalIdx = 0;
      } else if (name === 'backspace') {
        ui.modalQuery = ui.modalQuery.slice(0, previousCharacter(ui.modalQuery, ui.modalQuery.length));
        ui.modalIdx = 0;
      } else if (name === 'return') {
        if (n > 0) {
          const picked = items[curIdx];
          ui.modalQuery = '';
          picked.action();
        }
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        ui.modalQuery += str;
        ui.modalIdx = 0;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'resume') {
      const items = filterArchivedChatsList(ui.archivedChats, ui.modalQuery);
      const n = items.length;
      const curIdx = n > 0 ? ((ui.modalIdx % n) + n) % n : 0;
      const nav = menuNavIndex(name, curIdx, n, Math.max(2, Math.floor(((process.stdout.rows || 36) - 18) / 2)));
      if (nav !== null) ui.modalIdx = nav;
      else if (key.ctrl && name === 'u') {
        ui.modalQuery = '';
        ui.modalIdx = 0;
      } else if (key.ctrl && name === 'r') {
        void fetchArchivedChats();
      } else if (key.ctrl && name === 's') {
        if (n > 0) void resumeArchivedChatAction(items[curIdx], { pinToSide: true });
      } else if (name === 'backspace') {
        ui.modalQuery = ui.modalQuery.slice(0, previousCharacter(ui.modalQuery, ui.modalQuery.length));
        ui.modalIdx = 0;
      } else if (name === 'return') {
        if (n > 0) void resumeArchivedChatAction(items[curIdx], { pinToSide: false });
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        ui.modalQuery += str;
        ui.modalIdx = 0;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'board') {
      const entries = Array.isArray(ui.server?.board) ? ui.server.board : [];
      const n = entries.length;
      const nav = menuNavIndex(name, n ? ((ui.modalIdx % n) + n) % n : 0, n, Math.max(1, Math.floor(((process.stdout.rows || 36) - 14) / 3)));
      if (nav !== null) ui.modalIdx = nav;
      else if (name === 'return') {
        ui.modal = null;
        ui.modalQuery = '';
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'offload') {
      const OFFLOAD_ROWS = 4;
      const selRow = ((ui.modalIdx % OFFLOAD_ROWS) + OFFLOAD_ROWS) % OFFLOAD_ROWS;
      const nav = menuNavIndex(name, selRow, OFFLOAD_ROWS);
      const applyRow = (dir) => {
        if (selRow === 0) void setOffloadMode(teciApiOn() ? 'off' : 'on');
        else if (selRow === 1) {
          const ids = TX_PRESETS.map((p) => p.id);
          const cur = ui.server?.activationLayer?.preset || 'auto';
          setTxPreset(ids[(ids.indexOf(cur) + dir + ids.length) % ids.length]);
        } else if (selRow === 2) void stepOffloadFleetCap(dir);
        else if (selRow === 3) stepTeciSize(dir, dir > 0);
      };
      if (nav !== null) ui.modalIdx = nav;
      else if (name === 'space' || str === ' ' || name === 'left' || name === 'right') {
        applyRow(name === 'left' ? -1 : 1);
      } else if (name === 'return') {
        applyRow(1);
        ui.modal = null;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'accounts') {
      const accts = getTeloginsModel().accounts;
      const n = Math.max(1, accts.length);
      const selIdx = ((ui.modalIdx % n) + n) % n;
      const curAcct = accts[selIdx];
      const nav = menuNavIndex(name, selIdx, accts.length);
      if (nav !== null) ui.modalIdx = nav;
      else if (name === 'space' || str === ' ' || name === 'return') {
        toggleTeloginAccount(curAcct);
        return;
      } else if (str === '[' || name === 'u' || str === 'u' || (str === 'K' && key.shift)) {
        reorderTeloginAccount(curAcct, 'up');
        return;
      } else if (str === ']' || (!curAcct?.isCustom && (name === 'd' || str === 'd')) || (str === 'J' && key.shift)) {
        reorderTeloginAccount(curAcct, 'down');
        return;
      } else if (name === 'k' || str === 'k') {
        ui.apiKeyEditing = true;
        ui.apiKeyDraft = '';
        scheduleRender();
        return;
      } else if (name === 'x' || str === 'x') {
        clearTeciApiKey();
        return;
      } else if (name === 'e' || str === 'e') {
        toggleExecMode();
        return;
      } else if (name === 't' || str === 't') {
        toggleTeciApiOptIn();
        return;
      } else if (name === 'r' || str === 'r') {
        testTeloginAccounts();
        return;
      } else if (name === 'w' || str === 'w') {
        ui.usageWindow = ui.usageWindow === '5h' ? '7d' : '5h';
      } else if (name === 'l' || str === 'l') {
        if (curAcct && !curAcct.isCustom) {
          clearTeloginLimit(curAcct);
          return;
        }
      } else if ((name === 'd' || str === 'd' || name === 'delete') && curAcct?.isCustom) {
        removeCustomProviderAction(curAcct);
        return;
      } else if (key.meta && name === 'a') {
        ui.modal = null;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'computers') {
      const rows = Array.isArray(ui.computersModalData) && ui.computersModalData.length
        ? ui.computersModalData
        : buildComputersModalRows();
      const n = rows.length;
      const selIdx = n ? ((ui.modalIdx % n) + n) % n : 0;
      const nav = menuNavIndex(name === 'tab' ? (key.shift ? 'up' : 'down') : name, selIdx, n);
      if (nav !== null) {
        ui.modalIdx = nav;
      } else if (name === 'return' || name === 'space' || str === ' ' || str === 'w' || str === 'W') {
        if (rows[selIdx]) void toggleComputerWorkerMode(rows[selIdx]);
        return;
      } else if (str === 'k' || str === 'K') {
        if (ui.server?.passkeySharing?.scopeMode === 'workspaces') {
          void openPasskeyModal();
          setToast('Passkey Sharing is Per-Workspace — toggle workspaces here (or press m for Per-Computer)', 'amber', 3400);
        } else if (rows[selIdx]) {
          void mutatePasskeySharing({ action: 'toggle-target', computerId: rows[selIdx].id });
        }
        return;
      } else if (str === 'p' || str === 'P') {
        void openPasskeyModal();
        return;
      } else if (str === 'r' || str === 'R') {
        void refreshComputersModal({ reconcile: true });
        return;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'passkey') {
      const pk = ui.passkeyModalData || ui.server?.passkeySharing || { enabled: false, scopeMode: 'computers', sourceComputerId: 'auto', targetComputerIds: ['local'], targetWorkspaceIds: [], devices: [], workspaces: [] };
      const scopeMode = pk.scopeMode === 'workspaces' ? 'workspaces' : 'computers';
      const passkeyRows = Array.isArray(pk.rows) ? pk.rows : [];
      const devs = passkeyRows.length ? passkeyRows : (Array.isArray(pk.devices) && pk.devices.length ? pk.devices : buildComputersModalRows());
      const wsRows = passkeyRows.length
        ? passkeyRows.map((row) => ({
            ...row,
            id: row.workspaceId,
            targetEnabled: Boolean(row.workspaceTargetEnabled),
            effectiveAllowed: Boolean(row.workspaceEffectiveAllowed),
          }))
        : (Array.isArray(pk.workspaces) && pk.workspaces.length ? pk.workspaces : getWorkspacesList());
      const rows = scopeMode === 'workspaces' ? wsRows : devs;
      const n = rows.length;
      const selIdx = n ? ((ui.modalIdx % n) + n) % n : 0;
      const selItem = rows[selIdx] || null;
      const nav = menuNavIndex(name === 'tab' ? (key.shift ? 'up' : 'down') : name, selIdx, n);
      if (nav !== null) {
        ui.modalIdx = nav;
      } else if (str === 'm' || str === 'M' || name === 'left' || name === 'right') {
        const nextScope = scopeMode === 'workspaces' ? 'computers' : 'workspaces';
        ui.modalIdx = 0;
        void mutatePasskeySharing({ action: 'set-scope-mode', scopeMode: nextScope }, `Passkey scope → ${nextScope === 'workspaces' ? 'Per workspace' : 'Per computer'}`);
        return;
      } else if (str === 't' || str === 'T') {
        void mutatePasskeySharing({ action: 'set-enabled', enabled: !pk.enabled });
        return;
      } else if (name === 'return' || name === 'space' || str === ' ' || str === 'k' || str === 'K') {
        if (scopeMode === 'workspaces') {
          if (selItem) {
            if (selItem.policy === 'off') {
              setToast(`"${selItem.name}" blocks passkeys by workspace policy — edit in /workspace`, 'amber', 3200);
            } else {
              void mutatePasskeySharing({ action: 'toggle-workspace', workspaceId: selItem.workspaceId || selItem.id });
            }
          }
        } else if (selItem && !selItem.isSource) {
          void mutatePasskeySharing({ action: 'toggle-target', computerId: selItem.id });
        }
        return;
      } else if (str === 's' || str === 'S') {
        if (scopeMode === 'computers' && selItem && selItem.id !== 'local') {
          const nextSrc = pk.sourceComputerId === selItem.id ? 'auto' : selItem.id;
          void mutatePasskeySharing({ action: 'set-source', sourceComputerId: nextSrc }, `Passkey source → ${nextSrc === 'auto' ? 'Auto' : selItem.name}`);
        }
        return;
      } else if (str === 'a' || str === 'A') {
        void mutatePasskeySharing({ action: 'set-source', sourceComputerId: 'auto' }, 'Passkey source → Auto');
        return;
      } else if (str === 'v' || str === 'V') {
        toggleLocalViewPasskeyShare();
        return;
      } else if (str === 'r' || str === 'R') {
        void refreshPasskeyModal();
        return;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'cli-limits') {
      const editor = cliEditor;
      if (!editor || editor.saving) return;
      if (['w', 'c'].includes(name) && !key.ctrl && !key.meta) {
        cycleLaunchScope(name === 'w' ? 'workspaces' : 'computers', key.shift ? -1 : 1);
        return;
      }
      if (!editor.original) return;
      if (name === 'return') { void saveCliLimits(editor); return; }
      const nav = menuNavIndex(name === 'tab' ? (key.shift ? 'up' : 'down') : name, editor.index, cliLimitFields.length, cliLimitFields.length);
      if (nav !== null) {
        editor.index = nav;
        editor.replace = true;
      } else if (editor.scoped && name === 'i') {
        editor.values[editor.index] = '';
        editor.replace = true;
      } else if (name === 'backspace') {
        editor.values[editor.index] = editor.values[editor.index].slice(0, -1);
        editor.replace = false;
      } else if (!key.meta && !key.ctrl && /^[0-9.]+$/.test(str || '')) {
        editor.values[editor.index] = (editor.replace ? '' : editor.values[editor.index]) + str;
        editor.replace = false;
      }
      editor.status = '';
      scheduleRender();
      return;
    }
    if (ui.modal === 'settings') {
      const selIdx = ((ui.settingsIdx % SETTINGS_ROWS) + SETTINGS_ROWS) % SETTINGS_ROWS;
      const nav = menuNavIndex(name, selIdx, SETTINGS_ROWS);
      if (nav !== null) ui.settingsIdx = nav;
      else if (name === 'left' || name === 'right' || name === 'space' || str === ' ' || name === 'return') {
        const d = name === 'left' ? -1 : 1;
        if (selIdx === 0) {
          toggleExecMode();
        } else if (selIdx === 1) {
          const opts = ['ask', 'accept-edits', 'full'];
          const cur = ui.server?.actPermission || 'accept-edits';
          const next = opts[(Math.max(0, opts.indexOf(cur)) + d + opts.length) % opts.length];
          patchSettingsAction({ actPermission: next }, `ACT Permission → ${next}`);
        } else if (selIdx === 2) {
          const opts = TIMEOUT_CHOICES;
          const cur = Number(ui.server?.turnTimeoutSec ?? 1800);
          const ci = opts.indexOf(cur) >= 0 ? opts.indexOf(cur) : (d > 0 ? -1 : 0);
          const next = opts[(ci + d + opts.length) % opts.length];
          patchSettingsAction({ turnTimeoutSec: next }, `Turn time limit → ${formatDurationSec(next)}`);
        } else if (selIdx === 3) {
          const opts = CONTINUATION_CHOICES;
          const cur = parseMaxContinuations(ui.server?.doctor?.policy?.maxTurnTimeoutContinuations ?? 2);
          const ci = opts.indexOf(cur) >= 0 ? opts.indexOf(cur) : (d > 0 ? -1 : 0);
          const next = opts[(ci + d + opts.length) % opts.length];
          patchSettingsAction({ maxTurnTimeoutContinuations: next }, `Automatic continuations → ${next}`);
        } else if (selIdx === 4) {
          setThemeAction();
        } else if (selIdx === 5) {
          const next = !Boolean(ui.server?.microVmMode);
          patchSettingsAction({ microVmMode: next }, next
            ? 'MicroVM Mode → ON (KVM + LUKS2 opt-in enabled)'
            : 'MicroVM Mode → OFF (Fenced Folders + OS fence; files not encrypted on disk)');
        } else if (selIdx === 6) {
          void openComputersModal();
        } else if (selIdx === 7) {
          if (name === 'return') {
            void openPasskeyModal();
          } else {
            const cur = Boolean(ui.server?.passkeySharing?.enabled);
            void mutatePasskeySharing({ action: 'set-enabled', enabled: !cur });
          }
        } else if (selIdx === 11) {
          const enabled = ui.server?.automaticComputeManagement === false;
          patchSettingsAction({ automaticComputeManagement: enabled }, 'Automatic compute management → ' + (enabled ? 'ON' : 'OFF'));
        } else {
          const row = FLEET_SETTING_ROWS[selIdx - 8];
          if (row) {
            const fl = ui.server?.fleetLimits || DEFAULT_PARALLEL_CAPS;
            const raw = Object.prototype.hasOwnProperty.call(fl, row.key) ? fl[row.key] : row.fallback;
            const cur = raw === null || raw === undefined ? row.fallback : raw;
            const opts = row.choices;
            const ci = opts.indexOf(cur) >= 0 ? opts.indexOf(cur) : (d > 0 ? -1 : 0);
            const nextChoice = opts[(ci + d + opts.length) % opts.length];
            const val = nextChoice === 'f(x)' || nextChoice === 'auto' || nextChoice === 'unlimited' ? null : nextChoice;
            patchSettingsAction({ fleetLimits: { [row.key]: val } }, `Fleet ${PARALLEL_LABELS[row.key]} cap → ${nextChoice}`);
          }
        }
        return;
      } else if (key.meta && (str === ',' || name === ',' || key.sequence === '\x1b,')) {
        ui.modal = null;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'add-cli') {
      const stAdd = ui.addCliState || { vendor: 'all', candidates: [] };
      const items = Array.isArray(stAdd.candidates) ? stAdd.candidates : [];
      if (name === 'return' && items.length > 0) {
        const idx = ((ui.modalIdx % items.length) + items.length) % items.length;
        void addSingleDiscoveredCliAction(items[idx]);
      } else if (str === 'a' || str === 'A') {
        void addAllDiscoveredClisAction(stAdd.vendor || 'all');
      } else if (str === 'r' || str === 'R') {
        void openAddCliModal(stAdd.vendor || 'all', { autoAddAll: false });
      } else {
        const nav = menuNavIndex(name, ui.modalIdx, items.length, Math.max(1, (process.stdout.rows || 36) - 12));
        if (nav !== null) ui.modalIdx = nav;
      }
      scheduleRender();
      return;
    }
    if (ui.modal === 'help') {
      const isHelpToggle = name === 'f1' || (key.meta && (str === '?' || name === '?' || key.sequence === '\x1b?'));
      const maxTop = Math.max(0, ui.helpMaxTop || 0);
      const top = Math.max(0, Math.min(maxTop, ui.modalIdx));
      const page = Math.max(1, ui.helpPage || 10);
      if (isHelpToggle || name === 'return' || (name === 'space' && !ui.modalQuery)) {
        ui.modal = null;
        ui.modalQuery = '';
      } else if (name === 'up' || name === 'scroll-up') ui.modalIdx = Math.max(0, top - 1);
      else if (name === 'down' || name === 'scroll-down') ui.modalIdx = Math.min(maxTop, top + 1);
      else if (name === 'pageup') ui.modalIdx = Math.max(0, top - page);
      else if (name === 'pagedown') ui.modalIdx = Math.min(maxTop, top + page);
      else if (name === 'home') ui.modalIdx = 0;
      else if (name === 'end') ui.modalIdx = maxTop;
      else if (key.ctrl && name === 'u') {
        ui.modalQuery = '';
        ui.modalIdx = 0;
      } else if (name === 'backspace') {
        ui.modalQuery = ui.modalQuery.slice(0, previousCharacter(ui.modalQuery, ui.modalQuery.length));
        ui.modalIdx = 0;
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        ui.modalQuery += str;
        ui.modalIdx = 0;
      }
      scheduleRender();
      return;
    }
    // An open menu owns scrolling and paging: a key no menu took never moves the view behind it.
    if (name === 'scroll-up' || name === 'scroll-down' || name === 'pageup' || name === 'pagedown' || name === 'home' || name === 'end') return;
  }

  // Interactive Slash-Command Popover navigation (when draft starts with '/' and no modal open)
  const slashMatches = getMatchingSlashCommands();
  if (slashMatches.length > 0 && !key.shift && !key.meta && !key.ctrl) {
    if (name === 'up') {
      ui.slashIdx = (ui.slashIdx - 1 + slashMatches.length) % slashMatches.length;
      scheduleRender();
      return;
    }
    if (name === 'down') {
      ui.slashIdx = (ui.slashIdx + 1) % slashMatches.length;
      scheduleRender();
      return;
    }
    if (name === 'escape') {
      ui.draft = '';
      ui.cursor = 0;
      ui.slashIdx = 0;
      scheduleRender();
      return;
    }
    if (name === 'tab') {
      const picked = slashMatches[((ui.slashIdx % slashMatches.length) + slashMatches.length) % slashMatches.length];
      ui.draft = picked.cmd === '/native' ? '/native /' : ((picked.args || picked.needsArg) ? `${picked.cmd} ` : picked.cmd);
      ui.cursor = ui.draft.length;
      ui.slashIdx = 0;
      scheduleRender();
      return;
    }
    if (name === 'return') {
      const picked = slashMatches[((ui.slashIdx % slashMatches.length) + slashMatches.length) % slashMatches.length];
      if (picked.cmd === '/queue remove' || picked.cmd === '/queue edit' || picked.cmd === '/native' || (picked.native && picked.needsArg && ui.draft.trim().toLowerCase() !== picked.cmd.toLowerCase())) {
        ui.draft = picked.cmd === '/native' ? '/native /' : `${picked.cmd} `;
        ui.cursor = ui.draft.length;
        ui.slashIdx = 0;
        scheduleRender();
      } else {
        handleSlashCommand(picked.cmd);
      }
      return;
    }
  }

  // Global Shortcuts (keep all Alt+* power-user aliases working silently!)
  if (key.ctrl && name === 'l') { scheduleRender(true); return; }
  if (key.ctrl && name === 'p') { openPaletteModal(); return; }
  if (key.ctrl && !key.meta && name === 'o') { toggleToolTrace(); return; }
  if (name === 'f1' || (key.meta && (str === '?' || name === '?' || key.sequence === '\x1b?'))) { openHelpModal(); return; }
  if (name === 'f2' || key.sequence === '\x1bOQ' || key.sequence === '\x1b[12~') { toggleMouseSelectMode(); return; }
  if (key.meta && !key.ctrl && name === 'c') {
    if (ui.view === 'diffs') copyActiveDiffAction();
    else copyLeadContent('last');
    return;
  }
  if (key.meta && name === 'a') { openAccountsModal(); return; }
  if (key.meta && (str === ',' || name === ',' || key.sequence === '\x1b,')) { ui.modal = 'settings'; ui.settingsIdx = 0; scheduleRender(); return; }
  if (key.meta && name === 'e') { toggleExecMode(); return; }
  if (key.meta && name === 'p') { togglePinActiveOrNext(); return; }
  if (name === 'escape') {
    if (ui.editingQueue) { cancelEditingQueuedMessage(); return; }
    if (ui.view === 'leads') {
      const target = targetLeadForComposer();
      if (target?.status === 'working') { void interruptLeadAction(target); return; }
    }
    if (ui.view === 'leads' && away.dismiss()) return;
    if (ui.view === 'hero') { ui.view = 'leads'; scheduleRender(); return; }
    if (ui.composerTarget !== 'main' || ui.sideEmptyFocused) {
      ui.composerTarget = 'main';
      ui.sideEmptyFocused = false;
      setToast('Composer → Main Lead', 'mint', 1600);
      return;
    }
    return;
  }
  if (ui.view === 'leads' && !ui.draft && away.scroll(name)) return;
  const scrollTargetIsRail = (k) => {
    if (!ui.lastRailWidth || ui.view === 'hero') return false;
    const m = typeof k?.sequence === 'string' ? k.sequence.match(/^\x1b\[<(?:64|65);(\d+);(\d+)M$/) : null;
    return Boolean(m && Number(m[1]) >= 1 && Number(m[1]) <= ui.lastRailWidth);
  };
  const scrollTargetIsSide = (k) => {
    if (ui.view !== 'leads' || !ui.lastSideColStart || !sideLeads()[0]) return false;
    const m = typeof k?.sequence === 'string' ? k.sequence.match(/^\x1b\[<(?:64|65);(\d+);(\d+)M$/) : null;
    if (m && ui.lastSideColStart > 0) return Number(m[1]) >= ui.lastSideColStart;
    return ui.composerTarget !== 'main';
  };
  const stepActiveScroll = (delta, k) => {
    if (ui.view === 'system') {
      const maxS = Math.max(0, ui.systemMaxScroll || 0);
      ui.scrollOffset = Math.max(0, Math.min(maxS, (ui.scrollOffset || 0) - delta));
    } else if (scrollTargetIsSide(k)) {
      ui.sideScrollOffset = Math.max(0, ui.sideScrollOffset + delta);
      if (ui.sideScrollOffset === 0) ui.sideHasNewOutput = false;
    } else {
      ui.scrollOffset = Math.max(0, ui.scrollOffset + delta);
      if (ui.scrollOffset === 0) ui.mainHasNewOutput = false;
    }
    scheduleRender();
  };
  if (name === 'scroll-up') {
    if (scrollTargetIsRail(key)) {
      ui.railScrollLeadIdx = Math.max(0, (ui.railScrollLeadIdx || 0) - 1);
      scheduleRender();
      return;
    }
    stepActiveScroll(3, key);
    return;
  }
  if (name === 'scroll-down') {
    if (scrollTargetIsRail(key)) {
      const total = orderedLeadsForNav().length;
      ui.railScrollLeadIdx = Math.min(Math.max(0, total - 1), (ui.railScrollLeadIdx || 0) + 1);
      scheduleRender();
      return;
    }
    stepActiveScroll(-3, key);
    return;
  }
  if (key.meta && name === 'n') { openSpawnModal(); return; }
  if (key.meta && name === 'f') { forkLeadAction(activeLead()); return; }
  if (key.meta && name === 'x') { closeLeadAction(activeLead()); return; }
  if (key.meta && name === 'm') { openModelModal(); return; }
  if (key.meta && name === 'o') { toggleTeciApi(); return; }
  if ((key.ctrl && name === 'b') || (key.meta && name === 'b') || (key.meta && name === 'l')) { toggleLeftSidebar(); return; }
  if ((key.meta && name === 'v') || str === '\x1c' || key.sequence === '\x1c' || (key.ctrl && (str === '\\' || name === '\\'))) { toggleRightSideChat(); return; }
  if (key.meta && name === 'w') { cycleComposerTarget(); return; }
  if (key.meta && name === 't') { cycleTxPreset(); return; }
  if (key.meta && name === 'r') { toggleTxRisk(); return; }
  if (key.meta && name === 'd') { dispatchWorker('teci'); return; }
  if (key.meta && name === 'k') { openVaultRequestForLead(targetLeadForComposer()); return; }
  if (key.meta && name === 'h') { ui.view = ui.view === 'hero' ? 'leads' : 'hero'; scheduleRender(); return; }

  // Alt+1..6 view tabs
  if (key.meta && ['1', '2', '3', '4', '5', '6'].includes(name || str)) {
    const idx = Number(name || str) - 1;
    if (VIEWS[idx]) { ui.view = VIEWS[idx].id; ui.scrollOffset = 0; ui.sideEmptyFocused = false; scheduleRender(); }
    return;
  }

  // Shift+Tab: Mode toggle Ask ⇄ Work (works anytime!)
  if (key.shift && name === 'tab') {
    const l = targetLeadForComposer();
    if (l) patchTargetLead({ mode: l.mode === 'READ' ? 'ACT' : 'READ' }, `Mode → ${l.mode === 'READ' ? 'Work' : 'Ask'}`);
    return;
  }
  // Tab: Pop out Side Chat (when closed) or toggle Main ⇄ Side Chat focus (when open)
  if (name === 'tab' && !key.shift && !key.meta && !key.ctrl) {
    cycleComposerTarget();
    return;
  }
  if (key.shift && !key.ctrl && !key.meta && (name === 'up' || name === 'down')) {
    walkLeadsVertical(name === 'down' ? 1 : -1);
    return;
  }
  if ((name === 'left' || name === 'right') && !key.ctrl) {
    const direction = name === 'right' ? 1 : -1;
    if (key.shift && !key.meta) {
      walkHorizontalPanes(direction);
      return;
    }
    if (key.meta && !key.shift) {
      cycleLeadParallelism(direction);
      return;
    }
  }
  if (key.meta && !key.ctrl && !key.shift && (name === 'up' || name === 'down')) {
    stepLeadEffort(targetLeadForComposer(), name === 'up' ? 1 : -1);
    return;
  }
  if (key.meta && !key.ctrl && !key.shift && name === 's') {
    stepTeciSize(1, true);
    return;
  }
  // Alt+Q: Toggle Enter behavior while busy (Steer ⇄ Queue)
  if (key.meta && !key.ctrl && name === 'q') {
    toggleEnterBusyMode();
    return;
  }
  // Alt+[/]: Cycle active lead in workspace-grouped rail order.
  if (key.meta && (str === '[' || str === ']')) {
    walkLeadsVertical(str === ']' ? 1 : -1);
    return;
  }

  // Workers view (Alt+2) empty-draft quick keys: 'c' cycle computer, 'd' dispatch worker, 's' stop selected worker
  if (ui.view === 'workers' && !ui.draft && !key.meta && !key.ctrl) {
    const lead = workersViewLead();
    if (lead && (str === 'c' || name === 'c')) {
      const allowed = getAllowedDispatchWorkerComputersForLead(lead);
      if (!allowed.length) return setToast('No worker computers available', 'amber');
      ui.workerTargetCompIdx = (ui.workerTargetCompIdx + 1) % Math.max(1, allowed.length);
      const tc = allowed[ui.workerTargetCompIdx] || { id: 'local', name: 'This computer' };
      setToast(`Worker Target Computer → @${tc.name || tc.id}`, 'white', 2200);
      scheduleRender();
      return;
    }
    if (lead && (str === 'd' || name === 'd')) {
      const allowed = getAllowedDispatchWorkerComputersForLead(lead);
      if (!allowed.length) return setToast('No worker computers available', 'amber');
      const tc = allowed[((ui.workerTargetCompIdx % allowed.length) + allowed.length) % allowed.length] || { id: 'local' };
      dispatchWorker('local', { computerId: tc.id, folder: tc.isConnectWorker ? tc.folder : lead.workspace, objective: `Verify ${workspaceBasename(tc.isConnectWorker ? (tc.folder || lead.workspace) : lead.workspace)}` });
      return;
    }
    if (lead && (str === 's' || name === 's')) {
      const ws = lead.workers || [];
      const sw = ws[Math.max(0, Math.min(ws.length - 1, ui.selectedWorkerIdx))];
      if (sw) stopWorkerAction(lead, sw);
      return;
    }
  }

  // Diffs view (Alt+3) empty-draft quick keys: y Copy diff, w Worktree, p Stage PR
  if (ui.view === 'diffs' && !ui.draft && !key.meta && !key.ctrl) {
    if (str === 'y' || name === 'y') { copyActiveDiffAction(); return; }
    if (str === 'w' || name === 'w') { createWorktreeAction(); return; }
    if (str === 'p' || name === 'p') { stagePrAction(); return; }
  }

  // Offload view (Alt+4) empty-draft quick keys: f Fleet cap (f), n TECI scheduler cap (n), o toggle TECI API
  if (ui.view === 'offload' && !ui.draft && !key.meta && !key.ctrl) {
    if (str === 'f' || name === 'f') { void stepOffloadFleetCap(1); return; }
    if (str === 'n' || name === 'n') { stepTeciSize(1, true); return; }
    if (str === 'o' || name === 'o') { void setOffloadMode(teciApiOn() ? 'off' : 'on'); return; }
  }

  if (ui.view === 'system' && !ui.draft && !key.meta && !key.ctrl) {
    if (str === '[' || str === ']') {
      cycleLaunchScope(str === '[' ? 'workspaces' : 'computers');
      return;
    }
  }
  if (ui.view === 'system' && !ui.draft && !key.meta && !key.ctrl && !key.shift) {
    if (name === 'l') { void openCliLimits(); return; }
    if (name === 'up' || name === 'down') { stepActiveScroll(name === 'up' ? 2 : -2, key); return; }
  }
  // System quick keys for Doctor actions and scrolling when the composer is empty.
  if (ui.view === 'system' && !ui.draft && !key.meta && !key.ctrl) {
    if (str === 'w' || name === 'w') { runDoctorAction('wake'); return; }
    if (str === 'd' || name === 'd') { runDoctorAction('diagnose'); return; }
    if (str === 'c' || name === 'c') { runDoctorAction('clear-cooldowns'); return; }
    if (str === 'a' || name === 'a') { toggleDoctorPolicyField('autoHeal'); return; }
    if (str === 'p' || name === 'p') { toggleDoctorPolicyField('enabled'); return; }
    if (str === 'r' || name === 'r') { void fetchSystemConnectedComputers(true, true); return; }
    if (str === 'b' || name === 'b') { openBoardModal(); return; }
    if (str === 'j' || name === 'j') { stepActiveScroll(-2, key); return; }
    if (str === 'k' || name === 'k') { stepActiveScroll(2, key); return; }
    if (str === 'g' || name === 'home') { ui.scrollOffset = 0; scheduleRender(); return; }
    if (str === 'G' || name === 'end') { ui.scrollOffset = Math.max(0, ui.systemMaxScroll || 0); scheduleRender(); return; }
  }

  // Scroll, terminal composer prompt history, & lead/list navigation:
  // - On Leads view (no modal, no slash menu): bare Up/Down ALWAYS scroll prior prompts (combining session
  //   prompts + the lead's existing role==='user' messages, preserving unsent draft in histDraftBackup).
  //   NEVER hijack bare Up/Down on Leads view to switch leads!
  // - Ctrl+Up/Down cycles leads (or workers/diffs/offload).
  // - Bare Up/Down on Workers/Diffs/Offload (when draft is empty) still navigates those lists.
  if (name === 'pageup') { stepActiveScroll(6, key); return; }
  if (name === 'pagedown') { stepActiveScroll(-6, key); return; }
  const isModNav = (name === 'up' || name === 'down') && key.ctrl;
  if ((name === 'up' || name === 'down') && !key.shift && !key.meta && !key.ctrl && ui.view !== 'diffs' && ui.view !== 'workers' && ui.view !== 'offload') {
    if (ui.editingQueue) {
      stepEditingQueuedMessage(name === 'up' ? -1 : 1);
      return;
    }
    if (name === 'up' && ui.view === 'leads' && ui.histIdx === -1) {
      const qLead = targetLeadForComposer();
      if (qLead && (qLead.queue?.count || 0) > 0) {
        void startEditingQueuedMessage(qLead);
        return;
      }
    }
    const prompts = getComposerPromptHistory();
    if (name === 'up') {
      if (prompts.length > 0) {
        if (ui.histIdx === -1) ui.histDraftBackup = ui.draft;
        ui.histIdx = Math.min(prompts.length - 1, ui.histIdx + 1);
        ui.draft = prompts[ui.histIdx] || '';
        ui.cursor = ui.draft.length;
        ui.slashIdx = 0;
        scheduleRender();
      }
    } else if (ui.histIdx >= 0) {
      ui.histIdx = ui.histIdx - 1;
      ui.draft = ui.histIdx >= 0 ? (prompts[ui.histIdx] || '') : ui.histDraftBackup;
      ui.cursor = ui.draft.length;
      ui.slashIdx = 0;
      scheduleRender();
    }
    return;
  }
  if ((name === 'up' || name === 'down') && (isModNav || (!key.meta && !key.ctrl && !ui.draft && (ui.view === 'diffs' || ui.view === 'workers' || ui.view === 'offload')))) {
    if (ui.view === 'diffs') {
      const n = (activeLead()?.diffs || []).length;
      if (n > 0) {
        ui.selectedDiffIdx = (ui.selectedDiffIdx + (name === 'down' ? 1 : -1) + n) % n;
        ui.scrollOffset = 0;
        scheduleRender();
      }
      return;
    }
    if (ui.view === 'workers') {
      const n = (workersViewLead()?.workers || []).length;
      if (n > 0) {
        ui.selectedWorkerIdx = (ui.selectedWorkerIdx + (name === 'down' ? 1 : -1) + n) % n;
        scheduleRender();
      }
      return;
    }
    if (ui.view === 'offload') {
      const cur = ui.server?.activationLayer?.preset || 'auto';
      const ids = TX_PRESETS.map((p) => p.id);
      const d = name === 'down' ? 1 : -1;
      const next = ids[(ids.indexOf(cur) + d + ids.length) % ids.length];
      setTxPreset(next);
      return;
    }
    // Leads (and default) via Alt+Up/Down or Ctrl+Up/Down: Switch Active Lead in workspace-grouped order!
    walkLeadsVertical(name === 'down' ? 1 : -1);
    return;
  }

  // Composer cursor & editing
  if (name === 'left' && !key.shift && !key.meta && !key.ctrl) {
    ui.cursor = previousCharacter(ui.draft, ui.cursor);
    scheduleRender();
    return;
  }
  if (name === 'right' && !key.shift && !key.meta && !key.ctrl) {
    ui.cursor = nextCharacter(ui.draft, ui.cursor);
    scheduleRender();
    return;
  }
  if (name === 'home' || (key.ctrl && name === 'a')) {
    ui.cursor = 0;
    scheduleRender();
    return;
  }
  if (name === 'end' || (key.ctrl && name === 'e')) {
    if (name === 'end' && ui.view === 'leads') {
      const targetSide = scrollTargetIsSide(key);
      const isScrolled = targetSide ? ui.sideScrollOffset > 0 : ui.scrollOffset > 0;
      if (isScrolled && (!ui.draft || key.meta || key.ctrl || ui.cursor >= ui.draft.length)) {
        if (targetSide) {
          ui.sideScrollOffset = 0;
          ui.sideHasNewOutput = false;
        } else {
          ui.scrollOffset = 0;
          ui.mainHasNewOutput = false;
          mainViewMemo.key = '';
        }
        scheduleRender();
        return;
      }
    }
    ui.cursor = ui.draft.length;
    scheduleRender();
    return;
  }
  if (key.ctrl && name === 'u') {
    ui.draft = '';
    ui.cursor = 0;
    ui.slashIdx = 0;
    ui.histIdx = -1;
    ui.histDraftBackup = '';
    scheduleRender();
    return;
  }
  if (key.ctrl && name === 'w') {
    const before = ui.draft.slice(0, ui.cursor).replace(/\S+\s*$/, '');
    const after = ui.draft.slice(ui.cursor);
    ui.draft = before + after;
    ui.cursor = before.length;
    ui.slashIdx = 0;
    scheduleRender();
    return;
  }
  if (name === 'return') {
    if (ui.editingQueue) {
      void saveEditingQueuedMessage();
      return;
    }
    if (ui.draft.trim()) {
      if (!/^\/vault(?:\s|$)/.test(ui.draft.trim())) {
        ui.history.unshift({ leadId: targetLeadForComposer()?.id || null, text: ui.draft.trim() });
        if (ui.history.length > 60) ui.history.pop();
      }
    }
    ui.histIdx = -1;
    ui.histDraftBackup = '';
    sendPrompt(ui.draft, ui.enterBusyMode);
    return;
  }
  if (name === 'backspace') {
    if (ui.cursor > 0) {
      const start = previousCharacter(ui.draft, ui.cursor);
      ui.draft = ui.draft.slice(0, start) + ui.draft.slice(ui.cursor);
      ui.cursor = start;
      ui.slashIdx = 0;
      scheduleRender();
    }
    return;
  }
  if (name === 'delete') {
    if (ui.cursor < ui.draft.length) {
      ui.draft = ui.draft.slice(0, ui.cursor) + ui.draft.slice(nextCharacter(ui.draft, ui.cursor));
      ui.slashIdx = 0;
      scheduleRender();
    }
    return;
  }
  if (str && !key.ctrl && !key.meta && str >= ' ') {
    insertDraftText(str);
  }
}

const enterTerminal = '\x1b[?1049h\x1b[>4;2m\x1b[>1u\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l';
const leaveTerminal = '\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?7h\x1b[?25h\x1b[?1049l';
const hasJobControl = process.platform !== 'win32' && process.stdin.isTTY;
let terminalSuspended = false;

function terminalJob() {
  if (!hasJobControl) return null;
  try {
    let group, foreground;
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/self/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      group = Number(fields[2]);
      foreground = Number(fields[5]);
    } else {
      // Darwin and BSD expose the controlling terminal's foreground group through ps.
      const out = execFileSync('/bin/ps', ['-o', 'pgid=', '-o', 'tpgid=', '-p', String(process.pid)], { encoding: 'utf8' });
      [group, foreground] = out.trim().split(/\s+/).map(Number);
    }
    if (group > 0 && foreground > 0) return { group, foreground };
  } catch {}
  return null;
}

function suspendFromSignal() { suspendTerminal(false); }

function suspendTerminal(wholeJob) {
  if (terminalSuspended || ui.closing) return;
  const job = terminalJob();
  if (wholeJob && (!job || job.group !== job.foreground)) return;
  terminalSuspended = true;
  process.stdin.pause();
  process.stdin.setRawMode?.(false);
  process.stdout.write(leaveTerminal, () => {
    if (ui.closing) return;
    process.off('SIGTSTP', suspendFromSignal);
    // In raw mode the kernel does not deliver the typed suspend character to the job.
    process.kill(wholeJob ? -job.group : process.pid, 'SIGTSTP');
    process.on('SIGTSTP', suspendFromSignal);
    resumeTerminal();
  });
}

function resumeTerminal() {
  if (!terminalSuspended || ui.closing) return;
  const job = terminalJob();
  if (job && job.group !== job.foreground) {
    // A shell's bg command leaves the terminal with the shell until fg.
    process.kill(-job.group, 'SIGTTIN');
    return;
  }
  terminalSuspended = false;
  process.stdout.write(enterTerminal);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  scheduleRender(true);
}

function terminalRestoreSequence() {
  return leaveTerminal + needsTerminal.restore();
}

function restoreAfterCrash() {
  if (ui.closing) return;
  try { process.stdin.setRawMode?.(false); } catch {}
  try { fs.writeSync(1, terminalRestoreSequence()); } catch {}
}

function installTerminalRestoration() {
  process.on('SIGINT', () => cleanupAndExit(0));
  process.on('SIGTERM', () => cleanupAndExit(0));
  if (process.platform !== 'win32') process.on('SIGHUP', () => cleanupAndExit(129));
  if (process.stdout.isTTY) {
    process.once('exit', restoreAfterCrash);
    needsTerminal.start(needsAttention(ui.server), readNeedsBell());
  }
}
function cleanupAndExit(code = 0) {
  if (ui.closing) return;
  ui.closing = true;
  const reloading = code === 75 && reloadChannel && process.connected;
  if (!reloading && ui.connected) away.saveExit();
  if (heroAnimTimer) { clearInterval(heroAnimTimer); heroAnimTimer = null; }
  if (viewPasskeyBridge) { void viewPasskeyBridge.stop().catch(() => {}); viewPasskeyBridge = null; }
  clearSseTimers();
  try { sseReq?.destroy(); } catch {}
  try { termInRef?.close?.(); } catch {}
  try { process.stdin.setRawMode?.(false); } catch {}
  process.stdout.write(terminalSuspended ? needsTerminal.restore() : terminalRestoreSequence(), () => {
    if (reloading && process.connected) {
      process.send({ type: 'tui:reload', session: captureReloadSession() }, () => process.exit(code));
    } else process.exit(code);
  });
}

let termInRef = null;
const needsTerminal = createNeedsTerminal(text => process.stdout.write(text));
const away = createAwayView(BASE_URL, () => {
  mainViewMemo.key = '';
  scheduleRender();
}, (message) => setToast(message, 'rose'));

// ---------------------------------------------------------------------------
// Main Entry (Snapshot Mode OR Interactive Live Mode)
// ---------------------------------------------------------------------------
await restoreReloadSession();
await fetchInitialState();

if (SNAPSHOT_SIZE) {
  if (SNAPSHOT_VIEW === 'away') await away.open(argVal('--since'));
  const [sw, sh] = SNAPSHOT_SIZE.split('x').map(Number);
  const lines = buildFrame(sw || 144, sh || 40);
  process.stdout.write(lines.join('\n') + '\n', () => process.exit(0));
} else {

installTerminalRestoration();
if (hasJobControl) {
  process.on('SIGTSTP', suspendFromSignal);
  process.on('SIGCONT', resumeTerminal);
}
terminalSuspended = true;
resumeTerminal();

const rawStdin = process.stdin;
const termIn = createTerminalInput({ escapeCodeTimeout: 60, onClick: handleMouseClick, onPointer: selectAtPointer });
termInRef = termIn;
termIn.on('keypress', (str, key) => handleKey(str, key));
let lastTerminalInputAt = 0;
rawStdin.on('data', (buf) => { lastTerminalInputAt = Date.now(); termIn.write(buf); });

process.stdout.on('resize', () => scheduleRender(true));

setInterval(() => {
  ui.spinFrame = (ui.spinFrame + 1) % SPINNER.length;
  if (ui.view !== 'hero' && ui.server?.leads?.some((l) => l.status === 'working' || activeReachWorker(l))) scheduleRender();
}, 260).unref();

// Hot self-reload hook: if teharness-tui.mjs is upgraded on disk, exit cleanly with code 75
// so the terminal launcher loop restarts straight into the new TUI build.
// A launcher that sets TEHARNESS_TUI_FOLLOW (a release link such as an install's `current`) also gets a reload
// when that link moves to another release, since a new release never rewrites this build's own file. The reload
// waits for a short pause in typing; the launcher carries drafts and the open view into the new build.
const FOLLOW_LINK = hasFlag('--hot-reload') ? (process.env.TEHARNESS_TUI_FOLLOW || '') : '';
const SELF_ROOT = (() => { try { return fs.realpathSync(path.dirname(__dirname)); } catch { return ''; } })();
function followedReleaseMoved() {
  if (!FOLLOW_LINK || !SELF_ROOT) return false;
  try {
    const target = fs.realpathSync(FOLLOW_LINK);
    return target !== SELF_ROOT && fs.statSync(path.join(target, 'tui', 'teharness-tui.mjs')).isFile();
  } catch { return false; }
}
if (SELF_MTIME_MS > 0 && hasFlag('--hot-reload')) {
  setInterval(() => {
    try {
      const cur = fs.statSync(__filename).mtimeMs;
      if (cur > SELF_MTIME_MS + 100) {
        cleanupAndExit(75);
      } else if (Date.now() - lastTerminalInputAt > 3000 && followedReleaseMoved()) {
        cleanupAndExit(75);
      }
    } catch {}
  }, 1500).unref();
}

connectSse();
try {
  viewPasskeyStateDir = resolveHarnessStateDir();
  if (FLAG_SHARE_PASSKEY) viewPasskeyCfg = writeViewPasskeyConfig(viewPasskeyStateDir, { enabled: true });
  else if (FLAG_NO_SHARE_PASSKEY) viewPasskeyCfg = writeViewPasskeyConfig(viewPasskeyStateDir, { enabled: false });
  else viewPasskeyCfg = readViewPasskeyConfig(viewPasskeyStateDir);
  if (viewPasskeyCfg.enabled) ensureViewPasskeyBridge();
} catch {}
syncHeroTimer();
renderLive();
if (reloadedSession?.away) void away.restore(reloadedSession.away);
else void away.startup();
if (reloadedSession?.queue) void openQueueDialog(reloadedSession.queue.leadId, reloadedSession.queue.index);
}
