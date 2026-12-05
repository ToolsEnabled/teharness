// The lock inventories the declarations used by TEHarness, without executing client
// source or sending API writes. When a declaration moves to a new syntax, update
// its extractor and keep the existing feature identities.
import fs from 'node:fs';
import path from 'node:path';

function matches(source, pattern, group = 1) {
  return [...source.matchAll(pattern)].map(match => match[group]);
}

function unique(values) {
  return [...new Set(values)].sort();
}

function block(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Cannot find source section ${start}`);
  return source.slice(from, to);
}

// Ignore standalone comments so moving a declaration into a comment removes it.
function code(source) {
  return source.replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\/\*[\s\S]*?\*\//gm, '');
}

function routePattern(pattern, parameters) {
  let index = 0;
  return pattern.replaceAll('\\/', '/').replaceAll('([a-zA-Z0-9_-]+)', () => `:${parameters[index++] || 'id'}`);
}

export function routesFrom(source) {
  source = code(source);
  const routes = [];
  for (const [, method, route] of source.matchAll(/req\.method\s*===\s*'([A-Z]+)'\s*&&\s*pathname\s*===\s*'(\/[^']+)'/g)) {
    routes.push(`${method} ${route}`);
  }
  for (const [, match, pattern] of source.matchAll(/const (\w+) = pathname\.match\(\/\^(.*?)\$\/\);/g)) {
    const singleRoute = new RegExp(`\\b${match} && req\\.method === '([A-Z]+)'`, 'g');
    for (const method of matches(source, singleRoute)) routes.push(`${method} ${routePattern(pattern, ['id'])}`);

    const tail = '(?:\\/(.*))?';
    if (!pattern.endsWith(tail)) continue;
    const base = routePattern(pattern.slice(0, -tail.length), ['id']);
    const section = block(source, `if (${match}) {`, '\n      }');
    for (const [, method, condition] of section.matchAll(/if \(req\.method === '([A-Z]+)' && (.*)\) \{/g)) {
      if (condition === '!sub') routes.push(`${method} ${base}`);
      for (const sub of matches(condition, /\bsub === '([^']+)'/g)) routes.push(`${method} ${base}/${sub}`);
    }
    for (const [, child, childPattern] of section.matchAll(/const (\w+) = sub\.match\(\/\^(.*?)\$\/\);/g)) {
      const methods = new RegExp(`\\breq\\.method === '([A-Z]+)' && ${child}\\b`, 'g');
      const group = new RegExp(`\\bif \\(${child} && \\(([^()\n]+)\\)\\) \\{`, 'g');
      const groupedMethods = matches(section, group).flatMap(guard => matches(guard, /req\.method === '([A-Z]+)'/g));
      const parameter = childPattern.startsWith('workers') ? 'workerId'
        : childPattern.startsWith('queue') ? 'queueId' : 'askId';
      for (const method of [...matches(section, methods), ...groupedMethods]) {
        routes.push(`${method} ${base}/${routePattern(childPattern, [parameter])}`);
      }
    }
  }

  // Routes that explicitly reject every method apart from an allowed one.
  for (const [, route, method] of source.matchAll(/if \(pathname === '(\/api\/[^']+)'\) \{[\s\S]*?if \(req\.method !== '([A-Z]+)'\) return sendJson\(res, 405/g)) {
    routes.push(`${method} ${route}`);
  }
  if (/if \(req\.method === 'GET' \|\| req\.method === 'HEAD'\).*?\{/s.test(source) && source.includes("pathname === '/' ? 'index.html'")) {
    routes.push('GET /*', 'HEAD /*');
  }
  return unique(routes);
}

function requestRoutes(source) {
  const routes = [];
  const url = String.raw`(?:\$\{[^}]+\})?(/api/[^'\x60"]+|/health)`;
  const directCall = new RegExp(String.raw`\b(?:api|apiCall|openStateStream)\(['\x60]${url}['\x60](?:,\s*'([A-Z]+)')?`, 'g');
  const fetchCall = new RegExp(String.raw`\bfetch\(\x60${url}\x60(?:,\s*\{\s*method:\s*'([A-Z]+)')?`, 'g');
  const eventStream = new RegExp(String.raw`new URL\(\x60${url}\x60\)`, 'g');
  for (const pattern of [directCall, fetchCall, eventStream]) {
    for (const [, route, method = 'GET'] of source.matchAll(pattern)) {
      routes.push(`${method} ${route.replace(/\$\{[^}]+\}/g, ':id').split('?')[0]}`);
    }
  }
  // Doctor's TUI dispatcher computes its POST path from the requested operation.
  const doctor = source.match(/const ep = (.*'\/api\/doctor\/[^']+'.*);\s*\n\s*(?:const .*?= )?await apiCall\(ep, '([A-Z]+)'/);
  if (doctor) {
    for (const route of matches(doctor[1], /'(\/api\/doctor\/[^']+)'/g)) routes.push(`${doctor[2]} ${route}`);
  }
  return unique(routes);
}

function cliInventory(bin, tui, help) {
  const parser = block(bin, 'function parseArgs(', '\nfunction printHelp');
  const parserFlags = unique([
    ...matches(parser, /\btoken === '(-[\w-]+)'/g),
    ...matches(parser.match(/const valueFlags = new Set\(\[([^\]]+)\]/)?.[1] || '', /'(-[\w-]+)'/g),
  ]);
  const cliCommands = unique([
    ...matches(parser, /command \|\| '([a-z-]+)'/g),
    ...matches(block(bin, 'async function main()', '\nmain().catch'), /\bcommand === '([a-z-]+)'/g),
  ]);
  const helpFlags = unique([...help.matchAll(/^\s+--[\w-]+[^\n]*/gm)]
    .flatMap(([line]) => matches(line.trim().split(/ {2,}/)[0].replace(/<[^>]+>/g, ''), /(-[\w-]+)/g)));
  return {
    cliCommands,
    cliParserFlags: parserFlags,
    cliHelpCommands: unique(matches(help, /^ {2}teharness (?:([\w-]+) )?\[options\]/gm).map(name => name || 'start')),
    cliHelpFlags: helpFlags,
    cliHelpEnv: unique(matches(help, /^\s+((?:TEHARNESS|TECI)_[A-Z_]+)\s+/gm)),
    tuiFlags: unique(matches(tui, /\b(?:argVal|hasFlag)\('(--[\w-]+)'/g)),
  };
}

function guiInventory(html, js, modules) {
  const controls = html.replace(/<!--[\s\S]*?-->/g, '') + '\n' + js + '\n' + modules;
  const ids = unique([
    ...matches(controls, /(?<![\w-])id=["']([\w-]+)["']/g),
    ...matches(controls, /\.id\s*=\s*['"]([\w-]+)['"]/g),
  ]);
  const refs = unique([
    ...matches(js, /\bgetElementById\(\s*['"]([\w-]+)['"]/g),
    ...matches(js, /(?:\$|querySelector(?:All)?)\(\s*['"]#([\w-]+)(?=['" .:#\[])/g),
  ]);
  const keys = block(js, "window.addEventListener('keydown',", '\nasync function boot');
  const keyModifiers = /\be\.(?:metaKey|ctrlKey|altKey|shiftKey)\b/;
  // The Alt-shortcut gate is named by its modifier terms only, and k may be const or let: an added guard such as an
  // IME `!e.isComposing` check does not change which keys are bound, so it must not read as every Alt shortcut removed.
  const alt = (keys.match(/if \(([^\n]+)\) \{\s*(?:const|let|var) k = e\.key\.toLowerCase\(\)/)?.[1] || '')
    .split(/\s*&&\s*/).filter(term => keyModifiers.test(term)).join(' && ');
  return {
    guiIds: ids,
    guiMissingIds: refs.filter(id => !ids.includes(id)),
    guiDataAttributes: unique([
      ...matches(controls, /\b(data-[\w-]+)=(?=["'])/g),
      ...matches(modules, /\.setAttribute\(\s*['"](data-[\w-]+)['"]/g),
    ]),
    guiButtonClasses: unique(matches(controls, /\belement\(\s*'button',\s*'([\w-]+)'/g)),
    guiDataValues: unique([
      ...matches(controls, /\b(data-(?:action|view|mode|exec-mode|set-exec|custom-tab|tl-filter|tx-preset)=["'][\w-]+)["']/g)
        .map(value => value.replace(/["']/, '')),
      ...matches(js, /\.dataset\.action\s*=\s*['"]([\w-]+)['"]/g).map(value => `data-action=${value}`),
    ]),
    guiSlashCommands: unique(matches(block(js, 'function getSlashCommands()', '\nfunction closeSlashPopover'), /\bcmd: '(\/[^']+)'/g)),
    guiSlashDispatch: unique(matches(js, /\bcmdName === '(\/[^']+)'/g)),
    guiPalette: unique(matches(block(js, 'function openPalette()', 'let filtered = commands;'), /\{ label: (?:'([^']+)'|`([^`]+)`)/g, 0)
      .map(label => label.replace(/^\{ label: ['`]|['`]$/g, '').split('${')[0].trim())),
    guiKeys: unique([
      ...matches(keys, /^\s*if \((.*?\be\.key(?:\.toLowerCase\(\))? === ['"].*?['"].*)\) \{/gm)
        .map(condition => condition.replace(/\s*&& !isEditableTarget\(e\.target\)/, '').replace(/\s*&& !e\.isComposing\b/g, '')),
      ...matches(keys, /\bk === '([^']+)'/g).map(key => `${keyModifiers.test(alt) ? alt : '(no modifiers)'}: ${key}`),
    ]),
  };
}

function keyBindings(keys) {
  const inputComparison = /\b(?:name|str|key\.sequence) === '(?:\\.|[^'\\])*'/;
  const bindings = [];
  for (const [, condition] of keys.matchAll(/\b(?:if|(?:const|let) \w+ = )\s*([^\n{}]+)/g)) {
    if (!inputComparison.test(condition) && !condition.includes('.includes(name || str)')) continue;
    const inputs = matches(condition, /\b(?:name|str|key\.sequence) === '(?:\\.|[^'\\])*'|!?\bkey\.(?:ctrl|meta|shift)\b|\['1'[^\]]*\]\.includes\(name \|\| str\)/g, 0);
    if (inputs.length) bindings.push([...new Set(inputs)].join(', '));
  }
  return unique(bindings);
}

function tuiInventory(tui) {
  const slash = block(tui, 'const SLASH_COMMANDS = [', '\n];');
  const dispatch = block(tui, 'async function handleSlashCommand(raw)', '\n}\n');
  const keys = block(tui, 'function handleKey(str, key = {})', '\n}\n');
  const modal = block(keys, '\n  if (ui.modal) {', '\n  }');
  const modalKeys = [];
  for (const [, name, editing, body] of modal.matchAll(/^ {4}if \(ui\.modal === '([^']+)'( && ui\.apiKeyEditing)?\) \{([\s\S]*?)^ {4}\}/gm)) {
    const scope = editing ? `${name} key entry` : name;
    for (const binding of keyBindings(body)) modalKeys.push(`${scope}: ${binding}`);
  }
  return {
    tuiSlashCommands: unique(matches(slash, /\bcmd: '(\/[^']+)'/g)),
    tuiSlashDispatch: unique(matches(dispatch, /\bcmd === '(\/[^']+)'/g)),
    tuiKeys: keyBindings(keys),
    tuiGlobalKeys: keyBindings(keys.replace(modal, '')),
    tuiModalKeys: unique(modalKeys),
  };
}

export function inspectSources(root, help) {
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const bin = code(read('bin/teharness.mjs'));
  const server = code(read('server/teharness-server.mjs'));
  const js = code(read('web/app.js'));
  const tui = code(read('tui/teharness-tui.mjs'));
  const stream = code(read('web/state-stream.js'));
  const lib = fs.readdirSync(path.join(root, 'server/lib')).filter(file => file.endsWith('.mjs'));
  const cli = cliInventory(bin, tui, help);
  const modules = ['web/away.js', 'web/needs-view.js', 'web/vault.js']
    .filter(file => fs.existsSync(path.join(root, file))).map(file => code(read(file))).join('\n');
  const gui = guiInventory(read('web/index.html'), js, modules);
  const terminal = tuiInventory(tui);
  const routes = routesFrom(server);
  const routeKey = route => route.replace(/:\w+/g, ':id');
  const known = new Set(routes.map(routeKey));
  const errors = [];
  const warnings = [];
  for (const [client, source] of Object.entries({ CLI: bin, GUI: js, TUI: tui })) {
    for (const route of requestRoutes(source)) {
      if (!known.has(routeKey(route))) errors.push(`${client} requests missing server route ${route}`);
    }
  }
  for (const cmd of terminal.tuiSlashCommands) {
    if (!terminal.tuiSlashDispatch.includes(cmd)) errors.push(`TUI command ${cmd} has no dispatch branch`);
  }
  const envReaders = [bin, server, tui, ...lib.map(file => code(read(`server/lib/${file}`)))].join('\n');
  for (const name of cli.cliHelpEnv) {
    if (!new RegExp(`\\b(?:process\\.env|env)\\.${name}\\b`).test(envReaders)) errors.push(`CLI help advertises unread environment setting ${name}`);
  }
  const unlisted = cli.cliParserFlags.filter(flag => !cli.cliHelpFlags.includes(flag));
  if (unlisted.length) warnings.push(`CLI parser flags absent from help: ${unlisted.join(', ')}`);
  if (gui.guiMissingIds.includes('btn-broadcast-mode')) {
    warnings.push('Known GUI Broadcast gap: #btn-broadcast-mode, /broadcast, palette entry and Alt+B were absent at baseline.');
  }
  for (const id of gui.guiMissingIds.filter(id => id !== 'btn-broadcast-mode')) errors.push(`GUI references missing id #${id}`);
  if (!js.includes("openStateStream('/api/events'") || !stream.includes('patch=1') || !tui.includes('/api/events?patch=1')) {
    errors.push('GUI and TUI must opt in to state patches');
  }
  const app = block(bin, 'async function runApp(', '\nasync function runTui');
  for (const flag of ['--live', '--teci-api', '--api-url', '--llm-url']) {
    if (!app.includes(`args.push('${flag}'`)) errors.push(`app no longer forwards ${flag} to serve`);
  }
  delete gui.guiMissingIds;
  return { inventory: { routes, ...cli, ...gui, ...terminal }, errors, warnings };
}
