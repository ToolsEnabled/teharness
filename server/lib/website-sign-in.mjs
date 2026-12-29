import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canSaveSignInLogin, exactSiteAccounts, signInIdentity, signInSiteAccounts, takeVaultPrompt, validHost } from './vault-ui.mjs';
import { computerRuntimeDir } from '../../bin/computer-command.mjs';

const run = promisify(execFile);
// A terminal composer draws its caret as a real block glyph (U+258F); copying the
// rendered row and pasting it back sends that glyph (2026-12-05 incident). Remove
// trailing caret/zero-width/control glyphs, and any right after a leading slash
// command, before a command is recognised. Inner text is left as typed.
const CARET_GLYPHS = '\\u2580-\\u259F\\u200B-\\u200D\\u2060\\uFEFF';
const trailingCaret = new RegExp('[' + CARET_GLYPHS + '\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]+(?=\\s*$)', 'u');
const commandCaret = new RegExp('^(\\s*\\/\\/?[A-Za-z][\\w:.-]*)[' + CARET_GLYPHS + ']+', 'u');
export function stripCursorGlyphs(text) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (let i = 0; i < 8 && trailingCaret.test(out); i++) out = out.replace(trailingCaret, '');
  return out.replace(commandCaret, '$1');
}
export const isWebsiteSignIn = text => /^\/sign-in(?:\s|$)/i.test(text);
export const isWebsitePasswordReset = text => /^\/reset-password(?:\s|$)/i.test(text);
export const isFormCompletion = text => /^\/form-completion(?:\s|$)/i.test(text);
const aliases = new Map([
  ['gmail', 'mail.google.com'],
  ['github', 'github.com'],
  ['cloudflare', 'dash.cloudflare.com'],
  ['porkbun', 'porkbun.com'],
]);
export const accountName = value => typeof value === 'string' && /^[\w.+@-]{1,120}$/.test(value) && value !== 'unidentified';
const authPathRe = /(?:^|\/)(?:log[-_]?in|sign[-_]?in|sign[-_]?up|logout|oauth2?|authorize|challenge|reset(?:[-_]?password)?|forgot(?:[-_]?password)?|recover(?:y)?|mfa)(?:[./]|$)/i;

function isOwnerWorkspace(scope) {
  if (scope.vaultScope !== 'user' || !scope.workspaceId) return false;
  const raw = process.env.TEHARNESS_OWNER_WORKSPACE_ID || '';
  return raw.split(',').map(item => item.trim()).filter(Boolean).includes(scope.workspaceId);
}

export function normalizeSignInTargetUrl(rawUrl, fallbackSite = '') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl;
  try {
    const u = new URL(rawUrl.trim());
    const p = u.pathname.toLowerCase();
    const looksOAuth = /(?:^|\/)(?:o\/oauth2|oauth2?\/authorize|authorize|oidc\/auth|connect\/authorize)(?:\/|$)/.test(p)
      || (u.searchParams.has('client_id') && u.searchParams.has('redirect_uri'));
    if (looksOAuth) {
      const redir = u.searchParams.get('redirect_uri');
      if (redir) {
        try {
          const ru = new URL(redir);
          if (/^https?:$/.test(ru.protocol) && ru.hostname && ru.hostname !== 'localhost' && ru.hostname !== '127.0.0.1') {
            return `https://${ru.hostname}/`;
          }
        } catch {}
      }
      if (fallbackSite) return `https://${fallbackSite}/`;
      return `${u.origin}/`;
    }
  } catch {}
  return rawUrl;
}

// An OAuth/OpenID authorization request: client_id plus a redirect,
// response_type or scope parameter, or an /oauth2/auth-style path. Such a
// URL is a sign-in target (the flow signs in to the IdP origin and
// completes consent inside the authenticated session), not sensitive login
// detail.
function isOAuthAuthorizationRequest(u) {
  const keys = new Set();
  for (const k of u.searchParams.keys()) keys.add(k.toLowerCase());
  if (keys.has('client_id') && (keys.has('redirect_uri') || keys.has('response_type') || keys.has('scope') || keys.has('request_uri') || keys.has('request'))) return true;
  return /\/(?:o\/)?oauth2?\/(?:v[0-9.]+\/)?(?:authorize|auth)(?:\/|$)/i.test(u.pathname);
}

function destination(word) {
  if (!word || /[\\?#@\s]/.test(word)) return null;
  const address = aliases.get(word.toLowerCase()) || word;
  if (!/^(?:https:\/\/)?[a-z0-9.-]+(?:\/[a-z0-9._~%/-]*)?$/i.test(address) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(address)) return null;
  try {
    const url = new URL(address.includes('://') ? address : 'https://' + address);
    return validHost(url.hostname) ? url : null;
  } catch { return null; }
}

// Only a complete, single-site imperative is interchangeable with a local command.
export function websiteAccessCommand(text) {
  if (typeof text !== 'string' || /[\r\n]/.test(text)) return null;
  const request = text.trim().replace(/^please +/i, '').replace(/\.$/, '');
  const signIn = /^(?:sign|log)(?: +me)? +(?:in(?: +to)?|into|in +at) +([^ ]+)(?: +as +([^ ]+))?$/i.exec(request);
  const reset = /^reset +(?:my |the )?password +(?:for|at|on) +([^ ]+)(?: +as +([^ ]+))?$/i.exec(request);
  const match = signIn || reset;
  if (!match || (match[2] && !accountName(match[2]))) return null;
  const url = destination(match[1]);
  if (!url || (!aliases.has(match[1].toLowerCase()) && !url.hostname.includes('.'))) return null;
  const command = signIn ? '/sign-in' : (match[2] ? '/reset-password target' : '/reset-password');
  return command + ' ' + url.href + (match[2] ? ' as ' + match[2] : '');
}

function extractDestinationFromPrompt(spec) {
  if (!spec || /[?#]|:\/\/[^\s/]*@/.test(spec)) return null;
  const urls = [];
  for (const rawToken of spec.split(/\s+/)) {
    const token = rawToken.replace(/^[("'[]+|[.,;:!?)"'\]]+$/g, '');
    if (!token) continue;
    const isExplicit = /^https:\/\//i.test(token) || aliases.has(token.toLowerCase());
    if (!isExplicit) continue;
    const parsed = destination(token);
    if (parsed && !urls.some(item => item.href === parsed.href)) urls.push(parsed);
  }
  if (urls.length === 1) return urls[0];
  return null;
}

function parseSignInSpec(spec) {
  const cleaned = spec.replace(/^target\s+/i, '').replace(/^(?:sign\s+in\s+)?to\s+/i, '').trim();
  if (!cleaned) return { url: null, account: null, task: '' };
  const structured = /^(\S+)(?:\s+(?:as|for)\s+([\w.+@-]+))?(?:\s+(?:--|and(?:\s+then)?)\s+([\s\S]+))?$/i.exec(cleaned);
  if (structured) {
    const url = destination(structured[1]);
    if (url && (!structured[2] || accountName(structured[2]))) {
      return { url, account: structured[2] || null, task: (structured[3] || '').trim() };
    }
  }
  const leading = /^(\S+)\s+([\s\S]+)$/.exec(cleaned);
  if (leading && !/^(?:as|for|--|and)\b/i.test(leading[2])) {
    const url = destination(leading[1]);
    if (url) {
      const rest = leading[2].trim();
      const safeTask = !/[?#]|:\/\/[^\s/]*@/.test(rest) ? rest : '';
      return { url, account: null, task: safeTask };
    }
  }
  const inferred = extractDestinationFromPrompt(cleaned);
  const safeTask = !/[?#]|:\/\/[^\s/]*@/.test(cleaned) ? cleaned : '';
  return { url: inferred, account: null, task: safeTask };
}

async function signInCardBackend(scope) {
  const policy = String(scope?.computerCardIsolation || 'auto');
  if (policy === 'host-isolated' || policy === 'off') return 'host-isolated';
  try {
    const { persistentMicroVmReady } = await import('./computer-card-microvm.mjs');
    if (persistentMicroVmReady(process.env, process.env.TEHARNESS_STATE_DIR || null)) return 'microvm';
  } catch {}
  return 'host-isolated';
}

async function prepare(flow, scope, { assisted = false } = {}) {
  const env = { ...process.env, TEHARNESS_WORKSPACE_ID: scope.workspaceId || 'local' };
  delete env.TEHARNESS_COMPUTER_SIGN_IN;
  if (assisted) env.TEHARNESS_COMPUTER_SIGN_IN = '1';
  if (scope.vaultDir) env.XDG_CONFIG_HOME = path.join(scope.vaultDir, 'config');
  const cli = fileURLToPath(new URL('../../bin/teharness.mjs', import.meta.url));
  const backend = await signInCardBackend(scope);
  const { stdout } = await run(process.execPath, [cli, 'computer', 'prepare', flow.url, '--backend', backend],
    { env, timeout: 25_000, maxBuffer: 4096 });
  const id = /^\[TEHarness computer: ([a-f0-9]{32})\]$/.exec(stdout.trim())?.[1];
  if (!id) throw new Error('Could not prepare Firefox');
  return id;
}

function opened(flow) {
  try {
    if (!flow?.cardId || !/^[a-f0-9]{32}$/.test(flow.cardId)) return false;
    const dir = computerRuntimeDir(flow.cardId);
    const request = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));
    return request.workspace === (flow.workspaceId || 'local') && request.url === flow.url &&
      fs.statSync(path.join(dir, 'ready')).isFile() &&
      !fs.existsSync(path.join(dir, 'closed')) &&
      !fs.existsSync(path.join(dir, 'browser-exited'));
  } catch { return false; }
}

// Only use the operator's existing official CLI in the workspace bound by the hub operator.
// Neither user text nor workspace names select executables, commands, profiles or credentials.
async function cliConnector(flow, scope) {
  if (scope.vaultScope !== 'user' || !scope.workspaceId || new URL(flow.url).pathname !== '/') return false;
  const binding = process.env.TEHARNESS_SIGN_IN_CONNECTOR_WORKSPACE_ID || process.env.TEHARNESS_OWNER_WORKSPACE_ID || '';
  const allowed = binding.split(',').map(item => item.trim()).filter(Boolean);
  if (!allowed.includes(scope.workspaceId)) return false;
  const opts = { timeout: 5500, maxBuffer: 32768, env: { ...process.env, GH_PROMPT_DISABLED: '1', CI: 'true' } };
  try {
    if (flow.site === 'github.com') {
      const { stdout } = await run('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], opts);
      return stdout.trim() === flow.account;
    }
    if (flow.site === 'mail.google.com') {
      const { stdout } = await run('gws', ['gmail', 'users', 'getProfile', '--params', '{"userId":"me"}'], opts);
      return JSON.parse(stdout).emailAddress === flow.account;
    }
  } catch { /* Unavailable or different account. Offer the normal computer card. */ }
  return false;
}

export function sameSiteOrigin(a, b) {
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.protocol !== 'https:' || ub.protocol !== 'https:' || ua.port || ub.port) return false;
    const ha = ua.hostname.toLowerCase();
    const hb = ub.hostname.toLowerCase();
    return ha === hb || ha === 'www.' + hb || hb === 'www.' + ha;
  } catch { return false; }
}

export function authenticatedDestination(flow, address) {
  if (!/^https:\/\//i.test(address || '')) return false;
  const actual = destination(address);
  const expected = new URL(flow.url);
  if (!actual || !sameSiteOrigin(actual.origin, expected.origin)) return false;
  try {
    if (authPathRe.test(decodeURIComponent(actual.pathname))) return false;
    return actual.pathname === expected.pathname || expected.pathname === '/' || authPathRe.test(decodeURIComponent(expected.pathname));
  } catch { return false; }
}

export function verificationInstruction(flow) {
  const command = flow.kind === 'reset-password' ? '/reset-password' : '/sign-in';
  return 'Check the account on the signed-in page in Firefox. Enter ' + command + ' verified ' + flow.id +
    ' <displayed HTTPS URL> <displayed account>. Omit the query and fragment.';
}

function nextSignInStep(flow) {
  if (flow.phase === 'target') {
    // The sign-in card below carries the next action (owner 2026-12-05: never
    // answer /sign-in with an instruction to enter /sign-in).
    if (flow.url) return 'Choose the account on the sign-in card below to open ' + flow.site + '.';
    return 'Choose the website on the sign-in card below.';
  }
  if (flow.phase === 'preflight') return 'TEVault could not be read for ' + flow.site + '. Retry from the sign-in card below.';
  if (flow.phase === 'confirm' || flow.phase === 'recovery') {
    return 'Password recovery moved to /reset-password. Use /reset-password to recover your account.';
  }
  const card = flow.cardId ? '\n[TEHarness computer: ' + flow.cardId + ']' : '';
  if (flow.phase === 'save') return 'Complete recovery for ' + flow.account + ' at ' + flow.site +
    ' in Firefox, then save the new login in the private TEVault card.' + card;
  return 'Open Firefox and check ' + flow.url + ' for ' + flow.account + '. ' + verificationInstruction(flow) +
    ' If recovery is required, use /reset-password.' + card;
}

export async function advanceWebsitePasswordReset({ text, prior, scope, pendingSignIn = null }) {
  const input = text.replace(/^\/reset-password\s*/i, '').trim();
  const [verb, id, site, account, ...extra] = input.split(/\s+/);
  const command = '/reset-password';
  const owner = isOwnerWorkspace(scope);
  const result = (flow, message) => ({ flow, message });
  const instructions = flow => {
    const card = flow.cardId ? '\n[TEHarness computer: ' + flow.cardId + ']' : '';
    if (flow.phase === 'identify') {
      return 'Open Firefox for ' + flow.url + ' to start account recovery and identify the account. ' +
        'Then enter ' + command + ' target ' + flow.url + ' as <account>.' + card;
    }
    if (flow.phase === 'save') {
      return 'Complete the provider recovery for ' + flow.account + ' at ' + flow.site +
        ' in Firefox, then save the replacement login in the private TEVault card.' + card;
    }
    if (flow.phase === 'verify') {
      return 'TEVault saved and verified the replacement login for ' + flow.account + '. ' + verificationInstruction(flow) + card;
    }
    const confirm = owner ? 'ready ' + flow.id : 'confirm ' + flow.id + ' ' + flow.site + ' ' + flow.account;
    return 'Open Firefox for ' + flow.site + ' (' + flow.account + '). Once Firefox is open, enter ' +
      command + ' ' + confirm + ' before changing the password.' + card;
  };

  if (prior && (prior.workspaceId !== scope.workspaceId || prior.vaultScope !== scope.vaultScope))
    throw new Error('Reopen password reset in its original workspace.');

  if (['ready', 'confirm', 'verified', 'retry', 'cancel'].includes(verb)) {
    if (!prior || id !== prior.id) throw new Error('This password reset request is no longer current.');
    if (verb === 'cancel' && !site && ['identify', 'browser'].includes(prior.phase)) {
      return result(null, 'Password reset canceled.');
    }
    if (verb === 'retry' && !site) {
      const flow = { ...prior, cardId: await prepare(prior, scope) };
      return result(flow, instructions(flow));
    }
    if (verb === 'verified' && prior.phase === 'verify' && !extra.length &&
        account === prior.account && authenticatedDestination(prior, site) && opened(prior)) {
      return result(null, 'Password reset verified and saved in TEVault for ' + prior.account + ' at ' + prior.site + '.');
    }
    const authorized = owner ? verb === 'ready' && !site
      : verb === 'confirm' && site === prior.site && account === prior.account && !extra.length;
    if (authorized && prior.phase === 'browser' && opened(prior)) {
      if (!await canSaveSignInLogin(scope)) throw new Error('TEVault cannot verify a replacement login yet. Keep the current password.');
      const flow = { ...prior, phase: 'save' };
      return result(flow, instructions(flow));
    }
    return result(prior, instructions(prior));
  }

  if (prior) {
    if (verb === 'target' && prior.phase === 'identify') {
      const match = /^target\s+(\S+)\s+(?:as|for)\s+(\S+)$/i.exec(input);
      const url = destination(match?.[1]);
      if (!url || !accountName(match?.[2])) {
        return result(prior, 'Enter ' + command + ' target ' + prior.url + ' as <account>.');
      }
      if (!await canSaveSignInLogin(scope)) throw new Error('TEVault cannot verify a replacement login yet. Keep the current password.');
      const nextFlow = {
        ...prior,
        phase: 'browser',
        site: url.hostname,
        url: url.href,
        account: match[2],
      };
      if (url.href !== prior.url || !nextFlow.cardId) nextFlow.cardId = await prepare(nextFlow, scope);
      return result(nextFlow, instructions(nextFlow));
    }
    return result(prior, instructions(prior));
  }

  // Owner 2026-12-05: never answer with an instruction to type the command again.
  // Without a usable recovery address the hub shows the site card instead.
  const chooseSite = () => ({ flow: null, need: 'site', hints: signInSiteHints(input),
    message: /[?#@]|\bhttp:\/\//i.test(input)
      ? 'That recovery address has a query or login details, so it was not opened. Choose the website for password recovery.'
      : 'Choose the website for password recovery.' });
  const parsedSpec = input
    ? /^(?:target\s+)?(\S+)(?:\s+(?:as|for)\s+(\S+))?$/i.exec(input)
    : null;
  if (input && !parsedSpec) return chooseSite();
  const rawTarget = parsedSpec?.[1] || pendingSignIn?.url || pendingSignIn?.site || '';
  const url = destination(rawTarget);
  if (!url) return chooseSite();
  let targetAccount = parsedSpec?.[2] || null;
  if (targetAccount && !accountName(targetAccount)) return chooseSite();
  if (!await canSaveSignInLogin(scope)) throw new Error('TEVault cannot verify a replacement login yet. Keep the current password.');

  if (!targetAccount && pendingSignIn?.account && pendingSignIn.site === url.hostname && accountName(pendingSignIn.account)) {
    targetAccount = pendingSignIn.account;
  }
  if (!targetAccount) {
    try {
      const rows = await exactSiteAccounts(url.hostname, scope);
      const validRows = rows.filter(row => accountName(row.label));
      if (validRows.length === 1) targetAccount = validRows[0].label;
    } catch { /* Proceed to account identification if metadata lookup is unavailable. */ }
  }

  const flow = {
    id: crypto.randomUUID(),
    kind: 'reset-password',
    workspaceId: scope.workspaceId,
    vaultScope: scope.vaultScope,
    phase: targetAccount ? 'browser' : 'identify',
    site: url.hostname,
    url: url.href,
    account: targetAccount,
  };
  flow.cardId = await prepare(flow, scope);
  return result(flow, instructions(flow));
}

// A free-form request can name a service or a domain. Only the resolved HTTPS
// destination and safe account label leave this parser.
const bareSignIn = /^(?:(?:please\s+)?(?:sign|log)\s+(?:me\s+)?in(?:\s+(?:here|there))?[.!]?)?$/i;
// After an explicit /sign-in only: a courtesy word ("/sign-in please") is not a
// new task. With a pending or contextual site it resumes the zero-token browser
// sign-in for that site, exactly like a bare /sign-in. Plain chat never uses it.
const courtesySignIn = /^(?:please|pls|ok(?:ay)?|yes|go(?:\s+ahead)?|continue|now|again|try\s+again|do\s+it)(?:[\s,]+(?:please|pls|now|again|thanks?))*[.!]*$/i;
const resumesSignIn = input => bareSignIn.test(input) || courtesySignIn.test(input);
// Accept structured compatibility syntax without reserving common prose verbs.
function isLegacySignIn(text) {
  const input = String(text).replace(/^\/sign-in(?:\s+|$)/i, '').trim();
  const [verb, arg, ...rest] = input.split(/\s+/);
  if (verb?.toLowerCase() === 'target') return Boolean(arg && (pureSiteSignInTarget(arg) || /^https?:\/\//i.test(arg)));
  if (!arg || !/^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|id-[\w-]+)$/i.test(arg)) return false;
  if (/^verified$/i.test(verb)) return rest.length === 2 && /^https:\/\//i.test(rest[0]) && accountName(rest[1]);
  return /^(?:retry|cancel|reset|confirm-reset)$/i.test(verb) && !rest.length;
}
const pureSitePhrase = /^(?:(?:please\s+)?(?:sign|log)(?:\s+me)?\s+(?:in(?:\s+to)?|into|in\s+at)\s+|to\s+)?(\S+)(?:\s+as\s+([\w.+@-]+))?[.!]?$/i;
export const isAssistedSignIn = text => isWebsiteSignIn(text) && !isLegacySignIn(text);
export const isBareLoginRequest = text => typeof text === 'string' && text.trim() && bareSignIn.test(text.trim());

function pureSiteSignInTarget(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || /[\r\n?#]|:\/\/[^\s/]*@|\bhttp:\/\//i.test(trimmed)) return null;
  const match = pureSitePhrase.exec(trimmed);
  if (!match) return null;
  const rawSite = match[1].replace(/^[("'\[]+|[.,;:!?)"'\]]+$/g, '');
  if (!rawSite || (!aliases.has(rawSite.toLowerCase()) && !rawSite.includes('.'))) return null;
  if (!/^https:\/\//i.test(rawSite) && sourceFile.test(rawSite)) return null;
  const url = destination(rawSite);
  if (!url) return null;
  const account = match[2] || null;
  if (account && !accountName(account)) return null;
  return { url, account };
}

// Classify a /sign-in message into:
// - 'structured': legacy /sign-in target|retry|cancel|verified|reset subcommand
// - 'local': deterministic zero-token site sign-in (pure single-site request, active choice, or context-bound bare /sign-in)
// - 'workflow_prompt': /sign-in [USER PROMPT] — run the user's arbitrary prompt while following the /sign-in workflow
export function classifySignInMessage({ text, prior = null, blockedTask = null, contextText = '', hasHistory = false } = {}) {
  if (!isWebsiteSignIn(text)) return null;
  const input = text.replace(/^\/sign-in(?:\s+|$)/i, '').trim();
  if (isLegacySignIn(text)) {
    return { kind: 'structured', input };
  }
  if (prior?.assisted && prior.phase === 'account' && prior.choices?.includes(input)) {
    return { kind: 'local', input };
  }
  if (!input || resumesSignIn(input)) {
    const pendingSite = Boolean(
      (prior?.url && destination(prior.url)) ||
      (blockedTask?.site && destination(blockedTask.site))
    );
    // A courtesy word resumes only a pending sign-in; otherwise it is an ordinary user prompt.
    if (input && !bareSignIn.test(input)) {
      return pendingSite ? { kind: 'local', input } : { kind: 'workflow_prompt', userPrompt: input, bare: false };
    }
    const hasContextSite = pendingSite || siteTokens(contextText).length === 1;
    if (hasContextSite) return { kind: 'local', input };
    if (hasHistory) {
      return {
        kind: 'workflow_prompt',
        userPrompt: input || 'Continue the current task using the /sign-in workflow.',
        bare: !input,
      };
    }
    return { kind: 'local', input };
  }
  if (pureSiteSignInTarget(input)) {
    return { kind: 'local', input };
  }
  return { kind: 'workflow_prompt', userPrompt: input, bare: false };
}

// Only a final or penultimate literal directive outside code fences can ask the hub to
// prepare an inline Computer Card on behalf of an agent without MCP tools (e.g. SSH / custom CLI).
export function takeComputerOpenDirective(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trimEnd();
  if (!trimmed) return null;
  const lines = trimmed.split('\n');
  const fenced = (index) => lines.slice(0, index).filter((line) => /^\s*```|^\s*~~~/.test(line)).length % 2 === 1;
  const check = (index) => {
    if (index < 0 || index >= lines.length || fenced(index)) return null;
    const match = /^\[TEHarness open-computer: (https:\/\/[^\s\]]+)\][ \t]*$/i.exec(lines[index]);
    if (!match) return null;
    const parsed = destination(match[1]);
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return { index, url: parsed.href, site: parsed.hostname.toLowerCase() };
  };
  const found = check(lines.length - 1) || (lines.length >= 2 ? check(lines.length - 2) : null);
  if (!found) return null;
  const nextLines = [...lines.slice(0, found.index), ...lines.slice(found.index + 1)];
  return {
    url: found.url,
    site: found.site,
    text: nextLines.join('\n').trimEnd(),
  };
}

export function computerCardWorkflowGuidance({ hasMcp = true, remote = false, mode = 'ACT', microvm = false } = {}) {
  const readOnly = String(mode || '').toUpperCase() === 'READ';
  if (hasMcp) {
    return [
      'Inline Computer Card (works from any workstation' + (microvm ? ' or MicroVM workspace' : '') + '):',
      '- You have the `computer` MCP tools (`computer_open`, `computer_sign_in`, `computer_inspect`, `computer_fill`, `computer_navigate`, `computer_screenshot`, `computer_status`, `computer_close`) hosted by the hub and streamed inline into the user chat/UI.',
      '- Whenever website sign-in, interactive browser review, or form handoff is needed, launch or check a Computer Card directly with `computer_sign_in` or `computer_open` (mode="browser", "form", or "sign-in") — never tell the user to switch computers, switch leads, or open a browser locally.',
      readOnly
        ? '- This is a read-only turn: you may open a viewer card, check sign-in status, or inspect visible fields, without mutating form values.'
        : '- Any card opened via `computer_open` or `computer_sign_in` is attached inline to your reply automatically; never click final Submit/Pay/Send/Checkout (leave the filled card open for the user).',
      remote
        ? '- Even though this turn runs on a remote workstation, the hub runs the browser card and workspace TEVault opaquely on your behalf and streams the screen directly to the user.'
        : '',
    ].filter(Boolean).join('\n');
  }
  return [
    'Inline Computer Card (works from any workstation):',
    '- To show an HTTPS webpage inline in chat, end your reply with `[TEHarness open-computer: https://example.com/path]` (HTTPS only, no credentials); the hub prepares and attaches the inline Computer Card automatically.',
    '- For website sign-in, end with `[TEHarness sign-in: <hostname>]`; never tell the user to switch computers, switch leads, or sign in locally.',
  ].join('\n');
}

export function buildSignInWorkflowPrompt(userPrompt, { contextText = '', blockedSite = null, blockedTaskText = '', passkey = null, signedIn = null, signedInCardId = null, hubCard = false, savedSites = null, remoteComputerMcp = false } = {}) {
  const prompt = String(userPrompt || '').trim();
  const lines = [
    'Follow the TEHarness /sign-in workflow. Complete the entire user request below. Everything after /sign-in is the task: check the session in the tool that will perform the task first, proceed directly if already signed in, and verify the requested outcome before reporting completion.',
    '- Never ask for passwords, passphrases, verification codes, or which account in chat, and never reject the prompt to ask which website when the request, conversation context, or workspace Knowledge indicates what to do.',
    (remoteComputerMcp
      ? '- Use the hub-bridged `computer` MCP tools (`computer_sign_in`, `computer_open`, `computer_inspect`, `computer_fill`, `computer_navigate`, `computer_screenshot`, `computer_status`) and TEVault MCP tools (`vault_list`, `vault_login_status`, `vault_ensure_auth`, `vault_sign_in`) with ToolsEngine opaque entry to work in the authenticated session from this workstation; TEVault and the browser session run opaquely on the hub and stream inline to the user.'
      : '- Use scoped TEVault MCP tools (`vault_list`, `vault_login_status`, `vault_ensure_auth`, `vault_sign_in`, `vault_export_profile`) honoring each login\'s saved preferred/last-successful auth method or saved session and ToolsEngine opaque entry by default. If a site redirects to a separate identity provider (SSO/IdP), pass sso_site and sso_account when those credentials are stored under the IdP host.'),
    '- When a site or identity provider prompts for a hardware security key or passkey, initiate the passkey challenge and use the shared /passkey relay (pass passkey_wait_ms and the visible host display when supported by TEVault) to cue the physical touch; pause only for the physical key touch or human-only challenge, and continue the original task automatically when verification succeeds.',
    '- For CLI, OAuth connector, or application authorization, start the official flow, complete its pending challenge in the authorized browser, and verify the account back in the initiating tool (a website login alone does not complete its task).',
    '- If a required login is not saved in TEVault, request it only through a private inline TEVault card ([TEVault login: actual.hostname] or a tevault-card), never in plaintext chat.',
    '- When handing off a signed-in web page to the operator, export the authenticated TEVault profile (export_profile: true / vault_export_profile) and open it via `teharness computer prepare <URL> --profile-dir <profile_dir>` — never present an unauthenticated/empty browser card as signed in.',
    signedIn
      ? '- TEHarness signed the operator in to ' + signedIn + ' in the Computer card. Resume at the pending step and verify the account in the tool that performs it. If website sign-in still blocks completion, state the exact step needed and end with [TEHarness sign-in: <hostname>]. If you prepared a Computer card, put its [TEHarness computer: <id>] line directly before that final line so the operator can open it.'
      : '- The request is raw user text: you decide which website it needs from the request, conversation context, and saved TEVault sites (make the call yourself). When the hub should perform website authentication, end your reply with [TEHarness sign-in: <hostname>] as the final line: the hub runs the 4-step sign-in flow (checks stored TEVault login/preferred method or visits the site to try passkey FIRST if no login is saved, resumes this request automatically once signed in, and displays a handoff ONLY when authentication cannot finish automatically — BOTH TEVault Card + Computer Card when no login is stored, or JUST the Computer Card when human verification is needed).',
    '- This workflow works from any workstation computer (local or remote): the hub runs TEVault fill, /passkey relay, and inline Computer card streaming on your behalf. Never tell the user to switch computers, switch leads, run locally, or re-type /sign-in.',
  ];
  if (signedIn && /^[a-f0-9]{32}$/.test(signedInCardId || '')) {
    lines.push('- Verified workspace browser session: ' + signedInCardId + '. Reuse this session for browser work.');
  }
  if (Array.isArray(savedSites) && savedSites.length) {
    lines.push('- Saved TEVault sites (hostnames): ' + savedSites.slice(0, 200).join(', ') + '.');
  } else if (hubCard && !signedIn) {
    lines.push('- The saved TEVault site list is unavailable right now; vault_list returns it if you need it.');
  }
  if (passkey && typeof passkey === 'object') {
    if (passkey.connected && passkey.allowed !== false) {
      lines.push('- /passkey hardware security-key sharing is currently connected and enabled for this workspace.');
    } else if (passkey.allowed === false) {
      lines.push('- Note: /passkey sharing is currently disabled for this workspace; if a security key is required, tell the operator to enable /passkey or complete verification in the browser.');
    }
  }
  if (contextText) {
    lines.push('- Recent conversation context:\n' + contextText);
  }
  if (blockedSite) {
    lines.push('- Pending sign-in blocker in this conversation: ' + blockedSite + (blockedTaskText ? ' (blocked request: ' + blockedTaskText + ')' : '') + '.');
  }
  return lines.join('\n') + '\n\nUser request:\n' + (prompt || 'Continue the current sign-in and task in this conversation.');
}

export function buildFormCompletionWorkflowPrompt(userPrompt, {
  blockedSite = null,
  blockedTaskText = '',
  passkey = null,
  signedIn = null,
  signedInCardId = null,
  savedSites = null,
  remoteComputerMcp = false,
} = {}) {
  const prompt = String(userPrompt || '').trim();
  const lines = [
    'Follow the TEHarness /form-completion workflow for the user request below. The request is raw user text: decide which form/website it needs from the request, conversation context, and workspace files.',
    '- Goal: get the entire form prepared and filled inside a live TEHarness Computer card so the ONLY step left for the user is reviewing the filled form and pressing Submit.',
    '- Automatic /sign-in: if the form or portal requires authentication and you are not already signed in, NEVER ask for passwords, passphrases, or verification codes in chat and NEVER type passwords into the form card. End your reply with [TEHarness sign-in: <hostname>] as the sole final line so TEHarness runs /sign-in (TEVault + direct /passkey alert), verifies the account, and automatically resumes this /form-completion request signed in.',
    '- Sensitive non-login answers: never ask for payment cards, SSNs, or private secrets in plaintext chat — use a private tevault-card if needed.',
    ...(remoteComputerMcp ? [
      '- Live Computer Card MCP tools (served by the hub over ToolsEnabled Connect — do not run local browser shells):',
      '  1. Open the live form card: `computer_open` with `{ url: "<HTTPS_URL>", mode: "form"' + (signedInCardId ? `, from_card: "${signedInCardId}"` : '') + ' }`.',
      '  2. Inspect all visible fields across top-level documents and cross-origin iframes: `computer_inspect` `{ card_id }`.',
      '  3. Fill applicable fields, dropdowns, checkboxes/radios, and advance safe intermediate steps: `computer_fill` `{ card_id, steps }` (and `computer_navigate` if needed).',
      '  4. Verify readback values and capture a verification screenshot via `computer_screenshot` `{ card_id }`.',
    ] : [
      '- Live Computer card form tools (use `computer` MCP tools `computer_open`/`computer_inspect`/`computer_fill`/`computer_screenshot` or run directly via shell/CLI):',
      '  1. Open the live form card: `teharness computer form open <HTTPS_URL>`' + (signedInCardId ? ` (pass \`--from-card ${signedInCardId}\` to inherit the signed-in browser session from /sign-in)` : ' (pass `--from-card <signedInCardId>` after /sign-in to inherit the signed-in browser session)') + '.',
      '  2. Inspect all visible fields across top-level documents and cross-origin iframes: `teharness computer form inspect <cardId>`.',
      '  3. Fill every applicable field, select dropdowns, toggle checkboxes/radios, attach required files, and advance intermediate Next/Continue steps when safe: `teharness computer form fill <cardId> --json \'<steps>\'`.',
      '  4. Verify readback values and capture a screenshot (`teharness computer form screenshot <cardId> <out.png>`) to visually verify the filled form is cleanly populated and scrolled into view.',
    ]),
    '  5. Before any handoff, fill and verify all fields accessible without signing in and advance through safe intermediate steps. Leave the form card open at the furthest usable step. Put its [TEHarness computer: <cardId>] on the penultimate line. End with [TEHarness sign-in: <hostname>] or the inspected public HTTPS login path (for example [TEHarness sign-in: https://portal.example.com/login]). Never include query parameters, fragments, invitation tokens or account recovery links in the sign-in directive. If a CAPTCHA / anti-bot challenge appears, never bypass it — leave it untouched in the Computer card for the user.',
    '- Hard submit boundary: NEVER click final Submit, Apply, Send, Register, Pay, or Checkout (blocked in code). Leave the filled Computer card open (do NOT close it).',
    '- Final reply: briefly summarize what was filled and any remaining item the user should double-check, then end your reply with `[TEHarness computer: <cardId>]` as the exact final line (with nothing after it).',
  ];
  if (signedIn) {
    lines.push('- TEHarness signed the operator in to ' + signedIn + (signedInCardId ? ' (authenticated card ID: ' + signedInCardId + ')' : '') + '. Continue preparing the form with that authenticated session.');
  }
  if (passkey && typeof passkey === 'object') {
    if (passkey.connected && passkey.allowed !== false) {
      lines.push('- /passkey hardware security-key sharing is connected and enabled for this workspace.');
    } else if (passkey.allowed === false) {
      lines.push('- Note: /passkey sharing is disabled for this workspace; if a security key is required, the user can complete it in the card.');
    }
  }
  if (Array.isArray(savedSites) && savedSites.length) {
    lines.push('- Saved TEVault sites (hostnames): ' + savedSites.slice(0, 200).join(', ') + '.');
  }
  if (blockedSite) {
    lines.push('- Pending sign-in blocker in this conversation: ' + blockedSite + (blockedTaskText ? ' (blocked request: ' + blockedTaskText + ')' : '') + '.');
  }
  return lines.join('\n') + '\n\nUser request:\n' + (prompt || 'Prepare the requested form in a Computer card so only review and submit remain.');
}

const sourceFile = /\.(?:c?js|mjs|jsx|tsx?|json[c5]?|ya?ml|md|py|rb|sh|go|rs|java|c|cpp|h|css|html?|xml|toml|ini|log|txt|png|jpe?g|svg|pdf)(?:$|\/)/i;
const briefFollowup = /^(?:ok(?:ay)?|yes|yep|sure|thanks?|please|great|alright|right|got it|go ahead|continue|do that|do it|keep going|proceed|that's the one|try again|with that|please do)(?:[,.!\s]+(?:ok(?:ay)?|yes|thanks?|please|go ahead|continue|do that|do it|keep going|proceed|try again|with that))*[.!\s]*$/i;

// A short continuation of an unfinished form keeps its original task across
// interrupted turns and hub restarts. Stop at a new request or workspace.
export function continuedFormRequest(text, messages, workspaceId) {
  if (!/^(?:continue|resume|keep going|try again|go ahead|proceed)[.! ]*$/i.test(text.trim())) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.workspaceId !== undefined && message.workspaceId !== workspaceId) break;
    if (message.formCompletionReady || message.browserSignIn?.state === 'signed_in') break;
    if (message.role !== 'user') continue;
    if (isFormCompletion(message.text)) return message;
    if (!briefFollowup.test(message.text || '')) break;
  }
  return null;
}

export function currentWebsiteContext(messages, workspaceId) {
  const recent = [];
  let firstUser = -1;
  for (let i = messages.length - 1; i >= 0; --i) {
    const m = messages[i];
    if (m.workspaceId !== undefined && m.workspaceId !== workspaceId) break;
    if (m.role !== 'assistant' && m.role !== 'user') continue;
    if (m.streaming || m.browserSignIn?.state === 'signed_in') break;
    recent.unshift(m);
    if (m.role === 'user') {
      firstUser = i;
      if (!briefFollowup.test(m.text || '')) break;
    }
  }
  if (firstUser < 0) return {};
  const blocker = recent.findLast(m => m.signInBlocker?.workspaceId === workspaceId)?.signInBlocker;
  const original = blocker && messages.find(m => m.id === blocker.userId && m.role === 'user' &&
    (m.workspaceId === undefined || m.workspaceId === workspaceId));
  return {
    text: recent.map(m => m.text || '').join('\n'),
    userText: recent.filter(m => m.role === 'user').map(m => m.text || '').join('\n'),
    ...(original ? { blocker, blockedTask: { site: blocker.site, text: original.text } } : {}),
  };
}

function siteTokens(text) {
  if (typeof text !== 'string') return [];
  const sites = new Map();
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^[("'\[]+|[.,;:!?)"'\]]+$/g, '');
    if (!token || (!aliases.has(token.toLowerCase()) && !token.includes('.'))) continue;
    if (!/^https:\/\//i.test(token) && sourceFile.test(token)) continue;
    const url = destination(token);
    if (url) sites.set(url.origin, url);
  }
  return [...sites.values()];
}

export async function prepareAssistedSignIn({ text, prior, scope, blockedTask, contextText = '', userContext = '' }) {
  if (prior && (prior.workspaceId !== scope.workspaceId || prior.vaultScope !== scope.vaultScope)) {
    throw new Error('Reopen sign-in in its original workspace.');
  }
  const input = text.replace(/^\/sign-in\s*/i, '').trim();
  // An OAuth authorization request is a sign-in target, not sensitive login
  // detail: accept exactly one such URL (plus an optional "as <account>")
  // and keep the full request URL as the flow target.
  let oauthUrl = null;
  const oauthMatch = /^(\S+)(?:\s+as\s+([\w.+@-]+))?\.?$/i.exec(input);
  if (oauthMatch) {
    try {
      const parsed = new URL(oauthMatch[1]);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port &&
          validHost(parsed.hostname) && isOAuthAuthorizationRequest(parsed)) oauthUrl = parsed;
    } catch {}
  }
  // Reject sensitive pasted URLs rather than falling back to a different site
  // mentioned earlier in the chat. The site card offers only the bare hostname.
  if (!oauthUrl && sensitiveAddress(input))
    return { flow: prior || null, need: 'site', hints: signInSiteHints(input),
      message: 'That address has a query or login details, so it was not opened. Choose the website to sign in to.' };
  const as = /\s+as\s+([\w.+@-]+)[.!]?$/i.exec(input);
  const description = as ? input.slice(0, as.index) : input;
  const candidates = siteTokens(description);
  const fromContext = !candidates.length && bareSignIn.test(description) && !prior?.url && !blockedTask?.site
    ? siteTokens(contextText) : [];
  const previous = prior?.url && destination(prior.url);
  const blocked = blockedTask?.site && destination(blockedTask.site);
  let url = oauthUrl || (candidates.length === 1 ? candidates[0] : null);
  const accountReply = prior?.phase === 'account' && prior.choices?.includes(input);
  // Owner 2026-12-05: the hub owns /sign-in. Any /sign-in that names no site of
  // its own (bare, a courtesy word or free text) resumes the pending sign-in or
  // the conversation's sign-in blocker; nothing waits for a model to decide.
  if (!url && !candidates.length) {
    url = previous || blocked || (fromContext.length === 1 ? fromContext[0] : null);
  }
  const same = prior && previous?.href === url?.href;
  const flow = same && prior.assisted ? { ...prior } : {
    id: crypto.randomUUID(), assisted: true, workspaceId: scope.workspaceId, vaultScope: scope.vaultScope,
    phase: 'target', originalTask: '', account: null,
  };
  // A website picked on the site card keeps the request that opened the card.
  if (!same && prior?.assisted && prior.phase === 'target' && !prior.url && prior.originalTask) {
    flow.originalTask = prior.originalTask;
    if (prior.workflowPrompt) flow.workflowPrompt = true;
    if (prior.formCompletion) flow.formCompletion = true;
  }
  if (!url) return { flow, need: 'site', hints: candidates.map(item => item.hostname), message: 'Choose the website to sign in to.' };
  flow.site = url.hostname;
  flow.url = url.href;
  if (blocked?.origin === url.origin) flow.originalTask ||= blockedTask.text;
  if (same && prior.originalTask) flow.originalTask ||= prior.originalTask;
  let account = accountReply ? input : as?.[1];
  if (account && !accountName(account)) account = null;
  if (account && flow.account && account !== flow.account) {
    // A changed identity gets its own card and submission history.
    flow.id = crypto.randomUUID();
    delete flow.cardId;
    delete flow.browserAttempted;
    delete flow.browserReceipt;
  }
  flow.account = account || flow.account || (same ? prior.account : null);
  {
    let rows = [];
    try {
      // A login saved under the www/apex spelling of the same site counts
      // (sameSiteOrigin); the card then opens that saved spelling.
      const found = await signInSiteAccounts(flow.site, scope);
      if (found.site !== flow.site && sameSiteOrigin('https://' + found.site, 'https://' + flow.site)) {
        const moved = new URL(flow.url);
        moved.hostname = found.site;
        flow.site = found.site;
        flow.url = moved.href;
      }
      rows = found.rows;
      flow.fillAllowed = true;
    } catch {
      // The browser may already be signed in even if TEVault is offline.
      flow.fillAllowed = false;
    }
    const labels = [...new Set(rows.map(row => row.label).filter(accountName))];
    // Labels and kinds only (never values): the TEVault card shows what is saved.
    flow.vaultAccounts = labels.map(label => ({ label,
      login: rows.some(row => row.label === label && row.hasLogin),
      session: rows.some(row => row.label === label && row.hasSession) }));
    if (!flow.account) {
      const relevant = blocked?.origin === url.origin || siteTokens(contextText).some(site => site.origin === url.origin);
      const named = new Set(((relevant ? userContext : '') + '\n' + (blocked?.origin === url.origin ? blockedTask.text : '') + '\n' + description)
        .split(/[\s"'<>()[\],;:]+/).map(token => token.replace(/[!.?]+$/, '')));
      const matches = labels.filter(label => named.has(label));
      if (matches.length === 1) flow.account = matches[0];
    }
    // Business vs personal is never guessed: more than one saved account is a
    // TEVault account card, answered by choosing on the card.
    if (!flow.account && labels.length > 1) {
      flow.phase = 'account';
      flow.choices = labels;
      return { flow, need: 'account', message: 'Choose the TEVault account for ' + flow.site + ' on the card below: ' + labels.join(', ') + '.' };
    }
    if (!flow.account && labels.length === 1) flow.account = labels[0];
    const matchedRow = flow.account ? rows.find(row => row.label === flow.account) : null;
    flow.hasLogin = Boolean(matchedRow?.hasLogin);
    flow.hasSession = Boolean(matchedRow?.hasSession);
    flow.hasPasskey = Boolean(matchedRow?.hasPasskey);
    flow.preferredMethod = matchedRow?.preferredMethod || matchedRow?.lastSuccessfulMethod ||
      (matchedRow?.hasSession ? 'session' : matchedRow?.hasPasskey ? 'passkey' : matchedRow?.hasLogin ? 'password' : null);
    flow.lastSuccessfulMethod = matchedRow?.lastSuccessfulMethod || null;
  }
  delete flow.choices;
  if (flow.hasLogin && same && prior.fillAllowed === false) delete flow.browserAttempted;
  if (flow.browserReceipt?.reason === 'unavailable') {
    delete flow.browserAttempted;
    delete flow.cardId;
    delete flow.browserReceipt;
  } else if (flow.cardId && /^[a-f0-9]{32}$/.test(flow.cardId)) {
    try {
      const cardDir = computerRuntimeDir(flow.cardId);
      if (fs.existsSync(path.join(cardDir, 'closed')) || fs.existsSync(path.join(cardDir, 'browser-exited'))) {
        delete flow.cardId;
        delete flow.browserAttempted;
        delete flow.browserReceipt;
      }
    } catch {}
  }
  if (!flow.cardId) {
    try { flow.cardId = await prepare(flow, scope, { assisted: true }); }
    catch {
      // Still a card, never a bare error: it names the site and offers a retry.
      flow.phase = 'target';
      return { flow, need: 'browser', message: 'The sign-in browser could not open on this computer for ' + flow.site + '.' };
    }
  }
  flow.phase = 'browser';
  return { flow, dispatch: true };
}

// The operator's /sign-in as typed, for the chat; a legacy verb or a pasted address
// with a query or login part stays masked as '/sign-in'.
export function signInDisplayText(text) {
  const shown = String(text || '').trim();
  return isWebsiteSignIn(shown) && !isLegacySignIn(shown) && !sensitiveAddress(shown) ? shown : '/sign-in';
}

// A pasted web address with a query, fragment or login part, or plain HTTP. A
// question mark in ordinary words is not an address.
export function sensitiveAddress(text) {
  return String(text || '').split(/\s+/).some(token => {
    const address = /:\/\//.test(token) || /^[("'[]*(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+[/?#]/i.test(token);
    return address && (/[?#]/.test(token) || /:\/\/[^/\s]*@/.test(token) || /(?:^|[("'[])http:\/\//i.test(token));
  });
}

// Hostnames named in text: plain sites, aliases and the bare host of any web
// address (a query, fragment or login part is never kept).
export function signInSiteHints(text) {
  if (typeof text !== 'string') return [];
  const hosts = [];
  for (const raw of text.split(/\s+/)) {
    const address = /^[("'[]*(?:https?:\/\/)([a-z0-9.-]+)(?::\d+)?(?:[/?#][^\s]*)?$/i.exec(raw);
    const host = address?.[1]?.toLowerCase().replace(/\.$/, '');
    if (host && validHost(host) && !hosts.includes(host) && !/@/.test(raw.split(/[/?#]/)[2] || '')) hosts.push(host);
  }
  for (const url of siteTokens(text)) if (!hosts.includes(url.hostname)) hosts.push(url.hostname);
  return hosts;
}

// The operator's own request inside /sign-in, to run once signed in. Bare,
// courtesy, single-site and account answers carry no task; an address with a
// query or login part is never kept as task text.
export function signInTaskText(text, prior = null) {
  if (!isWebsiteSignIn(text) || isLegacySignIn(text)) return '';
  let input = text.replace(/^\/sign-in(?:\s+|$)/i, '').trim();
  if (!input || resumesSignIn(input) || pureSiteSignInTarget(input) || sensitiveAddress(input)) return '';
  if (prior?.phase === 'account' && prior.choices?.includes(input)) return '';
  input = input.replace(/\s+as\s+[\w.+@-]+[.!]?$/i, '').trim();
  return input;
}

export function assistedSignInReply(text, prior) {
  if (!prior?.assisted || typeof text !== 'string') return false;
  const answer = text.trim();
  if (prior.phase === 'account') return prior.choices?.includes(answer);
  if (prior.phase === 'target') return !/\s/.test(answer) && siteTokens(answer).length === 1;
  return prior.phase === 'waiting' && /^(done|continue|try again|ready|i(?:’|')?m done)[.!]?$/i.test(answer);
}

const ALLOWED_SIGN_IN_METHODS = new Set(['session', 'passkey', 'password', 'sso']);

export function browserSignInResult(flow, raw) {
  // Consent completed inside the authenticated session: hand the code back
  // to the initiating tool. The code never enters chat text.
  if (raw?.state === 'oauth_code' && raw.cardId === flow.cardId && accountName(raw.account) &&
      (!flow.account || raw.account === flow.account) &&
      typeof raw.code === 'string' && raw.code.length >= 8 && raw.code.length <= 4096) {
    return { state: 'oauth_code', account: raw.account, site: flow.site, code: raw.code, method: 'oauth' };
  }
  const verified = raw?.state === 'signed_in' && raw.cardId === flow.cardId &&
    authenticatedDestination(flow, raw.url) && accountName(raw.account) &&
    (!flow.account || raw.account === flow.account);
  if (verified) {
    const method = ALLOWED_SIGN_IN_METHODS.has(raw.method) ? raw.method : undefined;
    return { state: 'signed_in', account: raw.account, site: flow.site, url: new URL(raw.url).origin + new URL(raw.url).pathname, ...(method ? { method } : {}) };
  }
  const reasons = ['login_required', 'challenge', 'passkey_pending', 'passkey_unavailable', 'wrong_account', 'unavailable', 'unverified'];
  const reason = raw?.cardId === flow.cardId && reasons.includes(raw.reason) ? raw.reason : 'unverified';
  const passkey = (reason === 'passkey_pending' || reason === 'passkey_unavailable') && raw?.passkey && typeof raw.passkey === 'object'
    ? {
        connected: Boolean(raw.passkey.connected),
        allowed: raw.passkey.allowed !== false,
        device: typeof raw.passkey.device === 'string' ? raw.passkey.device.slice(0, 64) : null,
        operationPending: Boolean(raw.passkey.operationPending),
      }
    : undefined;
  return { state: 'waiting', reason, ...(passkey ? { passkey } : {}) };
}

// A form can report the actual public sign-in screen it inspected. Keep
// credentials, redirect parameters and invitation links out of the directive.
export function formSignInBlocker(text) {
  const match = /(?:^|\n)\[TEHarness sign-in: (https:\/\/[a-z0-9.-]+(?:\/[a-z][a-z_-]{0,30}){0,5}\/(?:login|log-in|signin|sign-in)\/?)\][ \t]*$/i.exec(text.trimEnd());
  const url = match && destination(match[1]);
  if (!url) return null;
  const blocker = takeVaultPrompt(text.slice(0, match.index) + '\n[TEVault login: ' + url.hostname + ']');
  return blocker && { ...blocker, url: url.href };
}

// Exact 2-branch sign-in fallback:
// - Branch A (!hasLogin): launch BOTH TEVault Card + Computer Card when website/passkey probe did not sign in.
// - Branch B (hasLogin): NEVER launch TEVault Card — return JUST Computer Card for human-only verification.
// During active pre-timeout passkey_pending, omit both cards so the host /passkey touch cue runs cleanly.
export function needsPrivateLogin(flow, receipt) {
  if (flow.fillAllowed !== true || flow.hasLogin !== false || receipt?.state !== 'waiting') return false;
  if (receipt.reason === 'passkey_pending' && !flow.passkeyCardFallback && !flow.formCompletion) return false;
  return flow.formCompletion || [
    'login_required', 'challenge', 'passkey_unavailable', 'passkey_pending', 'unavailable', 'unverified',
  ].includes(receipt.reason);
}

export function browserSignInMessage(flow, receipt) {
  if (receipt?.state === 'signed_in') return 'Signed in to ' + flow.site + ' as ' + receipt.account + '.';
  if (receipt?.state === 'oauth_code') return 'Authorization completed for ' + flow.site + ' as ' + receipt.account + '.';
  const card = flow.cardId ? '\n[TEHarness computer: ' + flow.cardId + ']' : '';
  const privateChoice = needsPrivateLogin(flow, receipt);
  const choose = 'Open the Computer card to sign in manually, or save your login in the private TEVault card. I’ll continue once the site confirms your account.';
  if (receipt?.reason === 'passkey_pending') {
    const notice = flow.passkeyCardFallback
      ? 'Passkey touch was not completed yet. Tap your security key or open the Computer card below.'
      : 'Passkey login pending — tap your security key (shared via /passkey). Continuing automatically after your touch.';
    return notice + (privateChoice ? ' ' + choose : '') + (flow.formCompletion || flow.passkeyCardFallback ? card : '');
  }
  if (privateChoice && ['unavailable', 'unverified', 'login_required'].includes(receipt.reason)) return choose + card;
  const messages = {
    login_required: 'The site still needs login details. Continue in the browser.',
    passkey_unavailable: receipt?.passkey?.allowed === false
      ? 'This site requires a security key, but /passkey sharing is off for this workspace. Enable it with /passkey or complete verification in the browser.'
      : 'This site requires a security key. Enable /passkey sharing on your view computer or complete verification in the browser.',
    challenge: 'A check needs your click. Complete the verification shown in the browser (the human check in the Computer card below); the sign-in continues automatically once it passes.',
    wrong_account: 'The browser is showing a different account. Select ' + (flow.account || 'the intended account') + ' there.',
    unavailable: 'I couldn’t reach the workspace browser. Try sign-in again.',
    unverified: 'I couldn’t confirm the signed-in account. Open the account menu in the browser so I can check it.',
  };
  return (messages[receipt?.reason] || 'I couldn’t verify the browser session. Try sign-in again.') +
    (privateChoice ? ' ' + choose : '') + card;
}

export async function advanceWebsiteSignIn({ text, prior, scope, blockedTask }) {
  const input = text.replace(/^\/sign-in\s*/i, '').trim();
  let flow = prior ? { ...prior } : {
    id: crypto.randomUUID(),
    workspaceId: scope.workspaceId,
    vaultScope: scope.vaultScope,
    phase: 'target',
    originalTask: blockedTask?.text || '',
  };
  const result = (message = nextSignInStep(flow)) => ({ flow, message });
  if (flow.workspaceId !== scope.workspaceId || flow.vaultScope !== scope.vaultScope)
    throw new Error('Reopen sign-in in its original workspace.');

  // Safely handle legacy flows created before /reset-password split.
  if (flow.phase === 'provider') {
    flow.phase = flow.account ? 'preflight' : 'target';
  }

  const [verb, id, site, account, ...extra] = input.split(/\s+/);
  if (['verified', 'reset', 'confirm-reset', 'retry', 'cancel'].includes(verb)) {
    if (!prior || id !== flow.id) throw new Error('This sign-in request is no longer current.');
    if (verb === 'cancel' && !site && flow.phase !== 'save') {
      return { flow: null, message: 'Sign-in canceled. The original task remains pending.' };
    }
    if (verb === 'retry' && !site && ['browser', 'save', 'confirm'].includes(flow.phase)) {
      if (flow.phase === 'browser') {
        try {
          const rows = await exactSiteAccounts(flow.site, scope);
          flow.hasLogin = rows.some(row => row.label === flow.account && row.hasLogin);
        } catch { /* Keep previous metadata status on transient vault lookup failure. */ }
        const oauthConn = await signInIdentity(flow, scope);
        if (oauthConn) {
          return { flow, verified: 'connector', connection: oauthConn,
            message: 'The official connector verified ' + flow.account + ' at ' + flow.url + '.' };
        }
        if (await cliConnector(flow, scope)) {
          return { flow, verified: 'connector',
            message: 'The official connector verified ' + flow.account + ' at ' + flow.site + '.' };
        }
      }
      flow.cardId = await prepare(flow, scope);
      return result();
    }
    if (verb === 'verified' && flow.phase === 'browser' && !extra.length &&
        authenticatedDestination(flow, site) && account === flow.account && opened(flow)) {
      return { flow, verified: 'operator', message: 'You confirmed the signed-in destination for ' + flow.account + '.' };
    }
    if (verb === 'reset' || verb === 'confirm-reset') {
      return result('Use /reset-password ' + (flow.url || '<official HTTPS recovery URL>') +
        (flow.account ? ' as ' + flow.account : '') + '.');
    }
    if (!(verb === 'retry' && !site && flow.phase === 'preflight')) return result();
  } else if (prior && !(verb === 'target' && flow.phase === 'target')) {
    return result();
  } else {
    const rawSpec = input || (!prior && blockedTask?.site) || '';
    const parsed = parseSignInSpec(rawSpec);
    if (blockedTask?.site && !flow.url) {
      const blocked = destination(blockedTask.site);
      if (!blocked) throw new Error('Invalid blocked destination.');
      flow.site = blocked.hostname;
      if (!parsed.url || parsed.url.hostname !== flow.site) {
        flow.url = blocked.href;
        flow.originalTask ||= blockedTask.text || '';
      }
    }
    if (parsed.url) {
      if (prior?.site && prior.url && prior.url !== parsed.url.href) {
        return result('A sign-in to ' + prior.site + ' is already open; it continues on its card below.');
      }
      if (!blockedTask?.site || parsed.url.hostname === flow.site) {
        flow.site = parsed.url.hostname;
        flow.url = parsed.url.href;
      }
    }
    if (parsed.account) flow.account = parsed.account;
    flow.originalTask ||= parsed.task || (blockedTask?.site === flow.site ? blockedTask.text : '') || '';
    if (!flow.url) return result();
    flow.phase = 'preflight';
  }

  let rows = [];
  let metadataChecked = false;
  try {
    rows = await exactSiteAccounts(flow.site, scope);
    metadataChecked = true;
  } catch {
    // Allow an already-specified account to still verify via an official opaque OAuth connector.
    if (flow.account) {
      const oauthConn = await signInIdentity(flow, scope);
      if (oauthConn) {
        return { flow, verified: 'connector', connection: oauthConn,
          message: 'The official connector verified ' + flow.account + ' at ' + flow.url + '.' };
      }
    }
    return result('TEVault could not verify the account metadata for ' + flow.site + '. ' + nextSignInStep(flow));
  }

  const validRows = rows.filter(row => accountName(row.label));
  flow.vaultAccounts = validRows.map(row => ({ label: row.label, login: Boolean(row.hasLogin), session: Boolean(row.hasSession) }));
  if (!flow.account && validRows.length === 1) flow.account = validRows[0].label;
  if (!flow.account) {
    flow.phase = 'target';
    if (validRows.length > 1) {
      flow.choices = validRows.map(row => row.label);
      return { flow, need: 'account', message: 'Choose the TEVault account for ' + flow.site + ' on the card below: ' + flow.choices.join(', ') + '.' };
    }
    return result('No saved TEVault login found for ' + flow.site + '. The sign-in card below opens it in the Computer card.');
  }

  flow.hasLogin = metadataChecked && rows.some(row => row.label === flow.account && row.hasLogin);
  const oauthConn = await signInIdentity(flow, scope);
  if (oauthConn) {
    return { flow, verified: 'connector', connection: oauthConn,
      message: 'The official connector verified ' + flow.account + ' at ' + flow.url + '.' };
  }
  if (await cliConnector(flow, scope)) {
    return { flow, verified: 'connector',
      message: 'The official connector verified ' + flow.account + ' at ' + flow.site + '.' };
  }
  try { flow.cardId = await prepare(flow, scope); }
  catch { return result('Firefox preparation failed. ' + nextSignInStep(flow)); }
  flow.phase = 'browser';
  return result((flow.hasLogin ? 'TEVault has a saved login' : 'No saved TEVault login matched') + ' for ' + flow.account +
    ' at ' + flow.site + '. ' + nextSignInStep(flow));
}
