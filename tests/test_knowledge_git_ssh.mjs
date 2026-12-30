// The bundled Knowledge server syncs over git+ssh. Its ssh options must override a weaker ~/.ssh/config entry.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'vendor', 'knowledge');

test('Knowledge git transport pins host keys and turns off forwarding', () => {
  const out = execFileSync('python3', ['-I', '-B', '-c', [
    'import importlib.util, json, os, sys',
    `spec = importlib.util.spec_from_file_location("k", ${JSON.stringify(path.join(DIR, 'knowledge.py'))})`,
    'src = open(spec.origin).read()',
    'start = src.index("GIT_SSH_COMMAND=")',
    'expr = src[start + len("GIT_SSH_COMMAND="):src.index(",\\n", start)]',
    'print(eval(expr))',
  ].join('\n')], { encoding: 'utf8' }).trim();
  for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes']) {
    assert.ok(out.split(/\s+/).includes(option), `missing -o ${option}: ${out}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'PACKAGE.json'), 'utf8'));
  const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR, 'knowledge.py'))).digest('hex');
  assert.equal(manifest.sha256['knowledge.py'], digest, 'vendored manifest matches the patched file');
});
