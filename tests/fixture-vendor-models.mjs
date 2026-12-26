// Stand-ins for the vendors' programs: `claude`, `codex`, `grok` and `agy` as far as TEHarness asks them for models.
// Each one reads what it offers from offer.json beside it, so a test can let a vendor add or drop a model, hang,
// print nonsense or end with an error. They start no turn and use no network.
import fs from 'node:fs';
import path from 'node:path';

const PROGRAM = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const vendor = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9'); process.exit(0); }
const asks = { claude: 'stream-json', codex: 'app-server', grok: 'models', agy: 'models' }[vendor];
if (!args.includes(asks)) process.exit(2);
const home = process.env.HOME;
const folder = { claude: process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), codex: process.env.CODEX_HOME || path.join(home, '.codex'),
  grok: process.env.GROK_HOME || path.join(home, '.grok'), agy: home }[vendor];
fs.appendFileSync(path.join(__dirname, 'asked.log'), vendor + ' ' + folder + '\n');
const said = JSON.parse(fs.readFileSync(path.join(__dirname, 'offer.json'), 'utf8'))[vendor];
const own = said.accounts && Object.entries(said.accounts).find(([name]) => folder.includes(name));
const { how = 'answers', models = [] } = own ? own[1] : said;
const keep = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
const line = (value) => process.stdout.write(JSON.stringify(value) + '\n');
if (how === 'crashes') process.exit(1);
if (how === 'hangs') setInterval(() => {}, 1000);
else if (how === 'nonsense') {
  if (vendor === 'agy') console.log('Please sign in first.\nhttps://example.test/verify\tnot a model');
  else if (vendor === 'grok') { keep(path.join(folder, 'models_cache.json'), { fetched_at: new Date().toISOString(), models: 'none' }); console.log('?'); }
  else if (vendor === 'codex') keep(path.join(folder, 'models_cache.json'), { fetched_at: new Date().toISOString(), models: [{ slug: 7 }, null] });
  else keep(path.join(folder, 'cache', 'model-catalog', 'seat-cc.json'), ['nothing']);
  if (vendor === 'claude' || vendor === 'codex') process.stdin.on('data', () => { console.log('{"half": '); line(['nonsense']); line({ id: 1, result: {} }); line({ id: 2, result: { data: [{ model: 7 }, 'x'] } });
    line({ type: 'control_response', response: { response: { models: [{ value: '../../etc' }] } } }); });
} else if (vendor === 'agy') {
  for (const [id, name, efforts] of models) {
    if (efforts.length) for (const level of efforts) console.log(id + '-' + level + '\t' + name + ' (' + level + ')');
    else console.log(id + '\t' + name);
  }
} else if (vendor === 'grok') {
  keep(path.join(folder, 'models_cache.json'), { fetched_at: new Date().toISOString(), models: Object.fromEntries(models.map(([id, name, efforts]) =>
    [id, { info: { name, context_window: 256000, reasoning_efforts: efforts.map((value) => ({ value, default: value === 'low' })) } }])) });
  for (const [id] of models) console.log(id);
} else {
  let text = '';
  process.stdin.on('data', (chunk) => {
    text += chunk;
    const lines = text.split('\n');
    text = lines.pop();
    for (const raw of lines) {
      const message = JSON.parse(raw);
      if (vendor === 'claude' && message.request?.subtype === 'initialize') {
        keep(path.join(folder, 'cache', 'model-catalog', 'seat-cc.json'), { fetchedAt: Date.now(), catalog: { surface: 'cc', config: { models: models.map(([id, name, efforts]) =>
          ({ id, name, runtime: { effort_levels: efforts, default_effort: 'medium', max_input_tokens: 200000 } })) } } });
        line({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { models: models.map(([id, name, efforts]) =>
          ({ value: id, resolvedModel: id, displayName: name, supportsEffort: efforts.length > 0, supportedEffortLevels: efforts })) } } });
      }
      if (vendor === 'codex' && message.id !== undefined) {
        if (message.method === 'initialize') line({ id: message.id, result: {} });
        else {
          keep(path.join(folder, 'models_cache.json'), { fetched_at: new Date().toISOString(), models: models.map(([slug, display_name, efforts]) =>
            ({ slug, display_name, visibility: 'list', supported_reasoning_levels: efforts.map((effort) => ({ effort })), default_reasoning_level: 'medium', context_window: 400000 })) });
          line({ id: message.id, result: { data: models.map(([model, displayName, efforts]) =>
            ({ model, displayName, supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })) })), nextCursor: null } });
        }
      }
    }
  });
}
`;

/** Installs the stand-ins into `dir`. offer(vendor, value) changes what one of them says from now on. */
export function vendorPrograms(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const said = {};
  const program = (name) => path.join(dir, name);
  const write = () => {
    fs.writeFileSync(program('offer.tmp'), JSON.stringify(said));
    fs.renameSync(program('offer.tmp'), program('offer.json'));
  };
  for (const name of ['claude', 'codex', 'grok', 'agy']) {
    said[name] = { how: 'answers', models: [] };
    fs.writeFileSync(program(name), `#!${process.execPath}\n${PROGRAM}`, { mode: 0o755 });
  }
  write();
  let updates = 0;
  return {
    dir,
    program: (vendor) => program(vendor === 'antigravity' ? 'agy' : vendor),
    offer(vendor, value) {
      said[vendor === 'antigravity' ? 'agy' : vendor] = Array.isArray(value) ? { how: 'answers', models: value } : value;
      write();
    },
    /** What an update of the vendor's program looks like from outside: a new file under the same name. */
    update(vendor) {
      updates += 1;
      const name = this.program(vendor);
      fs.writeFileSync(`${name}.new`, `#!${process.execPath}\n// update ${updates}\n${PROGRAM}`, { mode: 0o755 });
      fs.renameSync(`${name}.new`, name);
    },
    asked: () => { try { return fs.readFileSync(program('asked.log'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } },
  };
}
