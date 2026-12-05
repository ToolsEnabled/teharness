'use strict';

// The lead's own native permission file. Fleet does not start a sandbox and
// does not change the ordinary lead tool list: admin stays an explicit
// --admin connection. The file pushes edits, builds, installs and long test
// runs to Fleet workers, and leaves reading, status checks, contract tools
// and the lead folder available.
const fs = require('node:fs');
const path = require('node:path');
const { CONTRACT_TOOLS, V6_CONTRACT_TOOLS, GRAPH_TOOLS } = require('./fleet-v5-surface');

const USAGE = 'Use lead-profile --cli claude|codex --lead-folder ABS --out ABS.';

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

// Same glob escaping as claude-worker-context.js: a folder name is literal.
function literal(value) {
  return value.replace(/\\/g, '/').replace(/[?*\[\]{}()!+@]/g, character => `[${character}]`);
}

function mcp(server, tool) {
  return `mcp__${server}__${tool.replaceAll('.', '_')}`;
}

const STATUS_COMMANDS = Object.freeze([
  'git status', 'git diff', 'git log', 'git rev-parse', 'git show', 'ls', 'pwd',
  'fleetV6 status', 'fleetV6 hub status',
  'node bin/fleetV6.js status', 'node bin/fleetV6.js hub status'
]);

const DENIED_COMMANDS = Object.freeze([
  'npm install', 'npm ci', 'npm test', 'npm run',
  'pnpm install', 'pnpm test', 'pnpm run',
  'yarn install', 'yarn test', 'yarn run',
  'bun install', 'bun test', 'bun run',
  'make', 'cmake',
  'cargo build', 'cargo test',
  'go build', 'go test',
  'node --test', 'npx',
  'pip install', 'pip3 install',
  'apt install', 'apt-get install',
  'sudo'
]);

const CLAUDE_REASONS = Object.freeze([
  'Read, Glob and Grep stay allowed so the lead can inspect the tree.',
  'Quick read-only status commands stay allowed. Builds, long test runs, package installs and sudo are denied so that work is assigned to a Fleet worker.',
  'Edit and Write are allowed only inside the lead folder (contracts, notes, checks). A broad Edit deny would also block that folder, so edits outside it ask.',
  'Fleet contract and graph tools, and Knowledge, stay allowed. fleet.control and agent spawn are not granted. Admin stays an explicit --admin connection.',
  'Web fetch, web search, notebook edits and git add/commit/push ask. Anything else unmatched asks (defaultMode default). This is a lead profile, not a lockdown.'
]);

const CODEX_REASONS = Object.freeze([
  'Codex has no per-command allow list. approval_policy on-request asks before work, and workspace-write limits writes to the lead folder plus the process working directory.',
  'Start Codex with the lead folder as its working directory. workspace-write always includes the working directory, so a source-tree cwd would stay writable.',
  'Network access and web search are off. Shell is not removed: status commands remain available and ask under on-request. This file is a fragment to merge; it does not replace sign-in or MCP servers, and it does not grant admin.'
]);

function canonicalDirectory(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || /[\n\r]/.test(value))
    refuse('FLEET_V6_LEAD_PROFILE_PATH', `${label} must be an absolute path.`);
  let stat;
  try { stat = fs.lstatSync(value); }
  catch { refuse('FLEET_V6_LEAD_PROFILE_PATH', `${label} must be an existing directory.`); }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    refuse('FLEET_V6_LEAD_PROFILE_PATH', `${label} must be a real directory, not a link.`);
  const real = fs.realpathSync(value);
  if (real !== value) refuse('FLEET_V6_LEAD_PROFILE_PATH', `${label} must already be the canonical path.`);
  return real;
}

function outputPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || /[\n\r"]/.test(value))
    refuse('FLEET_V6_LEAD_PROFILE_PATH', '--out must be an absolute file path.');
  const parent = path.dirname(value);
  canonicalDirectory(parent, 'The parent of --out');
  try {
    const stat = fs.lstatSync(value);
    if (stat.isSymbolicLink() || stat.isDirectory())
      refuse('FLEET_V6_LEAD_PROFILE_PATH', '--out must not be a directory or a symbolic link.');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  return value;
}

function bashRule(command, star) {
  return star ? `Bash(${command} *)` : `Bash(${command})`;
}

function claudeSettings(leadFolder) {
  const folder = literal(leadFolder);
  const servers = ['fleet', 'toolsenabled-fleet-host', 'teaa'];
  const tools = [...CONTRACT_TOOLS, ...V6_CONTRACT_TOOLS, ...GRAPH_TOOLS];
  const allow = [
    'Read', 'Glob', 'Grep',
    ...STATUS_COMMANDS.flatMap(command => [bashRule(command, false), bashRule(command, true)]),
    `Edit(${folder}/**)`,
    `Write(${folder}/**)`,
    ...tools.flatMap(tool => servers.map(server => mcp(server, tool))),
    'mcp__knowledge__*',
    'mcp__teaa__knowledge_*'
  ];
  const deny = DENIED_COMMANDS.flatMap(command => [bashRule(command, false), bashRule(command, true)]);
  const ask = ['WebFetch', 'WebSearch', 'NotebookEdit', 'Bash(git add *)', 'Bash(git commit *)', 'Bash(git push *)'];
  return {
    permissions: { defaultMode: 'default', allow, deny, ask }
  };
}

function codexDocument(leadFolder) {
  if (/["\\\n\r]/.test(leadFolder))
    refuse('FLEET_V6_LEAD_PROFILE_PATH', '--lead-folder cannot contain quotes, backslashes or newlines in a Codex file.');
  const settings = {
    approval_policy: 'on-request',
    sandbox_mode: 'workspace-write',
    web_search: 'disabled',
    sandbox_workspace_write: { writable_roots: [leadFolder], network_access: false }
  };
  const text = [
    '# Fleet V6 lead profile. Merge this fragment; do not replace sign-in or MCP servers.',
    '# Codex cannot list allowed commands. on-request asks before work.',
    '# workspace-write always includes the process working directory, so start Codex here.',
    'approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"',
    'web_search = "disabled"',
    '',
    '[sandbox_workspace_write]',
    `writable_roots = ["${leadFolder}"]`,
    'network_access = false',
    ''
  ].join('\n');
  return { settings, text };
}

function profileFor({ cli, leadFolder, out } = {}) {
  if (!['claude', 'codex'].includes(cli)) refuse('FLEET_V6_LEAD_PROFILE_USAGE', USAGE);
  const folder = canonicalDirectory(leadFolder, '--lead-folder');
  const target = outputPath(out);
  if (cli === 'claude') {
    const settings = claudeSettings(folder);
    return {
      cli, leadFolder: folder, out: target, settings,
      permissions: settings.permissions,
      reasons: CLAUDE_REASONS,
      text: `${JSON.stringify(settings, null, 2)}\n`
    };
  }
  const codex = codexDocument(folder);
  return {
    cli, leadFolder: folder, out: target,
    settings: codex.settings,
    approval_policy: codex.settings.approval_policy,
    sandbox_mode: codex.settings.sandbox_mode,
    web_search: codex.settings.web_search,
    writable_roots: codex.settings.sandbox_workspace_write.writable_roots,
    network_access: codex.settings.sandbox_workspace_write.network_access,
    reasons: CODEX_REASONS,
    text: codex.text
  };
}

function writePrivate(file, text) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, text);
    fs.fsyncSync(descriptor);
  } catch (error) {
    fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fs.closeSync(descriptor);
  try { fs.renameSync(temporary, file); }
  catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fs.chmodSync(file, 0o600);
}

function parse(argv) {
  if (!Array.isArray(argv)) refuse('FLEET_V6_LEAD_PROFILE_USAGE', USAGE);
  const values = {};
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!['--cli', '--lead-folder', '--out'].includes(flag) || value === undefined || String(value).startsWith('--'))
      refuse('FLEET_V6_LEAD_PROFILE_USAGE', USAGE);
    if (seen.has(flag)) refuse('FLEET_V6_LEAD_PROFILE_USAGE', `Supply ${flag} once.`);
    seen.add(flag);
    values[flag] = value;
    index += 1;
  }
  if (seen.size !== 3) refuse('FLEET_V6_LEAD_PROFILE_USAGE', USAGE);
  return { cli: values['--cli'], leadFolder: values['--lead-folder'], out: values['--out'] };
}

function run(argv) {
  const profile = profileFor(parse(argv));
  writePrivate(profile.out, profile.text);
  const { text, ...receipt } = profile;
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  return receipt;
}

module.exports = { profileFor, run, USAGE };
