import assert from 'node:assert/strict';
import test from 'node:test';

import { describeChangeConfirmation, requestChangeConfirmation } from '../web/change-confirmation.js';

test('describeChangeConfirmation detects high-impact settings/workspace/computer changes and stays silent on routine saves', () => {
  const snapshot = {
    execMode: 'preview',
    microVmMode: false,
    actPermission: 'accept-edits',
    computers: [{ id: 'c-1', name: 'Build Box', host: '198.51.100.10' }],
    workspaces: [{
      id: 'ws-1',
      name: 'Alpha',
      path: '/tmp/alpha',
      computerId: 'local',
      isolationMode: 'standard',
      knowledgeMode: 'host',
      isolatedVault: false,
      vaultScope: 'shared',
      passkeySharing: 'inherit',
      computers: [{ computerId: 'local', allowWorkers: true }],
    }],
  };

  assert.equal(describeChangeConfirmation('/api/settings', 'POST', { theme: 'dark' }, snapshot), null);
  assert.equal(describeChangeConfirmation('/api/workspaces/ws-1', 'PATCH', { name: 'Alpha Renamed' }, snapshot), null);

  const s = describeChangeConfirmation('/api/settings', 'POST', { execMode: 'live-cli', actPermission: 'full', microVmMode: true }, snapshot);
  assert.ok(s);
  assert.equal(s.warnings.length, 3);

  const w = describeChangeConfirmation('/api/workspaces/ws-1', 'PATCH', {
    isolationMode: 'encrypted-folder',
    knowledgeMode: 'synced',
    vaultScope: 'workspace',
  }, snapshot);
  assert.ok(w);
  assert.ok(w.warnings.some((line) => /Fenced Folder/.test(line) && /not yet encrypted on disk/.test(line)));
  assert.equal(w.warnings.some((line) => /Encrypted Folder/i.test(line)), false);
  assert.ok(w.warnings.some((line) => /scoped synced Knowledge/i.test(line)));
  assert.ok(w.warnings.some((line) => /separate workspace Vault/i.test(line)));

  const remWs = describeChangeConfirmation('/api/workspaces', 'POST', { action: 'remove', id: 'ws-1' }, snapshot);
  assert.match(remWs.title, /Remove Alpha/);
  const remComp = describeChangeConfirmation('/api/computers', 'POST', { action: 'remove', id: 'c-1' }, snapshot);
  assert.match(remComp.title, /Remove Build Box/);
});

test('requestChangeConfirmation cancels cleanly and rejects stale snapshots when state changes mid-dialog', async () => {
  let current = { execMode: 'preview', actPermission: 'accept-edits' };
  await assert.rejects(
    () => requestChangeConfirmation('/api/settings', 'POST', { execMode: 'live-cli' }, () => current, async () => false),
    (err) => err?.code === 'change_cancelled',
  );

  await assert.rejects(
    () => requestChangeConfirmation('/api/settings', 'POST', { execMode: 'live-cli' }, () => current, async () => {
      current = { ...current, execMode: 'live-cli' };
      return true;
    }),
    /changed while confirmation was open/i,
  );
});

test('TUI (SAB-12a / SAB-H02): high-impact Live CLI toggle opens confirm-change modal; Esc cancels with 0 writes; Y confirms and sends POST', async () => {
  const { loadTui } = await import('./ui-vm.mjs');
  const calls = [];
  const { ui, handleKey, handleSlashCommand, buildFrame, stripAnsi } = loadTui({
    fetch: async (url, opts) => {
      calls.push({ url: String(url), method: opts?.method || 'GET', body: opts?.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, state: ui.server }) };
    },
  });
  ui.connected = true;
  ui.server = {
    execMode: 'preview',
    leads: [{ id: 'l1', name: 'Lead 1', provider: 'claude', model: 'claude-opus-4-6', status: 'ready', mode: 'ACT', workspaceId: 'ws-1', messages: [] }],
    activeLeadId: 'l1',
    workspaces: [{ id: 'ws-1', name: 'Main', path: '/tmp/main', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }] }],
  };

  // Trigger /mode live (Preview -> Live CLI): MUST open confirm-change modal and hold fetch
  handleSlashCommand('/mode');
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.modal, 'confirm-change');
  assert.equal(calls.length, 0, 'No network write before user confirms');
  const frameText = stripAnsi(buildFrame(100, 30));
  assert.match(frameText, /Apply settings changes/i);
  assert.match(frameText, /Preview to Live CLI/i);

  // Press Escape -> cancels cleanly with 0 network writes
  handleKey('', { name: 'escape' });
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.modal, null);
  assert.equal(calls.length, 0);

  // Trigger again and press y -> confirms and sends POST /api/settings
  handleSlashCommand('/mode');
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.modal, 'confirm-change');
  handleKey('y', { name: 'y' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ui.modal, null);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/settings$/);
  assert.equal(calls[0].body.execMode, 'live-cli');
});
