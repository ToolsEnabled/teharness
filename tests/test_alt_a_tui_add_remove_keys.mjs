// Alt+A in the TUI: n opens "add account" (pick the vendor, type a name, Enter enrolls an isolated profile and
// opens its sign-in); - pressed twice on a subscription removes it; one press only arms the removal.
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadTui } from './ui-vm.mjs';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const calls = [];
  const accounts = [
    { id: 'tl-codex-main', provider: 'codex', short: 'CX', name: 'main', label: 'Codex main', enabled: true, authKind: 'local-cli' },
    { id: 'tl-codex-team', provider: 'codex', short: 'CX', name: 'team', label: 'Codex team', enabled: true, authKind: 'local-cli' },
  ];
  const tui = loadTui({
    fetch: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), method: opts.method || 'GET', body });
      let result = {};
      if (body?.action === 'enroll_profile') result = { id: `acc-${body.provider}-${body.slug}`, provider: body.provider, profileDir: '/p' };
      if (body?.action === 'launch_login') result = { spawned: true, pid: 7, command: 'codex', args: ['login'], profileDir: '/p' };
      if (body?.action === 'remove') result = { id: body.id, removedIds: [body.id] };
      return { ok: true, status: 200, json: async () => ({ ok: true, result, telogins: { accounts } }) };
    },
  });
  tui.ui.connected = true;
  tui.ui.server = { execMode: 'live-cli', leads: [], workspaces: [], telogins: { accounts } };
  tui.ui.teloginsData = { accounts };
  tui.ui.modal = 'accounts';
  tui.ui.modalIdx = 0;
  return { ...tui, calls };
}

const posts = (calls) => calls.filter((c) => c.method === 'POST').map((c) => c.body);

test('n, a vendor key, a name and Enter add an isolated profile and open its sign-in', async () => {
  const { ui, handleKey, buildFrame, stripAnsi, calls } = setup();
  handleKey('n', { name: 'n' });
  assert.equal(ui.accountAdd?.step, 'vendor');
  assert.match(stripAnsi(buildFrame(120, 40)), /Add account/);
  handleKey('l', { name: 'l' });                 // Claude
  assert.equal(ui.accountAdd.step, 'name');
  assert.equal(ui.accountAdd.provider, 'claude');
  for (const ch of 'work two') handleKey(ch, { name: ch === ' ' ? 'space' : ch });
  assert.equal(ui.accountAdd.draft, 'work two');
  handleKey('\r', { name: 'return' });
  for (let i = 0; i < 10 && posts(calls).length < 2; i += 1) await tick();
  const [enroll, login] = posts(calls);
  assert.equal(enroll.action, 'enroll_profile');
  assert.equal(enroll.provider, 'claude');
  assert.equal(enroll.slug, 'work two');
  assert.equal(enroll.userAction, true);
  assert.deepEqual(login, { action: 'launch_login', id: 'acc-claude-work two', spawn: true });
  assert.equal(ui.accountAdd, null);
});

test('Escape cancels adding without any request', () => {
  const { ui, handleKey, calls } = setup();
  handleKey('n', { name: 'n' });
  handleKey('', { name: 'escape' });
  assert.equal(ui.accountAdd, null);
  assert.equal(ui.modal, 'accounts', 'Escape closes the prompt, not the account list');
  assert.equal(posts(calls).length, 0);
});

test('- arms the removal of the selected subscription and a second - removes it', async () => {
  const { ui, handleKey, calls } = setup();
  ui.modalIdx = 1;
  handleKey('-', { name: '-' });
  assert.equal(ui.accountDeleteArm?.id, 'tl-codex-team');
  assert.equal(posts(calls).length, 0, 'one press never removes');
  handleKey('-', { name: '-' });
  for (let i = 0; i < 10 && !posts(calls).length; i += 1) await tick();
  assert.deepEqual(posts(calls), [{ action: 'remove', id: 'tl-codex-team' }]);
  assert.equal(ui.accountDeleteArm, null);
});

test('an armed removal does not carry over to another row', () => {
  const { ui, handleKey, calls } = setup();
  ui.modalIdx = 0;
  handleKey('-', { name: '-' });
  ui.modalIdx = 1;
  handleKey('-', { name: '-' });
  assert.equal(ui.accountDeleteArm?.id, 'tl-codex-team');
  assert.equal(posts(calls).length, 0);
});
