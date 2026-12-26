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
  return pattern.replaceAll('\\/', '/').replace(/\(\[a-zA-Z0-9\.?_-]\+\)/g, () => `:${parameters[index++] || 'id'}`);
}

export function routesFrom(source) {
  source = code(source);
  const routes = [];
  for (const [, method, route] of source.matchAll(/req\.method\s*===\s*'([A-Z]+)'\s*&&\s*(?:pathname|p)\s*===\s*'(\/[^']+)'/g)) {
    routes.push(`${method} ${route}`);
  }
  for (const [, method, group] of source.matchAll(/req\.method\s*===\s*'([A-Z]+)'\s*&&\s*\(([^\n)]+)\)/g)) {
    for (const [, route] of group.matchAll(/(?:pathname|p)\s*===\s*'(\/[^']+)'/g)) {
      routes.push(`${method} ${route}`);
    }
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
  if (source.includes('sendPage(req, res, pathname)')) routes.push('GET /*', 'HEAD /*');   // the window's page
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

function keyBindings(keys) {
  const inputComparison = /\b(?:name|str|key\.sequence) === '(?:\\.|[^'\\])*'/;
  const bindings = [];
  for (const [, condition] of keys.matchAll(/\b(?:if|(?:const|let) \w+ = )\s*([^\n{}]+)/g)) {
    const tabRangeMatch = /\/\^\[1-[6-9]\]\$\/\.test\(name \|\| str\)/.test(condition);
    if (!inputComparison.test(condition) && !condition.includes('.includes(name || str)') && !tabRangeMatch) continue;
    const inputs = matches(condition, /\b(?:name|str|key\.sequence) === '(?:\\.|[^'\\])*'|!?\bkey\.(?:ctrl|meta|shift)\b|\['1'[^\]]*\]\.includes\(name \|\| str\)|\/\^\[1-[6-9]\]\$\/\.test\(name \|\| str\)/g, 0)
      .map((tok) => (/^\/\^\[1-[6-9]\]\$\/\.test\(name \|\| str\)$/.test(tok) ? "['1', '2', '3', '4', '5', '6'].includes(name || str)" : tok));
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
  const tui = code(read('tui/teharness-tui.mjs'));
  const lib = fs.readdirSync(path.join(root, 'server/lib')).filter(file => file.endsWith('.mjs'));
  const cli = cliInventory(bin, tui, help);
  const terminal = tuiInventory(tui);
  const instanceRoutes = server.includes("from './lib/instance-routes.mjs'") && server.includes('instanceRoutes.handle(req, res, url)')
    ? code(read('server/lib/instance-routes.mjs')) : '';
  const tesoloDockRoutes = server.includes("from './lib/tesolo-dock.mjs'") && server.includes('tesoloDockRoutes.handle(req, res, url)')
    ? code(read('server/lib/tesolo-dock.mjs')) : '';
  const routes = routesFrom(server + '\n' + instanceRoutes + '\n' + tesoloDockRoutes);
  const routeKey = route => route.replace(/:\w+/g, ':id');
  const known = new Set(routes.map(routeKey));
  const errors = [];
  const warnings = [];
  for (const [client, source] of Object.entries({ CLI: bin, TUI: tui })) {
    for (const route of requestRoutes(source)) {
      if (!known.has(routeKey(route))) errors.push(`${client} requests missing server route ${route}`);
    }
  }
  const dispatchLower = new Set(terminal.tuiSlashDispatch.map((c) => c.toLowerCase()));
  for (const cmd of terminal.tuiSlashCommands) {
    if (!dispatchLower.has(cmd.toLowerCase())) errors.push(`TUI command ${cmd} has no dispatch branch`);
  }
  const envReaders = [bin, server, tui, ...lib.map(file => code(read(`server/lib/${file}`)))].join('\n');
  for (const name of cli.cliHelpEnv) {
    if (!new RegExp(`\\b(?:process\\.env|env)\\.${name}\\b`).test(envReaders)) errors.push(`CLI help advertises unread environment setting ${name}`);
  }
  const unlisted = cli.cliParserFlags.filter(flag => !cli.cliHelpFlags.includes(flag));
  if (unlisted.length) warnings.push(`CLI parser flags absent from help: ${unlisted.join(', ')}`);
  if (!tui.includes('/api/events?patch=1')) errors.push('TUI must opt in to state patches');
  const app = block(bin, 'async function runApp(', '\nasync function runTui');
  for (const flag of ['--live', '--teci-api', '--api-url', '--llm-url']) {
    if (!new RegExp(`args\\.push\\([^\\n]*'${flag}'`).test(app)) errors.push(`app no longer forwards ${flag} to serve`);
  }
  return { inventory: { routes, ...cli, ...terminal }, errors, warnings };
}
