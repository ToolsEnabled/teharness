import {workspacePicker, workspaceLocation, workspaceTitles} from './native-workspaces.js';

export function openWorkspacePicker(request, showDialog, hideDialog, initialId) {
  const id = 'native-workspaces';
  const root = document.getElementById(id);
  const title = root.querySelector('h2');
  const content = root.querySelector('.modal-body');
  const picker = workspacePicker(request, render);
  const {p} = picker;
  function node(tag, value, cls) {
    const el = document.createElement(tag);
    if (value) el.textContent = value;
    if (cls) el.className = cls;
    return el;
  }
  function field(label, key, required) {
    const wrapper = node('label', label, 'workspace-field');
    const input = node('input');
    input.required = required;
    input.value = p[key];
    input.name = key;
    input.disabled = p.busy;
    input.oninput = () => { p[key] = input.value; };
    wrapper.append(input);
    return wrapper;
  }
  let priorScreen;
  function render() {
    const focusKey = document.activeElement?.dataset?.focus;
    title.textContent = workspaceTitles[p.screen];
    content.replaceChildren();
    const location = workspaceLocation(p);
    if (location) content.append(node('p', location, 'workspace-path'));
    const form = node('form', '', 'workspace-items');
    if (p.screen === 'form') {
      form.append(field('Workspace name','name',true), field('Member emails (optional, comma-separated)','members',false));
    }
    form.onsubmit = e => { e.preventDefault(); if (!p.busy) picker.rows().find(r => r.label === 'Create')?.act(); };
    for (const [i,r] of picker.rows().entries()) {
      const el = node(r.act ? 'button' : 'div', r.label, 'workspace-row');
      if (r.detail) el.append(node('small', r.detail));
      if (r.act) {
        el.dataset.focus = String(i);
        el.disabled = p.busy;
        el.type = p.screen === 'form' && r.label === 'Create' ? 'submit' : 'button';
        if (el.type !== 'submit') el.onclick = r.act;
      }
      form.append(el);
    }
    content.append(form);
    let status = p.error || (p.busy ? 'Loading…' : p.notice);
    if (!status && p.screen === 'browse' && !p.dirs.length) status = 'This folder is empty.';
    if (!status && p.screen === 'sources' && !p.spaces.some(w => w.role === 'owner')) status = 'No owned workspaces available.';
    const info = node('p', status, 'workspace-status');
    info.setAttribute('role', p.error ? 'alert' : 'status');
    content.append(info);
    if (!p.busy && !root.classList.contains('hidden')) {
      const target = priorScreen === p.screen && focusKey != null ? form.querySelector('[data-focus="'+focusKey+'"]') : null;
      (target || form.querySelector('input,button'))?.focus();
    }
    priorScreen = p.screen;
  }
  p.choosing = false;
  render();
  showDialog(id);
  root.querySelector('.modal-close').onclick = () => hideDialog(id);
  void picker.list(initialId);
  return () => picker.close();
}
