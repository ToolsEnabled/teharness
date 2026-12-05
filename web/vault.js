// Full TEVault drawer. Secret form values are cleared immediately after request creation;
// inventory retains opaque metadata only.
export function bindVault({ openDialog, closeDialog, workspace }) {
  const byId = id => document.getElementById(id);
  const panel = byId('vault-backdrop');
  if (!panel) return null;
  let inventory = { sites: [], logins: [], cards: [], tokens: [], records: [], policy: {} };
  let reading;
  let workspaceId;
  const status = byId('vault-status');
  const notice = byId('vault-save-status');

  async function request(path, method = 'GET', value = null) {
    const options = { method, headers: { 'X-TEHarness-Vault': '1' }, cache: 'no-store' };
    if (method === 'GET' && workspaceId) path += '?workspaceId=' + encodeURIComponent(workspaceId);
    if (method === 'GET') options.signal = reading?.signal;
    if (value) { value = { ...value, workspaceId }; options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(value); }
    const response = await fetch(path, options);
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.message || 'TEVault request failed.');
    return body;
  }
  const row = (text, remove) => {
    const li = document.createElement('li'); const label = document.createElement('span'); label.textContent = text; li.append(label);
    if (remove) { const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Remove'; button.addEventListener('click', remove); li.append(button); }
    return li;
  };
  function display() {
    const q = byId('vault-search').value.toLowerCase().trim();
    byId('vault-list').replaceChildren(...inventory.logins.filter(item => !q || item.site.toLowerCase().includes(q) || item.label.toLowerCase().includes(q)).map(item => {
      const badges = [item.hasLogin && 'Login', item.hasSession && 'Session', item.hasPasskey && 'Passkey', item.hasTotp && 'TOTP'].filter(Boolean).join(' · ');
      return row(`${item.site} — ${item.label}${badges ? ` · ${badges}` : ''}`, async () => { await mutate('/api/vault', { action:'delete_login', site:item.site, label:item.label }); });
    }));
    byId('vault-card-list').replaceChildren(...inventory.cards.map(card => row(`${card.label} — ${card.brand} •••• ${card.last4} · ${card.expMonth}/${card.expYear}`,
      async () => mutate('/api/vault/cards', { action:'delete_card', ref:card.ref, label:card.label }))));
    byId('vault-token-list').replaceChildren(...inventory.tokens.map(token => row(`${token.site} — ${token.label}${token.scopes?.length ? ` · ${token.scopes.join(', ')}` : ''}`,
      async () => mutate('/api/vault/tokens', { action:'delete_token', site:token.site, label:token.label }))));
    const recordList = byId('vault-record-list');
    if (recordList) {
      recordList.replaceChildren(...(inventory.records || []).map(rec => {
        const labels = (rec.fields || []).map(f => f.label).join(', ');
        return row(`${rec.title}${rec.site ? ` (${rec.site})` : ''} — ${rec.fieldCount} encrypted · ${labels} · ${rec.ref}`,
          async () => mutate('/api/vault/records', { action: 'delete_record', ref: rec.ref }));
      }));
    }
    byId('vault-policy-form').elements.approvalMode.value = inventory.policy.approvalMode || 'ask';
    byId('vault-policy-form').elements.maxPerTransactionUsd.value = inventory.policy.maxPerTransactionUsd ?? 0;
    byId('vault-policy-form').elements.dailyCapUsd.value = inventory.policy.dailyCapUsd ?? 0;
    byId('vault-scope').textContent = `${inventory.vaultScope || 'user'} · encrypted · ${inventory.toolCount || 0} tools`;
    const recCount = (inventory.records || []).length;
    status.textContent = `${inventory.logins.length} logins · ${inventory.cards.length} cards · ${inventory.tokens.length} tokens · ${recCount} details`;
  }
  async function refresh() {
    reading?.abort(); reading = new AbortController(); status.textContent = 'Reading encrypted vault…';
    const requestOwner = reading;
    try {
      const result = await request('/api/vault');
      if (reading === requestOwner) { inventory = result; display(); }
    } catch (error) {
      if (reading === requestOwner && error.name !== 'AbortError') status.textContent = error.message;
    }
  }
  async function mutate(path, payload) {
    notice.textContent = 'Saving…';
    try { await request(path, 'POST', payload); notice.textContent = 'Saved.'; await refresh(); }
    catch (error) { notice.textContent = error.message; }
  }
  function submit(formId, path, transform = value => value) {
    byId(formId).addEventListener('submit', async event => {
      event.preventDefault(); const form = event.currentTarget; const value = Object.fromEntries(new FormData(form));
      for (const input of form.querySelectorAll('input[type=password]')) input.value = '';
      await mutate(path, transform(value)); form.reset();
    });
  }
  submit('vault-form', '/api/vault', value => ({ ...value, replace: value.replace === 'true' }));
  submit('vault-card-form', '/api/vault/cards');
  submit('vault-token-form', '/api/vault/tokens', value => ({ ...value, scopes: value.scopes.split(',').map(s => s.trim()).filter(Boolean) }));
  submit('vault-policy-form', '/api/vault/policy');
  byId('vault-search').addEventListener('input', display);
  byId('vault-add').addEventListener('click', () => { byId('vault-form').hidden = !byId('vault-form').hidden; });
  for (const button of panel.querySelectorAll('[data-vault-tab]')) button.addEventListener('click', () => {
    for (const item of panel.querySelectorAll('[data-vault-tab]')) item.setAttribute('aria-selected', String(item === button));
    for (const section of panel.querySelectorAll('[data-vault-panel]')) section.hidden = section.dataset.vaultPanel !== button.dataset.vaultTab;
  });
  const open = (prefill = '') => { openDialog(); workspaceId = workspace?.(); byId('vault-form').hidden = true; if (prefill) { byId('vault-form').hidden = false;
    byId('vault-form').elements.site.value = prefill; byId('vault-form').elements.replace.checked = true; } void refresh(); };
  byId('btn-tevault')?.addEventListener('click', () => open()); byId('settings-tevault')?.addEventListener('click', () => open());
  byId('vault-refresh').addEventListener('click', refresh); byId('vault-close').addEventListener('click', closeDialog);
  panel.addEventListener('click', event => { if (event.target === panel) closeDialog(); });
  return { open, reset() { reading?.abort(); reading = null; workspaceId = undefined;
    for (const form of panel.querySelectorAll('form')) form.reset();
    for (const id of ['vault-list', 'vault-card-list', 'vault-token-list', 'vault-record-list']) byId(id)?.replaceChildren();
    inventory = { sites:[], logins:[], cards:[], tokens:[], records:[], policy:{} }; }, openSave: open };
}
