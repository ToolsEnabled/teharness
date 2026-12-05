function csrfHeaders() {
  const token = document.cookie
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith('teharness_csrf='))
    ?.split('=')[1];
  return token ? { 'x-teharness-csrf': decodeURIComponent(token) } : {};
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 25000) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : null;
  try {
    const res = await fetch(url, { ...options, ...(ctrl ? { signal: ctrl.signal } : {}) });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  } catch (err) {
    if (timedOut || err?.name === 'AbortError') {
      throw new Error(`Request timed out (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function el(tag, attrs = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = String(text);
  return node;
}

export function bindFleetPanel({ openDialog, closeDialog, onChanged } = {}) {
  const button = document.getElementById('btn-fleet-hub');
  const backdrop = document.getElementById('fleet-backdrop');
  if (!backdrop) return null;

  const closeBtn = document.getElementById('fleet-close');
  const refreshBtn = document.getElementById('fleet-refresh');
  const syncBtn = document.getElementById('fleet-sync-fra');
  const statusBox = document.getElementById('fleet-status-summary');
  const computersBox = document.getElementById('fleet-computers-list');
  const contractsBox = document.getElementById('fleet-contracts-list');

  function renderFleet(fleet) {
    if (!statusBox || !computersBox || !contractsBox) return;
    statusBox.replaceChildren();
    computersBox.replaceChildren();
    contractsBox.replaceChildren();

    const stateBadge = fleet?.running ? 'Hub Running' : (fleet?.enabled ? 'Hub Starting' : 'On-Demand');
    const summaryLine = el('p', { class: 'telogins-lead-copy' },
      `${stateBadge}${fleet?.hubPid ? ` (PID ${fleet.hubPid})` : ''} · Contract Review Gate: Enforced (openPoints = 0) · `
      + `FRA Connect: ${fleet?.fraConfigured ? 'Attached' : 'Local Mode'} · `
      + `Remote Workers: ${fleet?.remoteWorkerCount ?? 0} (${fleet?.windowsWorkerCount ?? 0} Windows)`
    );
    statusBox.appendChild(summaryLine);
    if (fleet?.fraError) {
      statusBox.appendChild(el('p', { class: 'field-hint' }, `FRA Broker Note: ${fleet.fraError}`));
    }

    const comps = Array.isArray(fleet?.computers) && fleet.computers.length
      ? fleet.computers
      : [{ computerId: fleet?.localComputerId || 'local', label: 'This computer', platform: 'local', transport: 'local', allowWorkers: true }];

    for (const comp of comps) {
      const row = el('div', {
        class: 'vault-site-row',
        'data-fleet-computer-id': comp.computerId,
        ...(comp.connectedPairId ? { 'data-fleet-pair-id': comp.connectedPairId } : {}),
        style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border-subtle, rgba(255,255,255,0.1));border-radius:8px;margin-bottom:6px;',
      });
      const left = el('div', { style: 'min-width:0;flex:1;' });
      left.appendChild(el('strong', {}, comp.label || comp.computerId));
      const meta = ` · ${comp.platform === 'win32' ? 'Windows (win32)' : comp.platform} · ${comp.transport || 'FRA'}${comp.folder ? ` · ${comp.folder}` : ''}`;
      left.appendChild(el('span', { class: 'field-hint' }, meta));
      const policyAllow = comp.policyAllowWorkers !== undefined ? comp.policyAllowWorkers !== false : comp.allowWorkers !== false;
      const effectiveAllow = comp.allowWorkers !== false;
      const roleLabel = !policyAllow
        ? 'Viewer only'
        : (effectiveAllow ? 'Work computer' : 'Work allowed (device off)');
      const roleCls = !policyAllow ? 'is-viewer' : (effectiveAllow ? 'is-work' : 'is-warn');
      const toggleBtn = el('button', {
        type: 'button',
        class: `role-toggle-btn ${roleCls}`,
        'data-fleet-toggle-workers': comp.computerId,
        'aria-pressed': String(policyAllow),
        title: policyAllow
          ? 'Workers allowed on this computer — click to switch to Viewer only (no workers)'
          : 'Viewer only (no workers) — click to switch to Work computer (workers allowed)',
      }, roleLabel);
      toggleBtn.addEventListener('click', async () => {
        const nextAllow = !policyAllow;
        toggleBtn.disabled = true;
        toggleBtn.textContent = 'Saving…';
        try {
          const res = await fetch('/api/fleet', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json', 'x-teharness-fleet': '1', ...csrfHeaders() },
            body: JSON.stringify({
              action: 'set-allow-workers',
              computerId: comp.computerId,
              ...(comp.connectedPairId ? { pairId: comp.connectedPairId } : {}),
              allowWorkers: nextAllow,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
          onChanged?.(data, comp);
          await load();
        } catch (err) {
          toggleBtn.disabled = false;
          toggleBtn.textContent = roleLabel;
          if (statusBox) {
            statusBox.appendChild(el('p', { class: 'field-hint' }, `Could not update ${comp.label || comp.computerId}: ${err.message}`));
          }
        }
      });
      row.append(left, toggleBtn);
      computersBox.appendChild(row);
    }

    const contracts = Array.isArray(fleet?.contracts) ? fleet.contracts : [];
    if (contracts.length === 0) {
      contractsBox.appendChild(el('p', { class: 'field-hint' }, 'No Fleet contracts recorded in this hub session yet. Leads in Work mode automatically attach the fleet MCP.'));
    } else {
      for (const c of contracts) {
        const row = el('div', { style: 'padding:8px 10px;border:1px solid var(--border-subtle, rgba(255,255,255,0.1));border-radius:8px;margin-bottom:6px;' });
        const top = el('div', { style: 'display:flex;justify-content:space-between;gap:8px;' });
        top.appendChild(el('strong', {}, c.contractId || c.idempotencyKey || 'contract'));
        top.appendChild(el('span', { class: 'privacy-note' }, `${c.status || 'submitted'} · ${c.computerId || 'auto'} · ${c.provider || 'codex'}${c.model ? ':' + c.model : ''}`));
        row.appendChild(top);
        if (c.objective) {
          row.appendChild(el('div', { class: 'field-hint', style: 'margin-top:4px;' }, c.objective));
        }
        contractsBox.appendChild(row);
      }
    }
  }

  async function load() {
    if (statusBox) statusBox.textContent = 'Loading Fleet V6 Hub & FRA topology…';
    try {
      const { res, data } = await fetchJsonWithTimeout('/api/fleet', {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      if (!res.ok || !data?.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      renderFleet(data.fleet);
    } catch (err) {
      if (statusBox) statusBox.textContent = `Could not read Fleet Hub status: ${err.message}`;
    }
  }

  async function syncFra() {
    if (syncBtn) syncBtn.disabled = true;
    try {
      const { res, data } = await fetchJsonWithTimeout('/api/fleet', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-teharness-fleet': '1', ...csrfHeaders() },
        body: JSON.stringify({ action: 'reconcile' }),
      });
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      }
      await load();
    } catch (err) {
      if (statusBox) {
        statusBox.appendChild(el('p', { class: 'field-hint' }, `Could not sync Fleet FRA: ${err.message}`));
      }
    } finally {
      if (syncBtn) syncBtn.disabled = false;
    }
  }

  function open() {
    openDialog?.();
    void load();
  }

  function close() {
    if (location.hash === '#fleet') history.replaceState(null, '', location.pathname + location.search);
    closeDialog?.();
  }

  button?.addEventListener('click', open);
  closeBtn?.addEventListener('click', close);
  refreshBtn?.addEventListener('click', () => { void load(); });
  syncBtn?.addEventListener('click', () => { void syncFra(); });
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });

  return { open, close, load };
}
