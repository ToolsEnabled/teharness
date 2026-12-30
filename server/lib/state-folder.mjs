// The folder in which this installation keeps its state. On its own, so a program can ask without loading the hub.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedStateDirectory } from './state-migration.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function resolveHarnessStateDir() {
  return installedStateDirectory(ROOT_DIR);
}
