// Hub-bridged stdio MCP server giving agents on ANY workstation (local, MicroVM-isolated,
// or remote ToolsEnabled Connect computers via mcp-reverse-mux.mjs) first-class access to
// launch, inspect, drive, sign in with, and close inline TEHarness Computer Cards.
//
// Security model:
//   - Always runs ON THE HUB (never on a remote workstation).
//   - Authenticates ONLY to loopback /api/leads/<leadId>/computer-card with the active turn's
//     short-lived scoped run token (TEHARNESS_RUN_TOKEN, thrun_*), which expires when the turn ends.
//   - Remote machines never receive the hub operator token, run token, TEVault keys, or cookies —
//     they receive only structured MCP tool results over the reverse-MCP channel.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalizeWorkerHubUrl, RESOURCE_ID, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN } from './worker-delegation.mjs';

export const COMPUTER_CARD_MCP_TOOLS = Object.freeze([
  {
    name: 'computer_open',
    description: 'Launch or open an interactive inline TEHarness Computer Card hosted by the hub and streamed inline into the user chat/UI (works from ANY workstation computer or MicroVM). Use mode="browser" to show an HTTPS page inline, mode="form" to open a live inspect/fill browser card (optionally inheriting a /sign-in session via from_card), or mode="sign-in" to run hub-owned TEVault/passkey/Computer assisted sign-in. The launched card is automatically attached to your reply.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'HTTPS URL or hostname to open (no embedded credentials, e.g. https://example.com/login or github.com).',
        },
        mode: {
          type: 'string',
          enum: ['browser', 'form', 'sign-in'],
          description: 'Card mode: "browser" (default interactive viewer), "form" (live Chromium form-completion card), or "sign-in" (hub-owned TEVault + passkey + Computer Card assisted login).',
        },
        from_card: {
          type: 'string',
          description: 'Optional 32-hex Computer Card ID from an earlier /sign-in or computer_sign_in call to inherit its authenticated browser session (mode="form").',
        },
        account: {
          type: 'string',
          description: 'Optional TEVault account label (username/email) when mode="sign-in".',
        },
        reason: {
          type: 'string',
          description: 'Optional short non-secret note explaining why the card was opened.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_sign_in',
    description: 'Start or check hub-owned /sign-in for a website from ANY workstation computer. Uses the workspace TEVault scope and shared /passkey opaquely, and automatically opens an inline Computer Card whenever a human step (passkey, MFA, CAPTCHA, or unsaved login) is required. Never exposes passwords, cookies, or tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        site_or_url: {
          type: 'string',
          description: 'Website hostname or HTTPS URL to sign in to (e.g. "npmjs.com" or "https://github.com/login").',
        },
        account: {
          type: 'string',
          description: 'Optional saved account label (username/email) to select.',
        },
        check_only: {
          type: 'boolean',
          description: 'If true, only observe the active sign-in card without starting a new fill attempt.',
        },
      },
      required: ['site_or_url'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_inspect',
    description: 'Inspect visible form fields, URL, title, and iframes in an open form Computer Card belonging to this workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: '32-hex Computer Card ID.' },
      },
      required: ['card_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_fill',
    description: 'Fill fields, select options, toggle checkboxes/radios, or advance safe intermediate steps in an open form Computer Card (Work/ACT turns only). Final Submit/Pay/Send/Checkout actions are blocked in code so the user reviews and submits.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: '32-hex Computer Card ID.' },
        steps: {
          type: 'array',
          description: 'Ordered fill steps matching form-card inspect field selectors.',
          items: { type: 'object' },
        },
      },
      required: ['card_id', 'steps'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_navigate',
    description: 'Navigate an open form Computer Card to another HTTPS URL (Work/ACT turns only).',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: '32-hex Computer Card ID.' },
        url: { type: 'string', description: 'Destination HTTPS URL (no embedded credentials).' },
      },
      required: ['card_id', 'url'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_screenshot',
    description: 'Capture a verification screenshot of an open form Computer Card on the hub and return its metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: '32-hex Computer Card ID.' },
      },
      required: ['card_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_pdf',
    description: 'Print/capture the current page of an open form Computer Card to a PDF file on the hub (with browser URL/date headers enabled by default) and return its path, size, and SHA-256.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: '32-hex Computer Card ID.' },
        display_header_footer: { type: 'boolean', description: 'Include standard browser print headers and footers (URL, date, page numbers). Defaults to true.' },
        print_background: { type: 'boolean', description: 'Include page CSS backgrounds. Defaults to true.' },
        landscape: { type: 'boolean', description: 'Use landscape orientation. Defaults to false.' },
      },
      required: ['card_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_status',
    description: 'Check live status of one Computer Card or list active Computer Cards opened in this turn/workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'Optional 32-hex Computer Card ID to inspect.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'computer_close',
    description: 'Close an open Computer Card belonging to this workspace when no longer needed (do not close a card awaiting user review or sign-in).',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: '32-hex Computer Card ID.' },
      },
      required: ['card_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'tevault_request_login',
    description: 'Launch an inline opaque TEVault Login Card in the user chat/UI (works from ANY workstation OS, Connect computer, or MicroVM). Lets the user save or select website credentials directly into the workspace TEVault without exposing passwords to chat or the remote computer.',
    inputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string', description: 'Website hostname to request login credentials for (e.g. "github.com" or "npmjs.com").' },
        reason: { type: 'string', description: 'Optional short non-secret note explaining why this login is needed.' },
      },
      required: ['site'],
      additionalProperties: false,
    },
  },
  {
    name: 'tevault_request_card',
    description: 'Launch an inline opaque TEVault Capture Card in the user chat/UI (works from ANY workstation OS, Connect computer, or MicroVM) to privately collect sensitive fields (API tokens, keys, passwords, account info) directly into the workspace TEVault without ever placing secrets in chat history.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short card title shown to the user.' },
        site: { type: 'string', description: 'Optional website hostname or service identifier.' },
        note: { type: 'string', description: 'Optional non-secret context explaining what the user is filling in.' },
        fields: {
          type: 'array',
          description: 'Up to 8 input fields for the private TEVault capture card.',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Field key (e.g. "api_key", "username").' },
              label: { type: 'string', description: 'Human-readable field label.' },
              secret: { type: 'boolean', description: 'True to mask input as a secret field.' },
              required: { type: 'boolean', description: 'True if field is required.' },
              placeholder: { type: 'string', description: 'Optional non-secret placeholder.' },
            },
            required: ['key', 'label'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'fields'],
      additionalProperties: false,
    },
  },
  {
    name: 'computer_choose',
    description: 'Present a built-in inline non-secret choice card inside this lead chat so the user can pick one of 2-12 structured options without spinning up an external web page.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short choice card title.' },
        prompt: { type: 'string', description: 'Optional explanatory question.' },
        options: {
          type: 'array',
          description: '2-12 structured non-secret choices.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  detail: { type: 'string' },
                },
                required: ['label'],
                additionalProperties: false,
              },
            ],
          },
        },
      },
      required: ['title', 'options'],
      additionalProperties: false,
    },
  },
]);

const TOOL_ACTION_MAP = Object.freeze({
  computer_open: 'open',
  computer_sign_in: 'sign_in',
  computer_inspect: 'inspect',
  computer_fill: 'fill',
  computer_navigate: 'navigate',
  computer_screenshot: 'screenshot',
  computer_pdf: 'pdf',
  computer_status: 'status',
  computer_close: 'close',
  tevault_request_login: 'vault_login',
  tevault_request_card: 'vault_card',
  computer_choose: 'choose',
});

export async function serveComputerCardMcp({
  hubUrl = process.env.TEHARNESS_HUB_URL || '',
  leadId = process.env.TEHARNESS_LEAD_ID || '',
  runToken = process.env.TEHARNESS_RUN_TOKEN || '',
  input = process.stdin,
  output = process.stdout,
  fetchImpl = globalThis.fetch,
} = {}) {
  const send = (value) => {
    try { output.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'); } catch {}
  };

  async function callHub(action, args = {}) {
    const hub = normalizeWorkerHubUrl(hubUrl);
    if (!hub || !RESOURCE_ID.test(String(leadId || '')) || !RUN_TOKEN_PATTERN.test(String(runToken || ''))) {
      throw Object.assign(new Error('Computer Card hub capability is not configured for this turn.'), { code: 'COMPUTER_MCP_UNCONFIGURED' });
    }
    const res = await fetchImpl(`${hub}/api/leads/${encodeURIComponent(leadId)}/computer-card`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [RUN_TOKEN_HEADER]: runToken,
      },
      body: JSON.stringify({ action, ...(args && typeof args === 'object' ? args : {}) }),
      redirect: 'error',
    });
    let payload = null;
    try { payload = await res.json(); } catch {}
    if (!res.ok || payload?.ok === false) {
      const msg = payload?.message || payload?.error || `Hub computer-card request failed (HTTP ${res.status})`;
      throw Object.assign(new Error(msg), { code: payload?.error || `HTTP_${res.status}` });
    }
    return payload;
  }

  const pending = new Set();
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object' || msg.id === undefined) return;

    const task = (async () => {
      try {
        if (msg.method === 'initialize') {
          send({
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'teharness-computer', version: '1.0.0' },
            },
          });
          return;
        }
        if (msg.method === 'ping') {
          send({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === 'tools/list') {
          send({ id: msg.id, result: { tools: COMPUTER_CARD_MCP_TOOLS } });
          return;
        }
        if (msg.method === 'tools/call') {
          const toolName = String(msg.params?.name || '');
          const action = Object.hasOwn(TOOL_ACTION_MAP, toolName) ? TOOL_ACTION_MAP[toolName] : null;
          if (!action) {
            send({ id: msg.id, error: { code: -32601, message: `Unknown Computer Card tool: ${toolName}` } });
            return;
          }
          const toolArgs = (msg.params?.arguments && typeof msg.params.arguments === 'object') ? msg.params.arguments : {};
          try {
            const res = await callHub(action, toolArgs);
            // Authorization codes and callback URLs never enter the
            // provider-facing result: they are delivered only through the
            // dedicated sign_in_browser tool. Strip them recursively.
            const stripSensitive = (v) => {
              if (Array.isArray(v)) return v.map(stripSensitive);
              if (v && typeof v === 'object') {
                for (const k of Object.keys(v)) {
                  if (k === 'code' || k === 'callbackUrl') delete v[k];
                  else v[k] = stripSensitive(v[k]);
                }
              }
              return v;
            };
            if (res && typeof res === 'object') stripSensitive(res);
            send({
              id: msg.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
                isError: false,
              },
            });
          } catch (err) {
            send({
              id: msg.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message, code: err.code || 'COMPUTER_CARD_ERROR' }) }],
                isError: true,
              },
            });
          }
          return;
        }
        send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      } catch (err) {
        send({ id: msg.id, error: { code: -32603, message: err?.message || 'internal_error' } });
      }
    })();
    pending.add(task);
    task.finally(() => pending.delete(task));
  });

  await new Promise((resolve) => rl.once('close', resolve));
  await Promise.allSettled([...pending]);
}

const isDirectEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]); }
})();
if (isDirectEntry) {
  void serveComputerCardMcp();
}
