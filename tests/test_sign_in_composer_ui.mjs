import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFunctions, loadTui } from './ui-vm.mjs';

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

function web() {
  const f = fixture();
  const messages = [];
  const inputs = f.state.leads.map(lead => ({ value: '', dataset: { draftKey: lead.id }, focus() {} }));
  const globals = {
    ...f, $: () => inputs[0], activeLead: () => f.state.leads[0], chatHistory: lead => lead,
    mainQueueEdit: null, userSentTurn: false, getQueueEditState: () => null, enterBusyMode: 'steer',
    isBroadcastComposer: () => true, showToast: message => messages.push(message),
    drafts: new Map(), pendingDrafts: new Map(), draftRequests: new Map(),
    saveDrafts() {}, recordDraft() {}, newRequestId: () => 'fixture-id',
    document: { querySelectorAll: () => inputs }, bindDraft: el => { el.value = ''; },
    runLeadAction: (_ids, send) => send(), closeSlashPopover() {}, renderSlashPopover() {},
    slashMatches: [], slashIdx: 0, slashOpen: false,
    NATIVE_CLI_PROVIDER_BADGES: { codex: 'Codex' },
    nativeCommandsByProvider: { codex: [{ cmd: '/sign-in' }, { cmd: '/reset-password' }] },
    toggleSidePane() {}, openSettingsModal() {}, toggleTheme() {}, openLeadRename() {},
    openTeloginsModal() {}, openShortcutsModal() {}, quitAppWindow() {},
  };
  const handlers = loadFunctions('web/app.js', [
    'submitMainComposer', 'submitSideComposer', 'tryHandleSlashSubmit', 'submitSignIn',
    'sendLeadMessage', 'sendDraft', 'api', 'showSignInUsage', 'sendSignInCommand', 'getSlashCommands',
    'updateSlashPopover', 'executeSlashSelection',
  ], globals);
  const sideForm = { dataset: { sideForm: f.state.sideLeadIds[0] }, querySelector: () => inputs[1] };
  const event = { preventDefault() {}, target: { closest: () => sideForm } };
  return { ...f, handlers, globals, inputs, messages, event };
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

// Owner 2026-12-05: picking /sign-in sends it at once; the hub answers with a TEVault, Computer or
// site card. The picker never leaves a "Use /sign-in <your request>" instruction behind.
test('web picker sends /sign-in and /reset-password at once to the selected lead', async () => {
  const { inputs, handlers, globals, messages, calls, state } = web();
  inputs[0].value = '/sign-i';
  handlers.updateSlashPopover();
  assert.equal(globals.slashMatches.length, 1);
  assert.equal(globals.slashMatches[0].cmd, '/sign-in');
  assert.match(globals.slashMatches[0].desc, /TEVault or Computer card/);
  await handlers.executeSlashSelection(0);
  await new Promise(resolve => setImmediate(resolve));
  checkSend(calls, state.activeLeadId, 'steer', '/sign-in');
  assert.equal(inputs[0].value, '');
  assert.equal(messages.some(message => /Use \/sign-in/.test(message)), false);
  calls.length = 0;

  inputs[0].value = '/reset-passw';
  handlers.updateSlashPopover();
  assert.equal(globals.slashMatches.length, 1);
  assert.equal(globals.slashMatches[0].cmd, '/reset-password');
  await handlers.executeSlashSelection(0);
  await new Promise(resolve => setImmediate(resolve));
  checkSend(calls, state.activeLeadId, 'steer', '/reset-password');
  assert.equal(inputs[0].value, '');
});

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
  test('web and TUI send both conversational sign-in forms to the ' + pane + ' chat', async () => {
    const browser = web();
    const tui = terminal();
    const leadId = browser.state.leads[index].id;
    const submit = index ? browser.handlers.submitSideComposer : browser.handlers.submitMainComposer;
    tui.ui.composerTarget = index ? leadId : 'main';
    for (const request of ['/sign-in sign me in to cloudflare', '/sign-in sign me in']) {
      browser.inputs[index].value = request;
      await submit(browser.event);
      checkSend(browser.calls, leadId, 'steer', request);
      browser.calls.length = 0;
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
  test('web ' + pane + ' composer sends bare and prompted ' + request.trim().split(/\s+/)[0], async () => {
    const { state, globals, handlers, inputs, event, calls } = web();
    const submit = index ? handlers.submitSideComposer : handlers.submitMainComposer;
    const head = request.trim().split(/\s+/)[0];
    globals.enterBusyMode = mode;
    inputs[index].value = head + ' \t';
    await submit(event);
    checkSend(calls, state.leads[index].id, mode, head + ' \t');
    assert.equal(inputs[index].value, '');
    calls.length = 0;
    inputs[index].value = request;
    await submit(event);
    checkSend(calls, state.leads[index].id, mode, request);
    assert.equal(inputs[index].value, '');
  });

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
