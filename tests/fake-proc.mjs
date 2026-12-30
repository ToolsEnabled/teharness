import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

export const bootId = '11111111-1111-4111-8111-111111111111';
export const memory = { availableKiB: 8 * 1024 ** 2, totalKiB: 16 * 1024 ** 2, load1m: '0.25' };
export const processes = new Map();
export const signals = [];

function isFakeProcPath(file) {
  return typeof file === 'string' && file.startsWith('/proc/')
    && file !== '/proc/self/fd' && !file.startsWith('/proc/self/fd/');
}

// Opt in only for cases that own synthetic process identities.
export function installFakeProc() {
  const readFile = fs.readFileSync;
  const readlink = fs.readlinkSync;
  const readdir = fs.readdirSync;
  const kill = process.kill;
  const missing = () => Object.assign(new Error('Fixture entry absent'), { code: 'ENOENT' });

  fs.readFileSync = (file, ...args) => {
    if (!isFakeProcPath(file)) return readFile(file, ...args);
    let value;
    if (file === '/proc/meminfo') value = `MemTotal: ${memory.totalKiB} kB\nMemAvailable: ${memory.availableKiB} kB\n`;
    else if (file === '/proc/loadavg') value = `${memory.load1m} 0.00 0.00 1/100 7\n`;
    else if (file === '/proc/sys/kernel/random/boot_id') value = bootId + '\n';
    else {
      const match = /^\/proc\/(\d+)\/(stat|task\/\d+\/children)$/.exec(file);
      const entry = match && processes.get(Number(match[1]));
      if (!entry) throw missing();
      if (match[2] === 'stat') {
        const fields = ['S', entry.parent, entry.group, entry.session, ...Array(15).fill(0), entry.startTime];
        fields[11] = entry.cpuTicks || 0;
        value = `${match[1]} (fake task)) ${fields.join(' ')}\n`;
      } else {
        value = [...processes].filter(([, process]) => process.parent === Number(match[1])).map(([pid]) => pid).join(' ');
      }
    }
    return args[0] === 'utf8' ? value : Buffer.from(value);
  };
  fs.readdirSync = (file, ...args) => {
    if (isFakeProcPath(file)) {
      const match = /^\/proc\/(\d+)\/task$/.exec(file);
      if (!match || !processes.has(Number(match[1]))) throw missing();
      return [match[1]];
    }
    return readdir(file, ...args);
  };
  fs.readlinkSync = (file, ...args) => {
    if (!isFakeProcPath(file)) return readlink(file, ...args);
    const match = /^\/proc\/(\d+)\/exe$/.exec(file);
    const entry = match && processes.get(Number(match[1]));
    if (!entry) throw missing();
    return entry.command;
  };
  process.kill = (pid, signal) => {
    signals.push([pid, signal]);
    for (const [id, item] of processes) {
      if (id === pid || item.group === -pid) processes.delete(id);
    }
    return true;
  };
  syncBuiltinESMExports();

  return () => {
    fs.readFileSync = readFile;
    fs.readlinkSync = readlink;
    fs.readdirSync = readdir;
    process.kill = kill;
    syncBuiltinESMExports();
  };
}
