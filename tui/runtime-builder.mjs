/**
 * runtime-builder.mjs — the RuntimeBuilder page of the Builder tab: hooks, workflows, the finish check and runtime
 * control, each with a switch. The page only draws and asks the hub (/api/runtimebuilder); the hub keeps the rules.
 */
const EVENTS = [
  ['session_start', 'An agent starts a conversation'],
  ['prompt', 'An agent gets a message'],
  ['before', 'Before an agent uses a tool'],
  ['after', 'After an agent used a tool'],
  ['turn', 'An agent finishes a turn'],
  ['error', 'A turn fails'],
  ['compact', 'After /compact'],
  ['session_end', 'An agent is ended'],
];
const ACTIONS = { // the same pairs as EVENT_ACTIONS in server/lib/agent-hooks-workflows.mjs
  prompt: ['context', 'block', 'exec'], turn: ['exec', 'note'], before: ['block', 'exec'], after: ['note', 'exec'],
  session_start: ['context', 'note', 'exec'], session_end: ['exec', 'note'], error: ['note', 'exec'], compact: ['context', 'note', 'exec'],
};
const PROGRAMS = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok', custom: 'Other models' };
const LAYER_EVENTS = { prompt: 'every message', Stop: 'end of a turn', 'SessionStart compact': 'after compaction', SessionStart: 'start',
  PreToolUse: 'before a tool', PostToolUse: 'after a tool', UserPromptSubmit: 'a message', PreInvocation: 'before a tool' };
const ASK_MINUTES = [5, 10, 15, 30, 60, 120];
const LIMITS = [1, 2, 3, 5, 10];

const eventLabel = (id) => EVENTS.find(([event]) => event === id)?.[1] || id;
const actionLabel = (action, event) => ({
  context: 'Give the agent a text', block: 'Stop it, with a reason', exec: 'Run a command',
  note: event === 'after' ? 'Add a note to the result' : 'Show a note in the chat',
}[action] || action);
const programsLabel = (list) => (Array.isArray(list) && list.length ? list.map((id) => PROGRAMS[id] || id).join(', ') : 'All agents');
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

export function createRuntimeBuilderPage({ C, RD, BOLD, RST, padCell, truncPlain, cellLen, apiCall, setToast, scheduleRender, getLead, leave, showText }) {
  const st = { data: null, loading: false, error: '', idx: 0, scroll: 0, form: null, saving: false, confirm: '' };

  // --- hub -------------------------------------------------------------------------------------------------------

  function take(data) {
    st.data = data;
    st.error = '';
  }

  async function refresh() {
    st.loading = true;
    scheduleRender();
    try {
      const lead = getLead();
      take(await apiCall(`/api/runtimebuilder${lead ? `?lead=${encodeURIComponent(lead.id)}` : ''}`, 'GET'));
    } catch (err) { st.error = err?.message || 'Could not load the runtime settings'; }
    st.loading = false;
    scheduleRender();
  }

  async function send(route, body, { method = 'POST', done = '' } = {}) {
    if (st.saving) return false;
    st.saving = true;
    try {
      const res = await apiCall(route, method, { ...body, leadId: getLead()?.id || null });
      if (res?.settings) take(res);
      if (done) setToast(done, 'mint', 2600);
      return true;
    } catch (err) {
      setToast(err?.message || 'Not saved', 'rose', 4800);
      return false;
    } finally {
      st.saving = false;
      scheduleRender();
    }
  }

  const settings = (body, done) => send('/api/runtimebuilder/settings', body, { done });
  async function leadCommand(kind, command, done) {
    const lead = getLead();
    if (!lead) { setToast('No active lead selected', 'amber'); return; }
    if (await send(`/api/leads/${lead.id}/${kind}`, { command, mode: lead.mode, effort: lead.effort }, { done })) await refresh();
  }
  const state = (on) => (on ? 'on' : 'off');
  const next = (list, value, step = 1) => {
    if (step > 0) return list.find((item) => item > value) ?? list[0];
    return list.findLast((item) => item < value) ?? list.at(-1);
  };

  // --- list ------------------------------------------------------------------------------------------------------

  function rows() {
    const d = st.data;
    if (!d) return [];
    const out = [];
    const title = (text, hint = '') => out.push({ title: text, hint });
    const { policy, finishCheck, limit } = d.settings;

    title('Hooks');
    for (const hook of d.hooks || []) {
      out.push({ id: `hook:${hook.id}`, on: hook.enabled !== false, name: hook.name || oneLine(hook.body), when: eventLabel(hook.event),
        detail: `${programsLabel(hook.providers)} · ${hook.scope === '*' ? 'everywhere' : 'this folder'}`,
        toggle: () => send('/api/runtimebuilder/hooks', { hook: { ...hook, everywhere: hook.scope === '*', enabled: hook.enabled === false } },
          { done: `${hook.name || 'Hook'} is ${state(hook.enabled === false)}` }),
        open: () => openHook(hook),
        remove: () => send(`/api/runtimebuilder/hooks/${hook.id}`, {}, { method: 'DELETE', done: 'Hook deleted' }) });
    }
    out.push({ id: 'new-hook', name: '+ New hook', open: () => openHook(null) });

    title('Workflows');
    for (const set of d.hookWorkflows || []) {
      out.push({ id: `set:${set.name}`, on: set.enabled !== false, name: set.name, when: `${(set.items || []).length} hooks together`, detail: set.description || '',
        toggle: () => leadCommand('workflows', `/workflows ${set.enabled === false ? 'enable' : 'disable'} ${set.name}`, `${set.name} is ${state(set.enabled === false)}`),
        open: () => leadCommandText(`/workflows show ${set.name}`),
        remove: () => leadCommand('workflows', `/workflows remove ${set.name}`, 'Workflow deleted') });
    }
    for (const flow of d.promptWorkflows || []) {
      out.push({ id: `flow:${flow.name}`, name: flow.name, when: `${flow.steps.length} step${flow.steps.length === 1 ? '' : 's'}`, detail: oneLine(flow.steps[0]),
        open: () => openWorkflow(flow),
        run: () => leadCommand('workflows', `/workflows run ${flow.name}`, `${flow.name} runs on ${getLead()?.name || 'the lead'}`),
        remove: () => leadCommand('workflows', `/workflows remove ${flow.name}`, 'Workflow deleted') });
    }
    out.push({ id: 'new-flow', name: '+ New workflow', open: () => openWorkflow(null) });

    title('Runtime control', d.policy.installed ? 'Runtime Policy' : '');
    out.push({ id: 'finish', on: finishCheck.enabled, name: 'Finish check', when: 'An agent finishes a turn', detail: 'Built but not in use goes back to the agent',
      toggle: () => settings({ finishCheck: { enabled: !finishCheck.enabled } }, `Finish check is ${state(!finishCheck.enabled)}`) });
    if (d.policy.installed) {
      out.push({ id: 'policy', on: policy.enabled, name: 'Runtime Policy', when: 'Decides how work goes on', detail: `${d.policy.sha256?.slice(0, 12) || ''}`,
        toggle: () => settings({ policy: { enabled: !policy.enabled } }, `Runtime Policy is ${state(!policy.enabled)}`), open: showDecisions });
      const part = (key, name, detail) => out.push({ id: `policy:${key}`, on: policy.enabled && policy[key], dim: !policy.enabled, indent: true, name, when: detail,
        toggle: () => (policy.enabled ? settings({ policy: { [key]: !policy[key] } }, `${name}: ${state(!policy[key])}`) : setToast('Switch Runtime Policy on first', 'amber')) });
      part('resume', 'Continue stopped work', 'After a failure or the turn time limit');
      part('unfinished', 'Check before sending back', 'Only when no worker still runs');
      part('asks', 'Wake on an open question', 'Works on what needs no answer');
      out.push({ id: 'minutes', indent: true, dim: !policy.enabled || !policy.asks, value: `${policy.askMinutes} min`, name: 'Question open for',
        step: (by) => settings({ policy: { askMinutes: next(ASK_MINUTES, policy.askMinutes, by) } }) });
    } else {
      out.push({ id: 'policy', name: 'Runtime Policy', note: true, when: d.policy.error ? 'Could not be loaded' : 'Not installed on this computer', detail: d.policy.error || '' });
    }
    out.push({ id: 'limit', name: 'Extra turns', value: `${limit} per request`, step: (by) => settings({ limit: next(LIMITS, limit, by) }) });

    if (d.layer) {
      title('Your runtime layer', d.layer.name);
      for (const row of d.layer.parts) {
        out.push({ id: `layer:${row.id}`, on: row.enabled, name: row.label, when: `${LAYER_EVENTS[row.event] || row.event}${row.count > 1 ? ` · ${row.count} parts` : ''}`,
          detail: programsLabel(row.providers), open: () => showText(row.label, d.layer.name, [row.about, row.body].filter(Boolean).join('\n\n')),
          toggle: () => (row.locked ? setToast('Switched off in the layer file', 'amber')
            : settings({ part: row.id, enabled: !row.enabled }, `${row.label} is ${state(!row.enabled)}`)) });
      }
    }

    title('Always on');
    for (const row of d.builtIn || []) out.push({ id: `built:${row.id}`, note: true, name: row.label, when: eventLabel(row.event), detail: programsLabel(row.providers) });

    if (d.programs?.length) {
      title('In the settings of your agent programs', 'changed there, not here');
      for (const row of d.programs) {
        out.push({ id: `program:${row.provider}`, note: true, name: PROGRAMS[row.provider] || row.provider, when: `${row.count} hook${row.count === 1 ? '' : 's'}`,
          detail: Object.keys(row.events).join(', ') });
      }
    }
    return out;
  }

  async function leadCommandText(command) {
    const lead = getLead();
    if (!lead) { setToast('No active lead selected', 'amber'); return; }
    try {
      const res = await apiCall(`/api/leads/${lead.id}/workflows`, 'POST', { command });
      showText('Workflow', '', String(res?.message || ''));
    } catch (err) { setToast(err.message, 'rose'); }
  }

  function showDecisions() {
    const list = st.data?.policy?.decisions || [];
    showText('Runtime Policy', `sha256 ${st.data?.policy?.sha256 || ''}`, list.length
      ? list.map((row) => `${new Date(row.at).toLocaleTimeString()}  ${row.lead || ''}  ${row.action}  (${row.reason})`).join('\n')
      : 'No decisions since the hub started.');
  }

  const choices = () => rows().filter((row) => !row.title);

  // --- forms -----------------------------------------------------------------------------------------------------

  function openHook(hook) {
    st.form = { kind: 'hook', id: hook?.id ?? null, picked: Boolean(hook), field: 0, cursor: 0, values: {
      name: hook?.name || '', event: hook?.event || 'session_start', matcher: hook?.matcher || '*', action: hook?.action || 'context', body: hook?.body || '',
      providers: hook?.providers || null, everywhere: hook ? hook.scope === '*' : true, seconds: String(Math.round((hook?.timeoutMs ?? 10_000) / 1000)) } };
    toField(0);
  }

  function openWorkflow(flow) {
    st.form = { kind: 'flow', previousName: flow?.name || null, field: 0, cursor: 0, values: { name: flow?.name || '', steps: flow ? [...flow.steps] : [''] } };
    toField(0);
  }

  function fields() {
    const { kind, values } = st.form;
    if (kind === 'flow') {
      return [
        { label: 'Name', key: 'name', text: true, hint: 'letters, digits, . _ -' },
        ...values.steps.map((_, index) => ({ label: `Step ${index + 1}`, step: index, text: true, long: true,
          hint: index ? '' : '{{input}} is replaced by what you write after the name' })),
        { label: '', button: '+ Add a step', press: () => { values.steps.push(''); toField(values.steps.length); } },
        { label: '', button: 'Save', press: saveForm },
      ];
    }
    const match = { before: 'Which tool', after: 'Which tool', prompt: 'Which message', error: 'Which error' }[values.event];
    const programs = [null, ...Object.keys(PROGRAMS).map((id) => [id])];
    if (values.providers?.length > 1) programs.push(values.providers);
    return [
      { label: 'Name', key: 'name', text: true },
      { label: 'When', key: 'event', options: EVENTS.map(([id]) => id), show: eventLabel, changed: () => {
        if (!st.form.picked || !ACTIONS[values.event].includes(values.action)) values.action = ACTIONS[values.event][0];
        values.matcher = '*';
      } },
      ...(match ? [{ label: match, key: 'matcher', text: true, hint: match === 'Which tool' ? '* is any · run_command:*git push*' : '* is any · *invoice*' }] : []),
      ...(values.event === 'turn' ? [{ label: 'Result', key: 'matcher', options: ['*', 'success', 'error', 'stopped'],
        show: (id) => ({ '*': 'Any', success: 'Finished', error: 'Failed', stopped: 'Stopped' }[id]) }] : []),
      { label: 'Do', key: 'action', options: ACTIONS[values.event], show: (id) => actionLabel(id, values.event), changed: () => { st.form.picked = true; } },
      { label: { exec: 'Command', block: 'Reason' }[values.action] || 'Text', key: 'body', text: true, long: true,
        hint: values.action === 'exec' ? commandHint(values.event) : '' },
      ...(values.action === 'exec' ? [{ label: 'Time limit', key: 'seconds', text: true, hint: 'seconds, up to 60' }] : []),
      { label: 'For', key: 'providers', options: programs, show: programsLabel },
      { label: 'Where', key: 'everywhere', options: [true, false], show: (all) => (all ? 'Every folder (not in locked workspaces)' : 'Only this folder') },
      { label: '', button: 'Save', press: saveForm },
    ];
  }

  const commandHint = (event) => ({
    turn: 'gets JSON · {"decision":"block","reason":"…"} sends the agent back to work',
    before: 'gets JSON · exit code 2 stops the tool; stderr is the reason',
    prompt: 'gets JSON · what it prints goes to the agent',
    session_start: 'gets JSON · what it prints goes to the agent',
    compact: 'gets JSON · what it prints goes to the agent',
    after: 'gets JSON · what it prints is added to the result',
  }[event] || 'gets JSON on standard input');

  const valueOf = (field) => (field.step === undefined ? st.form.values[field.key] : st.form.values.steps[field.step]);
  function put(field, value) {
    if (field.step === undefined) st.form.values[field.key] = value;
    else st.form.values.steps[field.step] = value;
  }
  function toField(index) {
    const list = fields();
    st.form.field = Math.max(0, Math.min(list.length - 1, index));
    const field = list[st.form.field];
    st.form.cursor = field.text ? String(valueOf(field)).length : 0;
    scheduleRender();
  }
  function insert(field, text) {
    const value = String(valueOf(field));
    const clean = field.long ? text.replace(/\r\n?/g, '\n') : text.replace(/\s+/g, ' ');
    put(field, value.slice(0, st.form.cursor) + clean + value.slice(st.form.cursor));
    st.form.cursor += clean.length;
    scheduleRender();
  }
  function choose(field, by) {
    const at = Math.max(0, field.options.findIndex((option) => String(option) === String(valueOf(field))));
    put(field, field.options[(at + by + field.options.length) % field.options.length]);
    field.changed?.();
    scheduleRender();
  }

  async function saveForm() {
    const { kind, id, previousName, values } = st.form;
    const saved = kind === 'flow'
      ? await send('/api/runtimebuilder/workflows', { name: values.name.trim(), previousName, steps: values.steps }, { done: 'Workflow saved' })
      : await send('/api/runtimebuilder/hooks', { hook: { ...(id === null ? {} : { id }), name: values.name, event: values.event, matcher: values.matcher || '*',
        action: values.action, body: values.body, providers: values.providers, everywhere: values.everywhere,
        timeoutMs: Math.max(1, Math.min(60, Math.round(Number(values.seconds)) || 10)) * 1000 } }, { done: 'Hook saved. It works from the next turn' });
    if (saved) st.form = null;
    scheduleRender();
  }

  // --- keys ------------------------------------------------------------------------------------------------------

  function formKey(str, name) {
    const field = fields()[st.form.field];
    const back = name === 'up' || name === 'backtab';
    if (name === 'escape') st.form = null;
    else if (back || name === 'down' || name === 'tab') toField(st.form.field + (back ? -1 : 1));
    else if (name === 'return') { if (field.press) void field.press(); else toField(st.form.field + 1); }
    else if (field.options && (name === 'left' || name === 'right' || name === 'space')) choose(field, name === 'left' ? -1 : 1);
    else if (field.text) {
      const value = String(valueOf(field));
      const at = st.form.cursor;
      if (name === 'left') st.form.cursor = Math.max(0, at - 1);
      else if (name === 'right') st.form.cursor = Math.min(value.length, at + 1);
      else if (name === 'home') st.form.cursor = 0;
      else if (name === 'end') st.form.cursor = value.length;
      else if (name === 'backspace' && at === 0 && !value && field.step > 0) { st.form.values.steps.splice(field.step, 1); toField(st.form.field - 1); }
      else if (name === 'backspace') { if (at) { put(field, value.slice(0, at - 1) + value.slice(at)); st.form.cursor = at - 1; } }
      else if (name === 'delete') put(field, value.slice(0, at) + value.slice(at + 1));
      else if (str && str >= ' ') insert(field, str);
    }
    scheduleRender();
    return true;
  }

  function key(str, input) {
    const name = input?.name || '';
    if (st.form) return formKey(str, name);
    const list = choices();
    const row = list[st.idx];
    const letter = String(str || '').toLowerCase();
    if (letter !== 'x') st.confirm = '';
    if (name === 'escape') leave('leads');
    else if (name === 'left') leave('tools');
    else if (name === 'up' || letter === 'k') st.idx = Math.max(0, st.idx - 1);
    else if (name === 'down' || letter === 'j') st.idx = Math.min(Math.max(0, list.length - 1), st.idx + 1);
    else if (name === 'pageup' || name === 'home') st.idx = name === 'home' ? 0 : Math.max(0, st.idx - 10);
    else if (name === 'pagedown' || name === 'end') st.idx = name === 'end' ? list.length - 1 : Math.min(list.length - 1, st.idx + 10);
    else if (letter === 'n') openHook(null);
    else if (letter === 'w') openWorkflow(null);
    else if (letter === 'r' && row?.run) void row.run();
    else if ((letter === '+' || letter === '-') && row?.step) void row.step(letter === '+' ? 1 : -1);
    else if (letter === 'x' && row?.remove) {
      if (st.confirm === row.id) { st.confirm = ''; void row.remove(); }
      else { st.confirm = row.id; setToast(`Press X again to delete "${row.name}"`, 'amber', 3600); }
    } else if (name === 'space') activate(row);
    else if (name === 'return') { if (row?.open) void row.open(); else activate(row); }
    scheduleRender();
    return true;
  }

  function activate(row) {
    if (!row || st.saving) return;
    if (row.toggle) void row.toggle();
    else if (row.step) void row.step(1);
    else if (row.open) void row.open();
  }

  function paste(text) {
    if (!st.form) return false;
    const field = fields()[st.form.field];
    if (field.text) insert(field, String(text).replace(/\s+$/, ''));
    return true;
  }

  // --- drawing ---------------------------------------------------------------------------------------------------

  function wrap(text, width) {
    const lines = [''];
    for (const ch of text) {
      if (ch === '\n') { lines.push(''); continue; }
      if (cellLen(lines.at(-1) + ch) > width) lines.push('');
      lines[lines.length - 1] += ch;
    }
    return lines;
  }

  function render(W, H, startRow, colOffset) {
    const lines = [];
    const localHits = [];
    const push = (text = '', bg = C.bgMain) => lines.push(padCell(text, W, bg));
    const hit = (label, action) => localHits.push({ row: startRow + lines.length, x1: colOffset + 1, x2: colOffset + W - 2, label, action });
    const foot = (pairs) => {
      let text = '  ';
      for (const [keyName, what] of pairs) {
        const part = `${C.white}${keyName}${RD.muted} ${what}`;
        if (cellLen(text) + cellLen(part) + 3 > W) break;
        text += `${cellLen(text) > 2 ? `${RD.muted} · ` : ''}${part}`;
      }
      while (lines.length < H - 1) push('');
      lines.length = Math.max(0, H - 1);
      push(text, C.bgCard);
      return { lines: lines.slice(0, H), localHits };
    };
    if (st.form) return renderForm(W, H, { push, hit, foot, lines });

    if (!st.data) {
      push(`  ${st.error ? RD.fail + truncPlain(st.error, W - 4) : `${RD.work}Loading…`}`);
      return foot([['Esc', 'back']]);
    }
    const all = rows();
    const list = all.filter((row) => !row.title);
    st.idx = Math.max(0, Math.min(st.idx, list.length - 1));
    const content = [];
    all.forEach((row, index) => {
      if (row.title && index) content.push({ blank: true });
      content.push(row);
    });
    const height = Math.max(1, H - lines.length - 2);
    const at = content.indexOf(list[st.idx]);
    st.scroll = Math.max(0, Math.min(st.scroll, content.length - height));
    if (at - 1 < st.scroll) st.scroll = Math.max(0, at - 1);
    if (at >= st.scroll + height) st.scroll = at - height + 1;
    const nameW = Math.max(18, Math.min(34, Math.floor(W * 0.34)));
    const whenW = Math.max(14, Math.min(40, Math.floor(W * 0.34)));
    for (const row of content.slice(st.scroll, st.scroll + height)) {
      if (row.blank) { push(''); continue; }
      if (row.title) { push(`  ${C.white}${BOLD}${row.title}${RST}${C.bgMain}${row.hint ? `  ${RD.muted}${truncPlain(row.hint, Math.max(0, W - cellLen(row.title) - 6))}` : ''}`); continue; }
      const mine = list.indexOf(row);
      const sel = mine === st.idx;
      const bg = sel ? RD.selBg : C.bgMain;
      const box = row.on === undefined ? '   ' : (row.on ? `${row.dim ? RD.muted : C.white}[✓]` : `${RD.muted}[ ]`);
      const pad = row.indent ? 2 : 0;
      const name = truncPlain(row.name, nameW - pad);
      const text = `${' '.repeat(pad)}${name}${' '.repeat(Math.max(1, nameW - pad - cellLen(name) + 1))}`;
      const when = truncPlain(row.value || row.when || '', whenW);
      const rest = W - 9 - nameW - whenW - 3;
      hit(`RB:${row.id}`, () => { st.idx = mine; st.confirm = ''; if (sel || !row.open || row.on === undefined) activate(row); scheduleRender(); });
      push(`  ${sel ? `${C.white}› ` : '  '}${box} ${row.dim || row.note ? RD.sub : C.white}${sel ? BOLD : ''}${text}${RST}${bg}`
        + `${row.value ? C.white : RD.sub}${when}${' '.repeat(Math.max(1, whenW - cellLen(when) + 2))}${rest > 8 && row.detail ? `${RD.muted}${truncPlain(row.detail, rest)}` : ''}`, bg);
    }
    const row = list[st.idx];
    return foot([['↑↓', 'move'], ...(row?.toggle ? [['Space', 'on / off']] : []), ...(row?.step ? [['+ −', 'change']] : []), ...(row?.open ? [['Enter', row.on === undefined || row.remove ? 'open' : 'details']] : []),
      ...(row?.run ? [['R', 'run']] : []), ...(row?.remove ? [['X', 'delete']] : []), ['N', 'new hook'], ['W', 'new workflow'], ['Esc', 'back']]);
  }

  function renderForm(W, H, { push, hit, foot, lines }) {
    const { form } = st;
    const what = form.kind === 'flow' ? 'workflow' : 'hook';
    push(`  ${C.white}${BOLD}${form.id === null || (form.kind === 'flow' && !form.previousName) ? `New ${what}` : `Edit ${what}`}`);
    push('');
    const labelW = 15;
    const width = Math.max(10, W - labelW - 8);
    const list = fields();
    let focusLine = 0;
    const body = [];
    list.forEach((field, index) => {
      const sel = index === form.field;
      if (sel) focusLine = body.length;
      const line = (text, action = () => toField(index)) => body.push({ text, bg: sel ? RD.selBg : C.bgMain, field: index, action });
      const label = `  ${sel ? `${C.white}› ` : '  '}${RD.sub}${field.label.padEnd(labelW)}`;
      if (field.button) { body.push({ text: '', bg: C.bgMain }); if (sel) focusLine = body.length; line(`  ${sel ? `${C.white}› ${BOLD}` : `  ${C.white}`}${field.button}`, () => { toField(index); void field.press(); }); return; }
      if (field.options) {
        line(`${label}${sel ? `${RD.muted}‹ ` : '  '}${C.white}${truncPlain(field.show(valueOf(field)), width - 4)}${sel ? `${RD.muted} ›` : ''}`,
          () => { if (sel) choose(field, 1); else toField(index); });
        return;
      }
      const value = String(valueOf(field));
      const shown = sel ? `${value.slice(0, form.cursor)}▌${value.slice(form.cursor)}` : value;
      let parts = wrap(shown, width);
      const most = field.long ? 6 : 1;
      if (parts.length > most) {
        const cursorLine = sel ? parts.findIndex((part) => part.includes('▌')) : most - 1;
        const from = Math.max(0, Math.min(cursorLine - most + 1, parts.length - most));
        parts = parts.slice(sel ? from : 0, (sel ? from : 0) + most);
      }
      parts.forEach((part, n) => line(`${n ? ' '.repeat(labelW + 4) : label}  ${C.white}${part}`));
      if (sel && field.hint) body.push({ text: `${' '.repeat(labelW + 6)}${RD.muted}${truncPlain(field.hint, width)}`, bg: C.bgMain });
    });
    const height = Math.max(1, H - lines.length - 2);
    const from = Math.max(0, Math.min(focusLine - Math.floor(height / 2), body.length - height));
    for (const row of body.slice(from, from + height)) {
      if (row.action) hit(`RB:field:${row.field}`, row.action);
      push(row.text, row.bg);
    }
    const field = list[form.field];
    return foot([['↑↓', 'move'], ...(field.options ? [['←→', 'choose']] : []), ['Enter', field.button ? 'press' : 'next'],
      ...(field.step > 0 && !valueOf(field) ? [['Backspace', 'remove step']] : []), ['Esc', 'cancel']]);
  }

  return { refresh, key, paste, render, editing: () => Boolean(st.form), closeForm: () => { st.form = null; }, state: st };
}
