// Host-mode workspaces keep the machine's own Knowledge store without any machine-specific path in the code.
// Regression for the 2026-12-05 npm-workstream review: a privacy scrub reduced host discovery to an environment
// variable the running hub did not set, so host-mode workspaces silently received a new, empty isolated store and
// resolution without a workspace id threw invalid_workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Namespace import: a module without the discovery helper fails its own case, not the whole file.
import * as workspaceKnowledge from '../server/lib/workspace-knowledge.mjs';

const { defaultHostKnowledgeConfig } = workspaceKnowledge;

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/lib/workspace-knowledge.mjs');

function tempHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kb-home-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One Knowledge MCP install directory: LOCAL marks a local store (server.json); without it the install is a
// remote transport.
function install(root, name, { local = true, server = true } = {}) {
  const dir = path.join(root, 'knowledge-mcp', name);
  fs.mkdirSync(dir, { recursive: true });
  if (local) fs.writeFileSync(path.join(dir, 'LOCAL'), 'local\n');
  if (server) fs.writeFileSync(path.join(dir, 'server.json'), '{}\n');
  return path.join(dir, 'server.json');
}

const dataRoot = (home) => path.join(home, '.local', 'share');

test('a local Knowledge MCP install under ~/.local/share is found without any configuration', (t) => {
  const home = tempHome(t);
  const expected = install(dataRoot(home), '3.0.0-local');
  assert.equal(defaultHostKnowledgeConfig({}, { homeDir: home }), expected);
  assert.equal(typeof workspaceKnowledge.discoverLocalKnowledgeInstall, 'function');
  assert.equal(workspaceKnowledge.discoverLocalKnowledgeInstall({ env: {}, homeDir: home }), expected);
});

test('installs that are not local stores, or that lack server.json, are ignored', (t) => {
  const home = tempHome(t);
  install(dataRoot(home), '3.0.0-transport', { local: false });
  install(dataRoot(home), '3.0.0-incomplete', { server: false });
  fs.mkdirSync(path.join(dataRoot(home), 'knowledge-mcp', 'scratch'), { recursive: true });
  assert.equal(defaultHostKnowledgeConfig({}, { homeDir: home }), null);
  assert.equal(defaultHostKnowledgeConfig({}, { homeDir: path.join(home, 'missing') }), null);
});

test('with several local installs the newest by version wins (numeric order, not text order)', (t) => {
  const home = tempHome(t);
  install(dataRoot(home), '3.0.9-a');
  const newest = install(dataRoot(home), '3.0.10-b');
  install(dataRoot(home), '2.9.99-c');
  assert.equal(defaultHostKnowledgeConfig({}, { homeDir: home }), newest);
});

test('an explicit TEHARNESS_HOST_KNOWLEDGE_CONFIG wins; a missing one falls back to discovery', (t) => {
  const home = tempHome(t);
  const discovered = install(dataRoot(home), '3.0.0-local');
  const explicit = path.join(home, 'chosen.json');
  fs.writeFileSync(explicit, '{}\n');
  assert.equal(defaultHostKnowledgeConfig({ TEHARNESS_HOST_KNOWLEDGE_CONFIG: ` ${explicit} ` }, { homeDir: home }), explicit);
  assert.equal(defaultHostKnowledgeConfig({ TEHARNESS_HOST_KNOWLEDGE_CONFIG: path.join(home, 'absent.json') }, { homeDir: home }),
    discovered);
});

test('an absolute XDG_DATA_HOME is searched first; a relative one is ignored', (t) => {
  const home = tempHome(t);
  const fromHome = install(dataRoot(home), '3.0.0-home');
  const xdg = path.join(home, 'xdg-data');
  const fromXdg = install(xdg, '3.0.0-xdg');
  assert.equal(defaultHostKnowledgeConfig({ XDG_DATA_HOME: xdg }, { homeDir: home }), fromXdg);
  assert.equal(defaultHostKnowledgeConfig({ XDG_DATA_HOME: 'relative/data' }, { homeDir: home }), fromHome);
});

// The real hub resolves through process.env and the account's home directory: exercise exactly that in a child
// process whose environment has no TEHARNESS_HOST_KNOWLEDGE_CONFIG (as the installed hub service runs).
test('a hub without TEHARNESS_HOST_KNOWLEDGE_CONFIG gives host-mode workspaces the local host store', (t) => {
  const home = tempHome(t);
  const hostConfig = install(dataRoot(home), '3.0.0-local');
  const stateDir = path.join(home, 'state');
  const script = `
    const m = await import(${JSON.stringify(pathToFileURL(MODULE).href)});
    const workspaces = [
      { id: 'ws-desktop', name: 'Desktop', knowledgeMode: 'host' },
      { id: 'ws-family', name: 'Family', fencedFolder: ${JSON.stringify(path.join(home, 'family'))} },
    ];
    const pick = (r) => ({ mode: r.mode, isolated: r.isolated, scope: r.knowledgeScope, configFile: r.configFile });
    const out = {
      host: pick(m.resolveWorkspaceKnowledge({ stateDir: ${JSON.stringify(stateDir)}, workspaces, workspaceId: 'ws-desktop', ensure: false })),
      noWorkspace: pick(m.resolveWorkspaceKnowledge({ stateDir: ${JSON.stringify(stateDir)}, workspaces, ensure: false })),
      fenced: pick(m.resolveWorkspaceKnowledge({ stateDir: ${JSON.stringify(stateDir)}, workspaces, workspaceId: 'ws-family', ensure: false })),
    };
    process.stdout.write(JSON.stringify(out));
  `;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.TEHARNESS_HOST_KNOWLEDGE_CONFIG;
  delete env.XDG_DATA_HOME;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.host, { mode: 'host', isolated: false, scope: 'host', configFile: hostConfig });
  assert.deepEqual(out.noWorkspace, { mode: 'host', isolated: false, scope: 'host', configFile: hostConfig });
  // A fenced (family/customer) workspace is always isolated, whatever the host has.
  assert.equal(out.fenced.mode, 'isolated');
  assert.equal(out.fenced.scope, 'workspace:ws-family');
  assert.notEqual(out.fenced.configFile, hostConfig);
});
