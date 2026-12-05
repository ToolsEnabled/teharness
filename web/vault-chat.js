// Chat carries only non-secret card metadata (hostname or field schema) and
// message identity. Entered values flow strictly from this local, same-origin
// form into encrypted TEVault and never enter chat messages, state, or LLM logs.
const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const cardRegistry = new Map();

function fieldChipText(field) {
  if (field.type === 'select' && Array.isArray(field.options)) {
    const opts = field.options.slice(0, 3).join(' | ') + (field.options.length > 3 ? ' | …' : '');
    return `${field.label} [${opts}]`;
  }
  return field.secret ? `${field.label} ••••` : field.label;
}

export function vaultRequestSlot(lead, message) {
  if (message.role !== 'assistant' || message.streaming) return '';
  const leadWs = lead.workspaceId || null;

  if (message.vaultCard && leadWs === message.vaultCardWorkspaceId) {
    const card = message.vaultCard;
    const saved = message.vaultCardSaved || null;
    const key = `${lead.id}:${message.id}`;
    cardRegistry.set(key, { card, saved });
    const badge = saved
      ? '✓ TEVault · Saved Opaquely'
      : (card.kind === 'answers' ? '◆ TEVault · Opaque Answers' : '◆ TEVault · Opaque Capture');
    const chipsHtml = saved
      ? `<span class="chat-vault-chip is-saved">${escape(saved.fieldCount)} encrypted ${saved.fieldCount === 1 ? 'field' : 'fields'}</span><span class="chat-vault-chip">ref ${escape(saved.ref)}</span>`
      : (card.fields || []).map(f => `<span class="chat-vault-chip">${escape(fieldChipText(f))}</span>`).join('');
    return `<section class="chat-vault-request ${saved ? 'is-saved' : ''}" data-vault-kind="card" data-vault-key="${escape(key)}"
      data-vault-lead="${escape(lead.id)}" data-vault-workspace="${escape(message.vaultCardWorkspaceId ?? '')}" data-vault-message="${escape(message.id)}">
      <div class="chat-vault-head">
        <div class="chat-vault-title-wrap">
          <span class="chat-vault-badge">${escape(badge)}</span>
          <strong class="chat-vault-title">${escape(card.title)}</strong>
          ${card.site ? `<span class="chat-vault-site">${escape(card.site)}</span>` : ''}
        </div>
        <button type="button" class="btn-accounts" data-vault-open>${saved ? 'Update' : 'Fill details'}</button>
      </div>
      ${card.note && !saved ? `<p class="chat-vault-note">${escape(card.note)}</p>` : ''}
      <div class="chat-vault-chips">${chipsHtml}</div>
      <div class="chat-vault-foot">
        <span class="chat-vault-privacy">${saved ? 'Stored encrypted in TEVault · zero values in chat or state.' : 'Encrypted locally in TEVault · chat &amp; model never see entered values.'}</span>
        <span class="chat-vault-status" role="status"></span>
      </div>
    </section>`;
  }

  if (message.vaultLoginSite && leadWs === message.vaultLoginWorkspaceId) {
    const saved = message.vaultLoginSaved || null;
    const badge = saved ? '✓ TEVault · Saved Opaquely' : '◆ TEVault · Protected Login';
    const chipsHtml = saved
      ? '<span class="chat-vault-chip is-saved">Credentials encrypted in TEVault</span>'
      : '<span class="chat-vault-chip">Username</span><span class="chat-vault-chip">Password ••••</span>';
    return `<section class="chat-vault-request ${saved ? 'is-saved' : ''}" data-vault-kind="login" data-vault-saved="${saved ? '1' : ''}"
      data-vault-lead="${escape(lead.id)}" data-vault-workspace="${escape(message.vaultLoginWorkspaceId ?? '')}" data-vault-message="${escape(message.id)}">
      <div class="chat-vault-head">
        <div class="chat-vault-title-wrap">
          <span class="chat-vault-badge">${escape(badge)}</span>
          <strong class="chat-vault-title">Save a login for ${escape(message.vaultLoginSite)}</strong>
        </div>
        <button type="button" class="btn-accounts" data-vault-open>${saved ? 'Update login' : 'Enter login'}</button>
      </div>
      <div class="chat-vault-chips">${chipsHtml}</div>
      <div class="chat-vault-foot">
        <span class="chat-vault-privacy">${saved ? 'Ready for opaque TEVault sign-in · zero credentials in chat.' : 'Encrypted locally in TEVault · chat &amp; model never see credentials.'}</span>
        <span class="chat-vault-status" role="status"></span>
      </div>
    </section>`;
  }

  return '';
}

function buildLoginForm(slot) {
  const form = document.createElement('form');
  form.className = 'chat-vault-form';
  form.autocomplete = 'off';
  const alreadySaved = slot.dataset.vaultSaved === '1';
  form.innerHTML = `
    <div class="chat-vault-fields">
      <label class="chat-vault-field"><span>Username <em>*</em></span><input name="username" required maxlength="1024" autocomplete="off" placeholder="email or username"></label>
      <label class="chat-vault-field"><span>Password <em>*</em></span><input name="password" type="password" required maxlength="1024" autocomplete="new-password" placeholder="hidden secret"></label>
    </div>
    <div class="chat-vault-toggles">
      <label class="chat-vault-check"><input name="replace" type="checkbox" ${alreadySaved ? 'checked' : ''}> Replace existing login</label>
      <label class="chat-vault-check"><input name="notifyAgent" type="checkbox" checked> Notify agent after save (opaque, no secrets)</label>
    </div>
    <div class="chat-vault-actions">
      <button type="submit" class="btn-accounts">Save to TEVault</button>
      <button type="button" class="btn-ghost" data-vault-cancel>Cancel</button>
    </div>`;
  return form;
}

function buildCardForm(card) {
  const form = document.createElement('form');
  form.className = 'chat-vault-form';
  form.autocomplete = 'off';
  const fieldsWrap = document.createElement('div');
  fieldsWrap.className = 'chat-vault-fields';

  for (const f of card.fields || []) {
    if (f.type === 'select' && Array.isArray(f.options)) {
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'chat-vault-field chat-vault-pills-group';
      const legend = document.createElement('legend');
      legend.innerHTML = `${escape(f.label)}${f.required ? ' <em>*</em>' : ''}`;
      fieldset.append(legend);
      const pills = document.createElement('div');
      pills.className = 'chat-vault-pills';
      f.options.forEach((opt, idx) => {
        const pill = document.createElement('label');
        pill.className = 'chat-vault-pill';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = `field:${f.key}`;
        radio.value = opt;
        if (idx === 0) radio.checked = true;
        if (f.required) radio.required = true;
        const txt = document.createElement('span');
        txt.textContent = opt;
        pill.append(radio, txt);
        pills.append(pill);
      });
      fieldset.append(pills);
      fieldsWrap.append(fieldset);
    } else {
      const label = document.createElement('label');
      label.className = 'chat-vault-field';
      const cap = document.createElement('span');
      cap.innerHTML = `${escape(f.label)}${f.required ? ' <em>*</em>' : ''}${f.secret ? ' <small>secret</small>' : ''}`;
      const input = document.createElement('input');
      input.name = `field:${f.key}`;
      input.type = f.secret ? 'password' : (f.type === 'email' || f.type === 'tel' ? f.type : 'text');
      input.maxLength = 2048;
      input.autocomplete = f.secret ? 'new-password' : 'off';
      if (f.required) input.required = true;
      if (f.placeholder) input.placeholder = f.placeholder;
      label.append(cap, input);
      fieldsWrap.append(label);
    }
  }

  const toggles = document.createElement('div');
  toggles.className = 'chat-vault-toggles';
  toggles.innerHTML = '<label class="chat-vault-check"><input name="notifyAgent" type="checkbox" checked> Notify agent with opaque ref after save (no raw values)</label>';

  const actions = document.createElement('div');
  actions.className = 'chat-vault-actions';
  actions.innerHTML = '<button type="submit" class="btn-accounts">Save opaquely to TEVault</button><button type="button" class="btn-ghost" data-vault-cancel>Cancel</button>';

  form.append(fieldsWrap, toggles, actions);
  return form;
}

function scrubAndClose(form, button) {
  for (const input of form.querySelectorAll('input')) {
    if (input.type !== 'radio' && input.type !== 'checkbox') input.value = '';
  }
  form.reset();
  form.remove();
  button.hidden = false;
  document.dispatchEvent(new CustomEvent('teharness:vault-form-closed'));
}

export function mountVaultRequests() {
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-vault-open]');
    if (!button || button.hidden || button.disabled) return;
    const slot = button.closest('.chat-vault-request');
    if (!slot) return;
    const kind = slot.dataset.vaultKind || 'login';
    const status = slot.querySelector('[role=status]');

    if (kind === 'card') {
      const entry = cardRegistry.get(slot.dataset.vaultKey || '');
      if (!entry?.card) {
        status.textContent = 'Reopen this message to load the TEVault card.';
        return;
      }
      const form = buildCardForm(entry.card);
      form.querySelector('[data-vault-cancel]').addEventListener('click', () => { scrubAndClose(form, button); button.focus(); });
      form.addEventListener('submit', async submit => {
        submit.preventDefault();
        const values = {};
        for (const f of entry.card.fields || []) {
          const el = form.elements[`field:${f.key}`];
          const val = el ? String(el.value ?? '') : '';
          if (val.trim()) values[f.key] = val;
        }
        const body = JSON.stringify({
          leadId: slot.dataset.vaultLead,
          workspaceId: slot.dataset.vaultWorkspace || null,
          messageId: slot.dataset.vaultMessage,
          values,
          notifyAgent: Boolean(form.elements.notifyAgent?.checked),
        });
        scrubAndClose(form, button);
        button.disabled = true;
        status.textContent = 'Encrypting & saving to TEVault…';
        try {
          const response = await fetch('/api/vault/chat-card', {
            method: 'POST', cache: 'no-store', redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'X-TEHarness-Vault': '1' }, body,
          });
          const result = await response.json();
          if (!response.ok || !result.ok) throw new Error(result.message || 'Could not save to TEVault.');
          slot.classList.add('is-saved');
          button.textContent = 'Update';
          status.textContent = result.record?.ref
            ? `Saved opaquely to TEVault (${result.record.ref}).`
            : 'Saved opaquely to TEVault.';
        } catch (error) {
          status.textContent = error.message;
        } finally { button.disabled = false; }
      });
      status.textContent = '';
      button.hidden = true;
      slot.append(form);
      form.querySelector('input:not([type=checkbox])')?.focus();
      return;
    }

    const form = buildLoginForm(slot);
    form.querySelector('[data-vault-cancel]').addEventListener('click', () => { scrubAndClose(form, button); button.focus(); });
    form.addEventListener('submit', async submit => {
      submit.preventDefault();
      const body = JSON.stringify({
        leadId: slot.dataset.vaultLead,
        workspaceId: slot.dataset.vaultWorkspace || null,
        messageId: slot.dataset.vaultMessage,
        username: form.elements.username.value,
        password: form.elements.password.value,
        replace: Boolean(form.elements.replace?.checked),
        notifyAgent: Boolean(form.elements.notifyAgent?.checked),
      });
      scrubAndClose(form, button);
      button.disabled = true;
      status.textContent = 'Encrypting & saving to TEVault…';
      try {
        const response = await fetch('/api/vault/chat-login', {
          method: 'POST', cache: 'no-store', redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'X-TEHarness-Vault': '1' }, body,
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.message || 'Could not save the login.');
        slot.classList.add('is-saved');
        slot.dataset.vaultSaved = '1';
        button.textContent = 'Update login';
        status.textContent = 'Saved opaquely to TEVault.';
      } catch (error) {
        status.textContent = error.message;
      } finally { button.disabled = false; }
    });
    status.textContent = '';
    button.hidden = true;
    slot.append(form);
    form.elements.username.focus();
  });
}
