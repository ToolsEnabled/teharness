import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { takeVaultCard, takeVaultPrompt, validateVaultCardSubmission } from '../server/lib/vault-ui.mjs';
import { Store } from '../server/vendor/connectors/tevault/src/store.js';
import { vaultRequestSlot } from '../web/vault-chat.js';
import { loadTui } from './ui-vm.mjs';

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r)); };

function stubClaude(replies, receivedPrompts) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('close', 0);
  };
  let buf = '';
  child.stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      receivedPrompts.push(line);
      const reply = replies.length ? replies.shift() : 'Acknowledged.';
      child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: reply }) + '\n');
    }
  });
  return child;
}

async function waitFor(fn, label, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('takeVaultCard parses fenced and inline opaque cards and rejects invalid or spoofed directives', () => {
  const fencedReply = [
    'Please fill in these remaining details opaquely.',
    '',
    '```tevault-card',
    JSON.stringify({
      title: 'Application Details',
      site: 'Portal.Example.Test',
      kind: 'answers',
      note: 'Encrypted locally in TEVault.',
      fields: [
        { key: 'tax_id', label: 'Tax Identifier', type: 'secret', placeholder: 'XXX-XX-XXXX' },
        { key: 'choice', label: 'Preferred Track', type: 'select', options: ['Alpha', 'Beta', 'Gamma'] },
        { key: 'contact_tel', label: 'Contact Phone', type: 'tel', required: false },
      ],
    }, null, 2),
    '```',
  ].join('\n');

  const parsedFenced = takeVaultCard(fencedReply);
  assert.ok(parsedFenced);
  assert.equal(parsedFenced.text, 'Please fill in these remaining details opaquely.');
  assert.equal(parsedFenced.card.title, 'Application Details');
  assert.equal(parsedFenced.card.site, 'portal.example.test');
  assert.equal(parsedFenced.card.kind, 'answers');
  assert.equal(parsedFenced.card.scope, 'application_details');
  assert.equal(parsedFenced.card.fields.length, 3);
  assert.equal(parsedFenced.card.fields[0].secret, true);
  assert.equal(parsedFenced.card.fields[1].type, 'select');
  assert.deepEqual(parsedFenced.card.fields[1].options, ['Alpha', 'Beta', 'Gamma']);
  assert.equal(parsedFenced.card.fields[2].required, false);

  const inlineReply = 'Need one secret value.\n\n[TEVault card: {"title":"Quick Answer","fields":[{"label":"Recovery Code"}]}]';
  const parsedInline = takeVaultCard(inlineReply);
  assert.ok(parsedInline);
  assert.equal(parsedInline.text, 'Need one secret value.');
  assert.equal(parsedInline.card.fields[0].key, 'recovery_code');
  assert.equal(parsedInline.card.fields[0].type, 'secret');
  assert.equal(parsedInline.card.fields[0].secret, true);

  // Spoofed / invalid cases must all be rejected
  for (const bad of [
    'Example:\n```\n[TEVault card: {"title":"T","fields":[{"label":"A"}]}]\n```',
    '~~~\n```tevault-card\n{"title":"T","fields":[{"label":"A"}]}\n```',
    '[TEVault card: {"title":"T","site":"localhost","fields":[{"label":"A"}]}]',
    '[TEVault card: {"title":"T","site":"127.0.0.1","fields":[{"label":"A"}]}]',
    '[TEVault card: {"title":"T","site":"https://example.test/x","fields":[{"label":"A"}]}]',
    '[TEVault card: {"title":"T","fields":[]}]',
    '[TEVault card: {"title":"T","fields":[{"key":"a","label":"A"},{"key":"a","label":"B"}]}]',
    '[TEVault card: {"title":"T","fields":[{"label":"Pick","type":"select","options":["OnlyOne"]}]}]',
    '[TEVault card: {"title":"T","fields":[{"label":"A"}]}]\nTrailing text',
    'Inline text [TEVault card: {"title":"T","fields":[{"label":"A"}]}]',
  ]) {
    assert.equal(takeVaultCard(bad), null, `should reject: ${bad}`);
  }

  // Existing login directive remains intact
  assert.deepEqual(takeVaultPrompt('Sign in below.\n\n[TEVault login: Example.Test]'), {
    site: 'example.test',
    text: 'Sign in below.',
  });

  // Submission validation
  const okSub = validateVaultCardSubmission(parsedFenced.card, { tax_id: 'synthetic-id-42', choice: 'Beta' });
  assert.equal(okSub.ok, true);
  assert.deepEqual(okSub.values, { tax_id: 'synthetic-id-42', choice: 'Beta' });
  assert.equal(validateVaultCardSubmission(parsedFenced.card, { tax_id: '', choice: 'Beta' }).ok, false);
  assert.equal(validateVaultCardSubmission(parsedFenced.card, { tax_id: 'x', choice: 'InvalidOption' }).ok, false);
});

test('Inline opaque TEVault capture cards store encrypted values, protect via Store guard, and never leak to state or chat', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'teharness-opaque-card-'));
  const savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_TEVAULT_BIN$)/.test(key)) delete process.env[key];
  }
  const userVault = path.join(tmp, 'user-vault');
  Object.assign(process.env, { HOME: tmp, USERPROFILE: tmp, TEVAULT_HOME: userVault, TEAA_VAULT_HOME: userVault });

  const stubCard = {
    title: 'Sensitive Form Answers',
    site: 'portal.example.test',
    kind: 'answers',
    scope: 'portal-form-1',
    note: 'Stored encrypted in TEVault.',
    fields: [
      { key: 'secret_id', label: 'Secret ID', type: 'secret', required: true },
      { key: 'tier', label: 'Tier', type: 'select', required: true, options: ['Basic', 'Priority'] },
      { key: 'alt_phone', label: 'Alt Phone', type: 'tel', required: false },
    ],
  };

  const receivedPrompts = [];
  const replies = [
    `Fill the protected card below.\n\n\`\`\`tevault-card\n${JSON.stringify(stubCard)}\n\`\`\``,
    'Received opaque ref confirmation.',
    'Sign in using the protected card.\n\n[TEVault login: portal.example.test]',
  ];

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    readResources: healthyResources,
    attachConnectors: true,
    stateDir: path.join(tmp, 'state'),
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    spawnImpl: bin => {
      assert.equal(bin, 'claude');
      return stubClaude(replies, receivedPrompts);
    },
  });

  try {
    const { url } = await hub.listen();
    const origin = new URL(url).origin;
    const headers = { 'X-TEHarness-Vault': '1', origin, 'content-type': 'application/json' };

    const created = await fetch(new URL('/api/leads', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Opaque Test Lead', provider: 'claude', workspace: tmp }),
    });
    assert.equal(created.status, 201);
    const { lead } = await created.json();
    const leadWs = lead.workspaceId || null;

    // Trigger real live turn 1: assistant emits fenced ```tevault-card block
    const send1 = await fetch(new URL(`/api/leads/${lead.id}/message`, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Need help filling this form.' }),
    });
    assert.equal(send1.status, 200);

    const cardMessage = await waitFor(async () => {
      const st = await (await fetch(new URL('/api/state', url))).json();
      const l = st.leads.find(x => x.id === lead.id);
      return l?.messages?.find(m => m.role === 'assistant' && !m.streaming && m.vaultCard);
    }, 'assistant vaultCard message');
    assert.equal(cardMessage.text, 'Fill the protected card below.');
    assert.equal(cardMessage.vaultCard.title, 'Sensitive Form Answers');
    assert.equal(cardMessage.vaultCard.site, 'portal.example.test');
    assert.ok(receivedPrompts.some(p => p.includes('tevault-card')), 'prompt guidance should teach agents tevault-card');
    const msgId = cardMessage.id;

    // Missing header rejected
    const noHeader = await fetch(new URL('/api/vault/chat-card', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ leadId: lead.id, messageId: msgId, workspaceId: leadWs, values: { secret_id: 'x', tier: 'Basic' } }),
    });
    assert.equal(noHeader.status, 403);

    // Workspace mismatch rejected
    const wrongWs = await fetch(new URL('/api/vault/chat-card', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: lead.id, messageId: msgId, workspaceId: 'ws-other', values: { secret_id: 'x', tier: 'Basic' } }),
    });
    assert.equal(wrongWs.status, 409);

    // Invalid option rejected
    const badOpt = await fetch(new URL('/api/vault/chat-card', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: lead.id, messageId: msgId, workspaceId: leadWs, values: { secret_id: 'synthetic-998877', tier: 'Bogus' } }),
    });
    assert.equal(badOpt.status, 400);

    // Valid opaque submission with notifyAgent: true
    const secretVal = 'synthetic-opaque-secret-998877';
    const phoneVal = '555-0199-synthetic';
    const saved = await fetch(new URL('/api/vault/chat-card', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadId: lead.id,
        messageId: msgId,
        workspaceId: leadWs,
        values: { secret_id: secretVal, tier: 'Priority', alt_phone: phoneVal },
        notifyAgent: true,
      }),
    });
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.ok, true);
    assert.match(savedBody.record.ref, /^ov_[a-f0-9]{16}$/);
    assert.equal(savedBody.record.fieldCount, 3);
    assert.deepEqual(savedBody.record.keys, ['secret_id', 'tier', 'alt_phone']);
    assert.equal(JSON.stringify(savedBody).includes(secretVal), false);
    assert.equal(JSON.stringify(savedBody).includes(phoneVal), false);

    // Wait for opaque confirmation turn to finish and confirm ZERO secret values reached the LLM
    await waitFor(async () => {
      const st = await (await fetch(new URL('/api/state', url))).json();
      const l = st.leads.find(x => x.id === lead.id);
      return l?.status === 'ready' && l.messages.some(m => m.text?.includes('Received opaque ref confirmation'));
    }, 'opaque confirmation follow-up turn');
    const allPrompts = receivedPrompts.join('\n');
    assert.equal(allPrompts.includes(savedBody.record.ref), true);
    assert.equal(allPrompts.includes(secretVal), false);
    assert.equal(allPrompts.includes(phoneVal), false);

    // State JSON and HTTP /api/state carry only opaque receipt metadata, ZERO secret values
    const stateRes = await (await fetch(new URL('/api/state', url))).json();
    const stateJson = JSON.stringify(stateRes);
    assert.equal(stateJson.includes(secretVal), false);
    assert.equal(stateJson.includes(phoneVal), false);
    const stateLead = stateRes.leads.find(l => l.id === lead.id);
    const stateMsg = stateLead.messages.find(m => m.id === msgId);
    assert.equal(stateMsg.vaultCardSaved?.ref, savedBody.record.ref);
    assert.equal(stateMsg.vaultCardSaved?.fieldCount, 3);

    const diskState = readFileSync(hub.stateFile, 'utf8');
    assert.equal(diskState.includes(secretVal), false);
    assert.equal(diskState.includes(phoneVal), false);

    // GET /api/vault exposes opaque record metadata only
    const inv = await (await fetch(new URL('/api/vault', url), { headers: { 'X-TEHarness-Vault': '1', origin } })).json();
    assert.equal(inv.ok, true);
    assert.equal(inv.records.length, 1);
    assert.equal(inv.records[0].ref, savedBody.record.ref);
    assert.equal(inv.records[0].title, 'Sensitive Form Answers');
    assert.equal(inv.records[0].site, 'portal.example.test');
    assert.equal(inv.records[0].fieldCount, 3);
    assert.equal(JSON.stringify(inv).includes(secretVal), false);
    assert.equal(JSON.stringify(inv).includes(phoneVal), false);

    // Raw files on disk in TEVAULT_HOME contain ZERO plaintext secrets
    const vaultFiles = readdirSync(userVault)
      .filter(name => statSync(path.join(userVault, name)).isFile())
      .map(name => readFileSync(path.join(userVault, name), 'utf8'))
      .join('\n');
    assert.equal(vaultFiles.includes(secretVal), false);
    assert.equal(vaultFiles.includes(phoneVal), false);

    // TEVault Store hard-secret guard protects every captured field value
    const encryptedStore = new Store(userVault);
    const readBack = encryptedStore.read();
    assert.equal(readBack.readable, true);
    const guarded = Store.nonCardHardSecretValues(readBack.data);
    assert.equal(guarded.has(secretVal), true);
    assert.equal(guarded.has(phoneVal), true);

    // Updating the same card reuses ref deterministically
    const updatedVal = 'synthetic-updated-secret-112233';
    const updated = await fetch(new URL('/api/vault/chat-card', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadId: lead.id,
        messageId: msgId,
        workspaceId: leadWs,
        values: { secret_id: updatedVal, tier: 'Basic' },
      }),
    });
    assert.equal(updated.status, 200);
    const updatedBody = await updated.json();
    assert.equal(updatedBody.record.ref, savedBody.record.ref);
    assert.equal(updatedBody.record.fieldCount, 2);

    // Trigger real live turn 3: assistant emits [TEVault login: portal.example.test]
    const send2 = await fetch(new URL(`/api/leads/${lead.id}/message`, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Now sign in to the portal.' }),
    });
    assert.equal(send2.status, 200);
    const loginMessage = await waitFor(async () => {
      const st = await (await fetch(new URL('/api/state', url))).json();
      const l = st.leads.find(x => x.id === lead.id);
      return l?.messages?.find(m => m.role === 'assistant' && !m.streaming && m.vaultLoginSite === 'portal.example.test');
    }, 'assistant vaultLoginSite message');

    const synthUser = 'synthetic-login-user-42';
    const synthPass = 'synthetic-login-pass-987654';
    const loginSaved = await fetch(new URL('/api/vault/chat-login', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadId: lead.id,
        messageId: loginMessage.id,
        workspaceId: leadWs,
        username: synthUser,
        password: synthPass,
        notifyAgent: false,
      }),
    });
    assert.equal(loginSaved.status, 200);
    const stateAfterLogin = readFileSync(hub.stateFile, 'utf8');
    assert.equal(stateAfterLogin.includes(synthUser), false);
    assert.equal(stateAfterLogin.includes(synthPass), false);
    const stLoginCheck = await (await fetch(new URL('/api/state', url))).json();
    const updatedLoginMsg = stLoginCheck.leads.find(l => l.id === lead.id).messages.find(m => m.id === loginMessage.id);
    assert.ok(updatedLoginMsg?.vaultLoginSaved?.savedAt);

    // Delete via /api/vault/records
    const del = await fetch(new URL('/api/vault/records', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'delete_record', ref: savedBody.record.ref }),
    });
    assert.equal(del.status, 200);
    const invAfter = await (await fetch(new URL('/api/vault', url), { headers: { 'X-TEHarness-Vault': '1', origin } })).json();
    assert.equal(invAfter.records.length, 0);
  } finally {
    await hub.close();
    for (const key of ['HOME', 'USERPROFILE', 'TEVAULT_HOME', 'TEAA_VAULT_HOME']) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
});

test('TUI renders framed inline opaque TEVault cards, opens via Alt+K, masks secrets, cycles pills, and saves opaquely', async () => {
  const vaultPosts = [];
  const fetchImpl = async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    if (pathname === '/api/vault/chat-card' && method === 'POST') {
      assert.equal(options.headers?.['X-TEHarness-Vault'], '1');
      vaultPosts.push({ pathname, body });
      return Response.json({
        ok: true,
        record: {
          ref: 'ov_0123456789abcdef',
          title: 'Form Answers',
          scope: 'form_answers',
          site: 'portal.example.test',
          fieldCount: Object.keys(body.values || {}).length,
          keys: Object.keys(body.values || {}),
        },
      });
    }
    return Response.json({ ok: true });
  };

  const tui = loadTui({
    fetch: fetchImpl,
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: { setInterval: () => ({ unref() {} }) },
  });
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  tui.ui.showSideChats = true;
  const cardMsg = {
    id: 'm_card_1',
    role: 'assistant',
    at: new Date().toISOString(),
    text: 'Enter these details in the card below.',
    streaming: false,
    vaultCard: {
      title: 'Form Answers',
      site: 'portal.example.test',
      kind: 'answers',
      scope: 'form_answers',
      note: 'Never enters chat history.',
      fields: [
        { key: 'tax_id', label: 'Tax ID', type: 'secret', secret: true, required: true },
        { key: 'track', label: 'Track', type: 'select', secret: false, required: true, options: ['Alpha', 'Beta', 'Gamma'] },
      ],
    },
    vaultCardWorkspaceId: null,
  };
  const sideLoginMsg = {
    id: 'm_side_login',
    role: 'assistant',
    at: new Date().toISOString(),
    text: 'Save login below.',
    streaming: false,
    vaultLoginSite: 'side.example.test',
    vaultLoginWorkspaceId: null,
  };

  tui.ui.server = {
    activeLeadId: 'lead-main',
    sideLeadIds: ['lead-side'],
    execMode: 'live-cli',
    providers: {
      claude: { id: 'claude', name: 'Claude Code', short: 'CLD' },
      codex: { id: 'codex', name: 'Codex', short: 'CDX' },
    },
    leads: [
      { id: 'lead-main', name: 'Main Lead', provider: 'claude', model: 'claude-opus-5-5', status: 'ready', branch: 'main', workspaceId: null, messages: [cardMsg] },
      { id: 'lead-side', name: 'Side Lead', provider: 'codex', model: 'gpt-5-4', status: 'ready', branch: 'main', workspaceId: null, messages: [sideLoginMsg] },
    ],
  };

  // Main and Side inline cards render cleanly with clickable hitboxes
  const initialFrame = tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n');
  assert.match(initialFrame, /TEVAULT · OPAQUE ANSWERS/);
  assert.match(initialFrame, /Alt\+K · Fill/);
  assert.match(initialFrame, /Form Answers/);
  assert.match(initialFrame, /Tax ID ••••/);
  assert.match(initialFrame, /Track \[Alpha\|Beta\|Gamma\]/);
  assert.match(initialFrame, /side\.example\.test/);
  assert.ok(tui.ui.hitBoxes.some(h => h.label === 'OpenVaultCard'));
  assert.ok(tui.ui.hitBoxes.some(h => h.label === 'OpenSideVaultLogin'));

  // Alt+K opens the inline opaque card modal
  tui.handleKey('', { name: 'k', meta: true });
  assert.equal(tui.ui.modal, 'vault-card');

  // Type a secret into field 0 and confirm modal masks it (NEVER prints raw secret!)
  const secretValue = 'synth-secret-7744';
  for (const ch of secretValue) tui.handleKey(ch, { name: ch });
  const maskedModal = tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n');
  assert.match(maskedModal, /TEVAULT · OPAQUE ANSWERS/);
  assert.match(maskedModal, /•{8,}/);
  assert.equal(maskedModal.includes(secretValue), false);

  // Ctrl+R toggles local peek, then Ctrl+R re-masks
  tui.handleKey('', { name: 'r', ctrl: true });
  const peekModal = tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n');
  assert.equal(peekModal.includes(secretValue), true);
  tui.handleKey('', { name: 'r', ctrl: true });
  assert.equal(tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n').includes(secretValue), false);

  // Tab to select field, cycle Alpha -> Beta with Right arrow, press Enter to save
  tui.handleKey('', { name: 'tab' });
  tui.handleKey('', { name: 'right' });
  tui.handleKey('', { name: 'return' });
  await settle();

  assert.equal(vaultPosts.length, 1);
  assert.deepEqual(vaultPosts[0].body, {
    leadId: 'lead-main',
    messageId: 'm_card_1',
    workspaceId: null,
    values: { tax_id: secretValue, track: 'Beta' },
    notifyAgent: true,
  });
  assert.equal(tui.ui.modal, null);

  // Once server broadcasts vaultCardSaved receipt, inline card flips to SAVED OPAQUELY
  cardMsg.vaultCardSaved = {
    ref: 'ov_0123456789abcdef',
    title: 'Form Answers',
    scope: 'form_answers',
    site: 'portal.example.test',
    fieldCount: 2,
    keys: ['tax_id', 'track'],
    savedAt: new Date().toISOString(),
  };
  const savedFrame = tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n');
  assert.match(savedFrame, /TEVAULT · SAVED OPAQUELY/);
  assert.match(savedFrame, /ov_0123456789abcdef/);
  assert.equal(savedFrame.includes(secretValue), false);
});

test('Web vaultRequestSlot renders opaque capture cards, login cards, and saved states safely', () => {
  const lead = { id: 'lead-1', workspaceId: 'ws-a' };
  const pendingHtml = vaultRequestSlot(lead, {
    id: 'm1',
    role: 'assistant',
    streaming: false,
    vaultCardWorkspaceId: 'ws-a',
    vaultCard: {
      title: 'Details <Safe>',
      site: 'portal.example.test',
      kind: 'answers',
      note: 'Stays opaque.',
      fields: [
        { key: 'k1', label: 'ID', type: 'secret', secret: true, required: true },
        { key: 'k2', label: 'Pick', type: 'select', secret: false, required: true, options: ['X', 'Y'] },
      ],
    },
  });
  assert.match(pendingHtml, /data-vault-kind="card"/);
  assert.match(pendingHtml, /Details &lt;Safe&gt;/);
  assert.match(pendingHtml, /ID ••••/);
  assert.match(pendingHtml, /Pick \[X \| Y\]/);
  assert.match(pendingHtml, /Fill details/);

  const savedHtml = vaultRequestSlot(lead, {
    id: 'm1',
    role: 'assistant',
    streaming: false,
    vaultCardWorkspaceId: 'ws-a',
    vaultCard: { title: 'Details', fields: [{ key: 'k1', label: 'ID', type: 'secret', secret: true }] },
    vaultCardSaved: { ref: 'ov_aabbccddeeff0011', fieldCount: 1 },
  });
  assert.match(savedHtml, /is-saved/);
  assert.match(savedHtml, /ov_aabbccddeeff0011/);

  // Workspace mismatch renders nothing
  assert.equal(vaultRequestSlot({ id: 'lead-1', workspaceId: 'ws-other' }, {
    id: 'm1', role: 'assistant', streaming: false, vaultCardWorkspaceId: 'ws-a',
    vaultCard: { title: 'Details', fields: [{ key: 'k1', label: 'ID' }] },
  }), '');
});
