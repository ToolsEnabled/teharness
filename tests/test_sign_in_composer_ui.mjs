import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTui } from './ui-vm.mjs';

function fixture() {
  const calls = [];
  const leads = ['main-lead', 'side-lead'].map(id => ({
    id, name: id, provider: 'codex', status: 'working', mode: 'READ', effort: 'high',
    messages: [{ id: id + '-reply', streaming: true }],
  }));
  return {
    calls,
    state: { leads, activeLeadId: leads[0].id, sideLeadIds: [leads[1].id], autoManageLeads: true },
    fetch: async (url, options) => {
      calls.push({ path: new URL(url, 'http://fixture.invalid').pathname,
        method: options.method, body: JSON.parse(options.body) });
      return Response.json({ ok: true });
    },
  };
}

function terminal() {
  const f = fixture();
  const { ui, handleKey, buildFrame, stripAnsi } = loadTui({ fetch: f.fetch });
  ui.server = f.state;
  ui.connected = true;
  ui.nativeCommandsByProvider = { codex: [{ cmd: '/sign-in' }, { cmd: '/reset-password' }] };
  return { ...f, ui, press: name => handleKey('', { name }),
    screen: () => buildFrame(120, 32).map(stripAnsi).join('\n') };
}

function checkSend(calls, leadId, mode, request) {
  assert.equal(calls.length, 1);
  const [{ path, method, body }] = calls;
  assert.equal(path, '/api/leads/' + leadId + '/message');
  assert.equal(method, 'POST');
  assert.equal(body.text, request);
  assert.equal(body.busyAction, mode);
  if (mode === 'steer') assert.equal(body.expectedReplyId, leadId + '-reply');
  assert.equal(body.allowAutoRoute, false);
  assert.equal(body.nativeSlash, undefined);
  assert.ok(body.requestId);
}

test('TUI Tab discovers /sign-in and /reset-password and bare Enter sends them to the selected lead', async () => {
  const { ui, press, calls, state, screen } = terminal();
  ui.draft = '/sign-i';
  assert.match(screen(), /\[site\] +Opens a TEVault or Computer card/);
  press('tab');
  assert.equal(ui.draft, '/sign-in ');
  press('return');
  await new Promise(resolve => setImmediate(resolve));
  checkSend(calls, state.activeLeadId, 'steer', '/sign-in ');
  calls.length = 0;

  ui.draft = '/reset-passw';
  press('tab');
  assert.equal(ui.draft, '/reset-password ');
  ui.draft = '/reset-password';
  press('return');
  await new Promise(resolve => setImmediate(resolve));
  checkSend(calls, state.activeLeadId, 'steer', '/reset-password');
});

for (const [pane, index] of [['main', 0], ['side', 1]]) {
  test('TUI sends both conversational sign-in forms to the ' + pane + ' chat', async () => {
    const tui = terminal();
    const leadId = tui.state.leads[index].id;
    tui.ui.composerTarget = index ? leadId : 'main';
    for (const request of ['/sign-in sign me in to cloudflare', '/sign-in sign me in']) {
      tui.ui.draft = request;
      tui.press('return');
      await new Promise(resolve => setImmediate(resolve));
      checkSend(tui.calls, leadId, 'steer', request);
      tui.calls.length = 0;
    }
  });
}

for (const [pane, index, mode, request] of [
  ['main', 0, 'steer', '/sign-in  Project Ω with the "review" workspace  '],
  ['side', 1, 'queue', '/sign-in\tProject Ω\n  use the "review" workspace  '],
  ['main', 0, 'steer', '/reset-password  https://dash.cloudflare.com/login  '],
  ['side', 1, 'queue', '/reset-password\thttps://dash.cloudflare.com/login as user@example.com  '],
]) {
  test('TUI ' + pane + ' Enter sends ' + request.trim().split(/\s+/)[0] + ' intact to its selected lead', async () => {
    const { ui, calls, state, press } = terminal();
    ui.composerTarget = index ? state.sideLeadIds[0] : 'main';
    ui.enterBusyMode = mode;
    ui.draft = request;
    press('return');
    await new Promise(resolve => setImmediate(resolve));
    checkSend(calls, state.leads[index].id, mode, request);
    assert.equal(ui.draft, '');
  });
}
