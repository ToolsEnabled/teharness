'use strict';

// A sealed TEHarness release is named by the hash of its bytes (MANIFEST.sha256). A worker that edits one in place makes
// the release id lie and puts unqualified code into the running product, so no worker workspace may be a registered
// release or a folder inside one. The registered releases of an instance are the entries of <instance>/releases; an
// entry is usually a link to a release kept elsewhere, so each entry's physical location is protected as well.
const fs = require('node:fs');
const path = require('node:path');

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// The instance that owns a Fleet state root: TEHarness keeps Fleet's state in <instance>/fleet and tells its services the
// instance root in TEAA_INSTANCE_ROOT. Neither present means this Fleet does not serve a TEHarness instance.
function releaseFolders({ stateRoot, env = {} } = {}) {
  const folders = new Set();
  const add = instance => {
    if (typeof instance === 'string' && path.isAbsolute(instance) && !instance.includes('\0')) folders.add(path.join(path.resolve(instance), 'releases'));
  };
  add(env.TEAA_INSTANCE_ROOT);
  if (typeof stateRoot === 'string' && path.isAbsolute(stateRoot) && path.basename(path.resolve(stateRoot)) === 'fleet') add(path.dirname(path.resolve(stateRoot)));
  return [...folders];
}

function protectedRoots(options) {
  const roots = new Set();
  for (const folder of releaseFolders(options)) {
    let physical;
    try { physical = fs.realpathSync(folder); if (!fs.statSync(physical).isDirectory()) continue; } catch { continue; }
    roots.add(physical);
    let names;
    // A releases folder that exists but cannot be listed leaves its own location protected; its linked releases
    // could not be checked, and the caller refuses nothing it cannot name.
    try { names = fs.readdirSync(physical); } catch { continue; }
    for (const name of names) {
      try {
        const target = fs.realpathSync(path.join(physical, name));
        if (fs.statSync(target).isDirectory()) roots.add(target);
      } catch { /* a dangling entry protects nothing */ }
    }
  }
  return [...roots];
}

// physical: an absolute, already resolved (realpath) folder. True when it is a registered release or lies inside one.
function insideSealedRelease(physical, options) {
  if (typeof physical !== 'string' || !path.isAbsolute(physical)) return false;
  return protectedRoots(options).some(root => inside(root, physical));
}

module.exports = { insideSealedRelease, protectedRoots, releaseFolders };
