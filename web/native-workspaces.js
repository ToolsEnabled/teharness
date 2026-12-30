// Both native clients navigate using the paths and cursors returned by TECI.
export function workspacePicker(request, changed) {
  const p = { screen: 'list', spaces: [], space: null, dirs: [], path: '', parents: [],
    after: null, loaded: false, canCreate: false, csrfToken: '', choosing: false, folder: null, name: '', members: '', busy: false, error: '', notice: '' };
  let generation = 0;
  async function run(action, work) {
    if (p.busy) return;
    const turn = ++generation;
    p.busy = true;
    p.error = '';
    p.notice = '';
    changed();
    try {
      const update = await work();
      if (turn === generation) update();
    } catch (err) {
      if (turn === generation) {
        p.error = action + ' — ' + err.message;
        if (err.status === 401 || err.status === 403) {
          p.spaces = [];
          p.dirs = [];
          p.loaded = p.choosing = p.canCreate = p.selectable = false;
          p.csrfToken = '';
          p.folder = p.space = null;
          p.path = p.name = p.members = '';
          p.parents = [];
          p.screen = 'list';
        }
      }
    } finally {
      if (turn === generation) { p.busy = false; changed(); }
    }
  }
  function change(screen) {
    p.screen = screen;
    p.error = '';
    p.notice = '';
    changed();
  }
  async function list(initialId) {
    if (p.busy) return;
    p.screen = 'list';
    p.choosing = false;
    p.loaded = false;
    p.spaces = [];
    p.canCreate = false;
    p.csrfToken = '';
    const next = generation + 1;
    await run('Load workspaces', async () => {
      const data = await request('/api/workspace-files');
      if (!data.ok || !Array.isArray(data.workspaces) ||
          data.workspaces.some(w => !w?.id || !w.name || !w.role))
        throw new Error('The server did not return the account workspace list.');
      return () => {
        p.spaces = data.workspaces;
        if (data.linked === false) p.notice = 'No TECI workspace linked.';
        p.loaded = true;
        p.csrfToken = typeof data.csrfToken === 'string' ? data.csrfToken : '';
        p.canCreate = data.canCreate !== false && Boolean(p.csrfToken);
      };
    });
    if (typeof initialId === 'string' && initialId && next === generation && p.loaded) {
      const selected = p.spaces.find(space => space.id === initialId);
      if (selected) await browse(selected);
      else { p.error = 'This workspace is unavailable.'; changed(); }
    }
  }
  async function browse(space, path = '', parents = [], more = false) {
    if (p.busy) return;
    if (!more) {
      Object.assign(p, {space, path, parents, screen:'browse', dirs:[], after:null, selectable:false});
    }
    return run('Load folders', async () => {
      const params = new URLSearchParams({ path });
      if (more) params.set('after', p.after);
      const data = await request('/api/workspace-files/' + encodeURIComponent(space.id) + '/folders?' + params);
      if (!data.ok || data.workspaceId !== space.id || data.path !== path || !Array.isArray(data.entries) ||
          data.entries.some(e => !e?.name || !e.path || !['directory', 'file'].includes(e.type)))
        throw new Error('The server did not return this workspace folder.');
      return () => {
        p.selectable = Boolean(path) && data.selectable === true;
        p.dirs = more ? [...new Map([...p.dirs, ...data.entries].map(e => [e.path,e])).values()] : data.entries;
        p.after = data.nextAfter;
        p.screen = 'browse';
      };
    });
  }
  async function create() {
    if (!p.canCreate) return;
    const name = p.name.trim();
    if (!name) { p.error = 'Enter a workspace name.'; changed(); return; }
    const memberEmails = p.members.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
    await run('Create workspace', async () => {
      const body = { name, folder: p.folder, ...(memberEmails.length ? { memberEmails } : {}) };
      let data;
      try {
        data = await request('/api/workspace-files', 'POST', body, {'X-CSRF-Token':p.csrfToken});
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        p.screen = 'list';
        p.spaces = [];
        p.loaded = false;
        throw new Error(error.message + '. Refresh the list to check whether the workspace was created.');
      }
      if (!data.ok || !data.workspace?.id || !data.workspace?.name) {
        p.screen = 'list';
        p.spaces = [];
        p.loaded = false;
        throw new Error('The create receipt is unavailable. Refresh the list to check whether the workspace was created.');
      }
      return () => {
        p.space = data.workspace;
        p.screen = 'created';
        p.notice = 'Created ' + data.workspace.name;
        p.name = p.members = '';
      };
    });
  }
  const row = (label, act, detail = '') => ({label, act, detail});
  function rows() {
    if (p.screen === 'list') return [
      ...(p.loaded && p.canCreate ? [row('Create workspace', () => { p.name = p.members = ''; p.folder = {mode:'new'}; change('form'); })] : []),
      ...p.spaces.map(w => row(w.name, () => browse(w), w.role)),
      row('Refresh workspaces', list)
    ];
    if (p.screen === 'sources') return [
      row('Back to create', () => { p.choosing = false; change('form'); }),
      ...p.spaces.filter(w => w.role === 'owner').map(w => row(w.name, () => browse(w), w.role))
    ];
    if (p.screen === 'browse') return [
      row(p.parents.length ? 'Parent folder' : (p.choosing ? 'Source workspaces' : 'All workspaces'), () =>
        p.parents.length ? browse(p.space, p.parents.at(-1), p.parents.slice(0,-1)) : p.choosing ? change('sources') : list()),
      ...(p.choosing && p.selectable ? [row('Use this folder', () => {
        p.folder = {mode:'existing', workspaceId:p.space.id, path:p.path};
        p.sourceName = p.space.name;
        p.choosing = false;
        change('form');
      })] : []),
      ...p.dirs.map(e => row(e.name, e.type === 'directory' ? () => browse(p.space, e.path, [...p.parents,p.path]) : null, [e.type, e.state].filter(Boolean).join(' · '))),
      ...(p.after ? [row('Load more', () => browse(p.space, p.path, p.parents, true))] : []),
      row('Refresh folder', () => browse(p.space,p.path,p.parents))
    ];
    if (p.screen === 'created') return [
      row('Open workspace', () => browse(p.space)), row('All workspaces', list)
    ];
    return [
      row('Use a new folder', () => { p.folder = {mode:'new'}; change('form'); }),
      row('Choose existing folder', () => { p.choosing = true; change('sources'); }),
      row('Create', create),
      row('All workspaces', () => { p.choosing = false; return list(); })
    ];
  }
  return {p, rows, list, close() { generation++; p.busy = false; }, browse};
}

export function workspaceLocation(p) {
  return p.screen === 'browse' ? [p.space.name, p.path].filter(Boolean).join(' / ') :
    p.screen === 'form' ? p.folder.mode === 'existing' ? [p.sourceName,p.folder.path].filter(Boolean).join(' / ') : 'New folder' : '';
}

export const workspaceTitles = {list:'Workspaces', browse:'Folders', form:'Create workspace',
  sources:'Choose a source workspace', created:'Workspace created'};
