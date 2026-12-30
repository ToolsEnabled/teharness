import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { screenError } from './errors.mjs';

const pixel = { type: 'integer' };
const point = { x: pixel, y: pixel };
const button = { type: 'string', enum: ['left', 'middle', 'right'] };
const key = { type: 'string' };
const seconds = { type: 'number' };
const integer = { type: 'integer' };

function tool(action, description, properties, required = []) {
  return {
    name: 'screen_noca_' + action,
    description: 'NVIDIA NOCA. ' + description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: {
      title: 'NOCA ' + action.replaceAll('_', ' '),
      readOnlyHint: action === 'screenshot',
      destructiveHint: action !== 'screenshot',
    },
  };
}

export const NOCA_TOOLS = [
  tool('screenshot', 'Capture the desktop as a PNG. The file has full desktop resolution. Divide preview coordinates by the returned scale to get desktop pixels.', { maxSide: integer }),
  tool('move_pointer', 'Move to a desktop pixel, optionally over a duration in seconds.', { ...point, duration_seconds: seconds }, ['x', 'y']),
  tool('click', 'Click a desktop pixel. Use count 2 for a double click.', { ...point, button, count: integer, interval_seconds: seconds }, ['x', 'y']),
  tool('drag', 'Drag between two desktop pixels.', {
    start_x: pixel, start_y: pixel, end_x: pixel, end_y: pixel, button, duration_seconds: seconds, steps: integer,
  }, ['start_x', 'start_y', 'end_x', 'end_y']),
  tool('scroll', 'Scroll at a desktop pixel. Positive delta_y scrolls up and positive delta_x scrolls right.',
    { ...point, delta_x: integer, delta_y: integer }, ['x', 'y']),
  tool('type_text', 'Type at the current caret.', { text: { type: 'string' }, interval_seconds: seconds }, ['text']),
  tool('press_key', 'Press and release a key such as Return.', { key, presses: integer, interval_seconds: seconds }, ['key']),
  tool('hotkey', 'Press a key combination, for example ["ctrl","c"].', { keys: { type: 'array', items: key } }, ['keys']),
  tool('hold_key', 'Hold a key for the given duration in seconds, then release it.', { key, duration_seconds: seconds }, ['key', 'duration_seconds']),
];

const script = fileURLToPath(new URL('./noca-tools.py', import.meta.url));

export async function callNoca(name, args) {
  const roots = [process.env.XDG_DATA_HOME, path.join(os.homedir(), '.local/share'), path.join(os.userInfo().homedir, '.local/share')];
  const runtimes = roots.filter(Boolean).map(root => path.join(root, 'teharness/screen-control/noca-ccf20b8/bin/python'));
  const python = runtimes.find(existsSync) || runtimes[0];
  const env = { ...process.env, DISPLAY: process.env.TE_SCREEN_DISPLAY || process.env.DISPLAY || ':0' };
  const child = spawn(python, ['-I', '-B', script, name.slice('screen_noca_'.length)], {
    env, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const output = await new Promise((resolve, reject) => {
    let raw = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { raw += chunk; });
    child.on('error', () => reject(screenError('TOOL_MISSING', 'The NVIDIA NOCA Python runtime is unavailable.')));
    child.stdin.on('error', reject);
    child.once('close', code => {
      if (code !== 0) return reject(screenError('SCREEN_COMMAND_FAILED', 'The NVIDIA NOCA controller exited.'));
      try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(args));
  });
  if (output.error) throw screenError('SCREEN_COMMAND_FAILED', output.error);
  const { png, ...info } = output;
  const content = [{ type: 'text', text: JSON.stringify(info) }];
  if (png) content.push({ type: 'image', mimeType: 'image/png', data: png });
  return { content, isError: false };
}
