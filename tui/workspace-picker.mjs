import {workspacePicker, workspaceLocation, workspaceTitles} from '../web/native-workspaces.js';

const plain = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

export function terminalWorkspaces(api, draw) {
  let index = 0;
  let locationKey;
  const picker = workspacePicker(api, () => {
    const key = JSON.stringify([p.screen,p.space?.id,p.path]);
    if (locationKey !== key) index = 0;
    locationKey = key;
    draw();
  });
  const {p} = picker;
  function rows() {
    const items = picker.rows();
    if (p.screen === 'form') items.unshift(
      {label:'Workspace name', field:'name'}, {label:'Member emails (comma-separated)', field:'members'});
    return items;
  }
  function paste(text) {
    const field = rows()[index]?.field;
    if (!p.busy && field) p[field] += plain(text);
    draw();
  }
  function key(text, key) {
    if (p.busy) return;
    const items = rows();
    index = Math.min(index,items.length - 1);
    const {field,act} = items[index];
    if (key.name === 'up' || key.name === 'down' || key.name === 'tab') {
      const delta = key.name === 'up' || key.shift ? -1 : 1;
      index = (index + items.length + delta) % items.length;
    } else if (key.name === 'return') {
      if (field) index++;
      else act?.();
    } else if (field && key.name === 'backspace') p[field] = Array.from(p[field]).slice(0,-1).join('');
    else if (field && key.ctrl && key.name === 'u') p[field] = '';
    else if (field && text && !key.ctrl && !key.meta && text >= ' ') paste(text);
    draw();
  }
  function lines(height) {
    const items = rows();
    const location = workspaceLocation(p);
    const heading = [workspaceTitles[p.screen], ...(location ? [plain(location)] : [])];
    const count = Math.max(1,height - heading.length - 7);
    const start = Math.max(0,Math.min(index - count + 1,items.length-count));
    const visible = items.slice(start,start+count).map((r,i) => {
      const value = r.field ? '  ' + p[r.field] + (index === start+i ? '▏' : '') : r.detail ? '  · ' + r.detail : '';
      return (index === start+i ? '› ' : '  ') + plain(r.label + value);
    });
    const info = p.error || (p.busy ? 'Loading…' : p.notice) ||
      (p.screen === 'browse' && !p.dirs.length ? 'This folder is empty.' : '') ||
      (p.screen === 'sources' && !p.spaces.some(w => w.role === 'owner') ? 'No owned workspaces available.' : '');
    return [...heading,...visible,...(info ? [plain(info)] : []),'↑/↓ select · Enter open · Esc close'];
  }
  return {load:picker.list, close:picker.close, key, paste, lines};
}
