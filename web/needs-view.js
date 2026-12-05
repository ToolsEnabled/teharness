import { needsAttention, needsDetails, needsLabel } from './needs.js';

export function createNeedsTab(doc) {
  const originalTitle = doc.title;
  const icon = doc.querySelector('link[rel="icon"]');
  const originalIcon = icon?.getAttribute('href');
  let previousCount = 0;
  return count => {
    if (previousCount === count) return;
    doc.title = count ? `(${count}) TEHarness` : originalTitle;
    if (icon && Boolean(previousCount) !== Boolean(count)) {
      icon.setAttribute('href', count ? '/assets/brand-icon-needs.svg' : originalIcon);
    }
    previousCount = count;
  };
}

export function renderNeedsList(list, items, openItem) {
  const rows = items.map(item => {
    const row = list.ownerDocument.createElement('li');
    const button = list.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'needs-item';
    button.setAttribute('data-needs-item', item.key);
    button.textContent = needsLabel(item);
    button.addEventListener('click', () => openItem(item));
    row.append(button);
    return row;
  });
  list.replaceChildren(...rows);
}

export function installNeedsView(doc, openItem) {
  const chip = doc.querySelector('#btn-needs');
  const panel = doc.querySelector('#needs-panel');
  const list = doc.querySelector('#needs-list');
  const detail = doc.querySelector('#needs-detail');
  const label = doc.querySelector('#needs-detail-text');
  const actions = doc.querySelector('#needs-actions');
  const tab = createNeedsTab(doc);
  let items = [];
  let signature = '';
  let focused = null;
  let lastKey = null;
  let snapshot;

  function closeList(restoreFocus = false) {
    if (panel.hidden) return false;
    panel.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    if (restoreFocus && !chip.hidden) chip.focus();
    return true;
  }

  function go(item) {
    closeList();
    lastKey = item.key;
    openItem(item);
  }

  chip.addEventListener('click', () => {
    if (closeList()) return;
    panel.hidden = false;
    chip.setAttribute('aria-expanded', 'true');
    list.querySelector('button')?.focus();
  });

  return {
    get items() { return items; },
    go,
    closeList,
    next() {
      if (!items.length) return false;
      const index = items.findIndex(item => item.key === lastKey);
      go(items[(index + 1) % items.length]);
      return true;
    },
    showDetail(item) {
      focused = item;
      detail.hidden = !focused;
      if (!focused) return;
      label.textContent = needsDetails(snapshot, focused);
      actions.hidden = focused.kind !== 'approval';
      detail.focus();
    },
    get focused() { return focused; },
    update(nextSnapshot) {
      snapshot = nextSnapshot;
      items = needsAttention(snapshot);
      tab(items.length);
      const next = JSON.stringify(items);
      if (signature === next) return;
      signature = next;
      if (chip.hidden !== !items.length) chip.hidden = !items.length;
      if (items.length) chip.textContent = `Needs you · ${items.length}`;
      else closeList();
      const activeKey = doc.activeElement?.getAttribute('data-needs-item');
      renderNeedsList(list, items, go);
      if (activeKey && !panel.hidden) {
        const buttons = [...list.querySelectorAll('button')];
        (buttons.find(button => button.getAttribute('data-needs-item') === activeKey) || buttons[0])?.focus();
      }
      if (focused && !items.some(item => item.key === focused.key)) {
        focused = null;
        detail.hidden = true;
      }
    },
  };
}
