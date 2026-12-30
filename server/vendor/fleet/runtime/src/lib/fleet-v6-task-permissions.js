'use strict';

// A task may narrow the contract role for one work item. It cannot grant a
// capability the contract root does not already allow. Custom roles remain
// the durable ceiling (rootRole / allowedRoles). Native CLI flags stick for
// the life of a running session; the ceiling binds the first item, every
// descendant, and the next start or resume.
const ROLE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LEVELS = Object.freeze([1, 2, 3, 4]);
const TASK_TOOLS = Object.freeze(['shell', 'web']);

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

function shippedCeiling(roleId) {
  const definition = require('./agent-roles').roleDefinition(roleId);
  if (!definition) return null;
  return ceilingFrom(definition);
}

function ceilingFrom(definition) {
  if (!definition || typeof definition.id !== 'string') return null;
  const maxLevel = definition.maxLevel === undefined || definition.maxLevel === null ? null : definition.maxLevel;
  return {
    id: definition.id,
    maxLevel,
    removeNativeTools: Array.isArray(definition.removeNativeTools) ? [...definition.removeNativeTools] : []
  };
}

function permissionProblems(permissions) {
  if (permissions === undefined) return [];
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions))
    return ['permissions must be {role?, removeNativeTools?, maxLevel?}.'];
  const keys = Object.keys(permissions);
  if (!keys.length || keys.some(key => !['role', 'removeNativeTools', 'maxLevel'].includes(key)))
    return ['permissions may name only role, removeNativeTools and maxLevel, and must name at least one.'];
  const problems = [];
  if (permissions.role !== undefined && (typeof permissions.role !== 'string' || !ROLE_ID.test(permissions.role)))
    problems.push('permissions.role must be a role id.');
  const tools = permissions.removeNativeTools;
  if (tools !== undefined && !(Array.isArray(tools) && tools.length >= 1 && tools.length <= TASK_TOOLS.length
      && new Set(tools).size === tools.length && tools.every(item => TASK_TOOLS.includes(item))))
    problems.push('permissions.removeNativeTools may only name shell or web, without duplicates.');
  if (permissions.maxLevel !== undefined && !LEVELS.includes(permissions.maxLevel))
    problems.push('permissions.maxLevel must be 1, 2, 3 or 4.');
  return problems;
}

function compilePermissions(permissions) {
  if (!permissions || permissionProblems(permissions).length) return undefined;
  return {
    ...(permissions.role !== undefined ? { role: permissions.role } : {}),
    ...(permissions.removeNativeTools !== undefined ? { removeNativeTools: [...permissions.removeNativeTools] } : {}),
    ...(permissions.maxLevel !== undefined ? { maxLevel: permissions.maxLevel } : {})
  };
}

function contractContext(contract, lookup) {
  const rootRole = contract?.role ?? contract?.workforce?.rootRole ?? (Array.isArray(contract?.roles) ? contract.roles[0] : undefined) ?? 'worker';
  const allowedRoles = Array.isArray(contract?.workforce?.allowedRoles) ? [...contract.workforce.allowedRoles] : null;
  return { rootRole, allowedRoles, lookup: lookup || shippedCeiling };
}

function readCeiling(roleId, lookup) {
  if (typeof roleId !== 'string' || !ROLE_ID.test(roleId))
    refuse('FLEET_V6_TASK_ROLE_UNKNOWN', `Role "${roleId}" is not a role id.`);
  let ceiling;
  try { ceiling = lookup(roleId); }
  catch (error) {
    if (error && error.code === 'FLEET_V6_TASK_ROLE_UNKNOWN') throw error;
    refuse('FLEET_V6_TASK_ROLE_UNKNOWN', `Role "${roleId}" could not be read.`);
  }
  if (!ceiling || typeof ceiling !== 'object')
    refuse('FLEET_V6_TASK_ROLE_UNKNOWN', `Role "${roleId}" is not in the role library.`);
  const maxLevel = ceiling.maxLevel === undefined || ceiling.maxLevel === null ? null : ceiling.maxLevel;
  if (maxLevel !== null && !LEVELS.includes(maxLevel))
    refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', `Role "${roleId}" has a maxLevel Fleet cannot use.`);
  const listed = ceiling.removeNativeTools || [];
  if (!Array.isArray(listed) || listed.some(item => !['shell', 'web', 'subagents'].includes(item)))
    refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', `Role "${roleId}" has removals Fleet cannot use.`);
  return { role: roleId, maxLevel, removeNativeTools: TASK_TOOLS.filter(item => listed.includes(item)) };
}

function wider(candidate, root) {
  if (root.removeNativeTools.some(tool => !candidate.removeNativeTools.includes(tool))) return true;
  if (root.maxLevel === null) return false;
  return candidate.maxLevel === null || candidate.maxLevel > root.maxLevel;
}

function resolveTaskPermissions(permissions, context) {
  const problems = permissionProblems(permissions);
  if (problems.length) refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', problems[0]);
  if (!context || typeof context.lookup !== 'function')
    refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', 'Task permissions need a role lookup.');
  const root = readCeiling(context.rootRole || 'worker', context.lookup);
  let base = root;
  if (permissions.role !== undefined) {
    if (Array.isArray(context.allowedRoles) && !context.allowedRoles.includes(permissions.role))
      refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', `Role "${permissions.role}" is outside the contract workforce allowlist.`);
    const named = readCeiling(permissions.role, context.lookup);
    if (wider(named, root))
      refuse('FLEET_V6_TASK_PERMISSIONS_WIDEN', `Role "${permissions.role}" is wider than the contract root role "${root.role}".`);
    base = named;
  }
  let removeNativeTools = base.removeNativeTools;
  if (permissions.removeNativeTools !== undefined) {
    for (const tool of base.removeNativeTools) {
      if (!permissions.removeNativeTools.includes(tool))
        refuse('FLEET_V6_TASK_PERMISSIONS_WIDEN', `Task permissions drop the ${tool} removal.`);
    }
    removeNativeTools = TASK_TOOLS.filter(item => permissions.removeNativeTools.includes(item));
  }
  let maxLevel = base.maxLevel;
  if (permissions.maxLevel !== undefined) {
    if (base.maxLevel !== null && permissions.maxLevel > base.maxLevel)
      refuse('FLEET_V6_TASK_PERMISSIONS_WIDEN', `Task maxLevel ${permissions.maxLevel} is above the role maximum ${base.maxLevel}.`);
    maxLevel = permissions.maxLevel;
  }
  return { role: base.role, removeNativeTools, ...(maxLevel === null ? {} : { maxLevel }) };
}

function defineWorkerRole(store, input) {
  if (!store || typeof store.getRole !== 'function' || typeof store.createCustomRole !== 'function')
    refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', 'defineWorkerRole needs the custom-role store.');
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.id !== 'string')
    refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', 'A worker role needs an id.');
  const baseId = input.baseDefaultRole || 'worker';
  const base = store.getRole(baseId);
  if (!base) refuse('FLEET_V6_TASK_ROLE_UNKNOWN', `Base role "${baseId}" is not in the role library.`);
  if (input.maxLevel !== undefined) {
    if (!LEVELS.includes(input.maxLevel)) refuse('FLEET_V6_TASK_PERMISSIONS_REFUSED', 'maxLevel must be 1, 2, 3 or 4.');
    // A shipped default such as observer keeps its maximum on the role
    // definition even when the stored record omits the field.
    const shippedMax = require('./agent-roles').roleDefinition(base.baseDefaultRole || base.id)?.maxLevel;
    const baseMax = LEVELS.includes(base.maxLevel) ? base.maxLevel : (LEVELS.includes(shippedMax) ? shippedMax : null);
    if (baseMax !== null && input.maxLevel > baseMax)
      refuse('FLEET_V6_ROLE_WIDEN', `maxLevel ${input.maxLevel} is above ${baseId}'s maximum ${baseMax}.`);
  }
  const rules = input.rules || {
    owns: `Runs as ${input.id} inside the contract role ceiling.`,
    mustNot: 'Do not widen the role ceiling or take work the contract did not assign.',
    handoff: 'Return the task result to the lead through Fleet.'
  };
  return store.createCustomRole({
    id: input.id,
    baseDefaultRole: baseId,
    rules,
    ...(input.maxLevel === undefined ? {} : { maxLevel: input.maxLevel }),
    ...(input.removeNativeTools === undefined ? {} : { removeNativeTools: input.removeNativeTools })
  });
}

function lookupFromStore(store) {
  return roleId => {
    const definition = store.getRole(roleId);
    return definition ? ceilingFrom(definition) : null;
  };
}

function descendantWorkforce({ request, caller, nodes, rootRequest = false, lookup } = {}) {
  const membership = require('./fleet-v5-workforce').inherit({ request, caller, nodes, rootRequest });
  if (!membership) return null;
  const admitted = request?.role || 'worker';
  const resolve = lookup || shippedCeiling;
  const child = readCeiling(admitted, resolve);
  const root = readCeiling(membership.rootRole, resolve);
  if (wider(child, root))
    refuse('FLEET_V6_TASK_PERMISSIONS_WIDEN', `Descendant role "${admitted}" is wider than the contract root role "${membership.rootRole}".`);
  return membership;
}

// Read an installed role only when its file is already a real file. A missing
// installation uses the shipped ceiling. This never creates role memory.
function lookupRole(roleId, env = process.env) {
  const fs = require('node:fs');
  let files;
  try { files = require('./installed-role-memory').installedRoleMemoryFiles({ env }); }
  catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('SERVICE_')) return shippedCeiling(roleId);
    throw error;
  }
  const present = [];
  for (const file of files) {
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) {
      if (error && error.code === 'ENOENT') continue;
      refuse('FLEET_V6_TASK_ROLE_UNKNOWN', 'Installed role memory could not be inspected.');
    }
    if (stat.isSymbolicLink() || !stat.isFile())
      refuse('FLEET_V6_TASK_ROLE_UNKNOWN', 'Installed role memory is not an ordinary file.');
    present.push(file);
  }
  if (!present.length) return shippedCeiling(roleId);
  let selected;
  try { selected = require('./installed-role-memory').selectInstalledRoleMemoryFile(files); }
  catch (error) {
    refuse('FLEET_V6_TASK_ROLE_UNKNOWN', error && error.message ? error.message : 'Installed role memory could not be selected.');
  }
  if (!present.includes(selected.file)) return shippedCeiling(roleId);
  try {
    const memory = require('./durable-memory-file').createDurableMemoryFile({ file: selected.file, env });
    const store = require('./custom-role-store').createCustomRoleStore({ stateStore: memory });
    const definition = store.getRole(roleId);
    return definition ? ceilingFrom(definition) : null;
  } catch (error) {
    refuse('FLEET_V6_TASK_ROLE_UNKNOWN', 'Installed role memory could not be read.');
  }
}

module.exports = {
  permissionProblems, compilePermissions, contractContext, resolveTaskPermissions,
  defineWorkerRole, descendantWorkforce, shippedCeiling, lookupFromStore, lookupRole, ceilingFrom
};
