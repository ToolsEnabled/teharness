// state-diff.mjs — what changed between two plain JSON values, for the hub's `patch` pushes.
//
// diffState(a, b) returns undefined when a and b are equal, otherwise one of:
//   { $v: value }            replace with value
//   { $o: {key: diff}, $x }  object: changed keys, and removed keys in $x
//   { $a: [ids], $c: {id: diff} }   array whose items all have a unique string id: new id order,
//                                   changed or new items
//   { $i: {index: diff}, $n }       any other array: changed positions and the new length
// Windows apply it with applyStateDiff in web/state-stream.js (and applyPatch exported here).
// Both sides operate on plain JSON values.
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function itemIds(arr) {
  const seen = new Set();
  for (const el of arr) {
    if (!isObj(el) || typeof el.id !== 'string' || el.id === '__proto__' || seen.has(el.id)) return null;
    seen.add(el.id);
  }
  return arr.map((el) => el.id);
}

function clonePlain(v) {
  if (v === null || typeof v !== 'object') return v;
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}

export function diffState(a, b) {
  if (a === b) return undefined;
  if (isObj(a) && isObj(b)) {
    const o = {};
    let changed = false;
    for (const k of Object.keys(b)) {
      if (b[k] === undefined) continue;
      if (k === '__proto__') return { $v: b };
      const prevVal = own(a, k) ? a[k] : undefined;
      const d = diffState(prevVal, b[k]);
      if (d !== undefined) { o[k] = d; changed = true; }
    }
    const x = Object.keys(a).filter((k) => a[k] !== undefined && (!own(b, k) || b[k] === undefined));
    if (!changed && x.length === 0) return undefined;
    return x.length ? { $o: o, $x: x } : { $o: o };
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const ia = itemIds(a);
    const ib = ia && itemIds(b);
    if (ia && ib) {
      const prevById = new Map(a.map((el) => [el.id, el]));
      const c = {};
      let changed = ia.length !== ib.length || ib.some((id, i) => id !== ia[i]);
      for (const el of b) {
        const prev = prevById.get(el.id);
        const d = prev === undefined ? { $v: el } : diffState(prev, el);
        if (d !== undefined) { c[el.id] = d; changed = true; }
      }
      return changed ? { $a: ib, $c: c } : undefined;
    }
    const c = {};
    let changed = a.length !== b.length;
    for (let i = 0; i < b.length; i += 1) {
      const nextVal = b[i] === undefined ? null : b[i];
      const prevVal = i < a.length ? (a[i] === undefined ? null : a[i]) : undefined;
      const d = i < a.length ? diffState(prevVal, nextVal) : { $v: nextVal };
      if (d !== undefined) { c[i] = d; changed = true; }
    }
    return changed ? { $i: c, $n: b.length } : undefined;
  }
  return { $v: b === undefined ? null : b };
}

export function applyPatch(base, patch) {
  if (!isObj(patch)) return base;
  if (own(patch, '$v')) return clonePlain(patch.$v);
  if (isObj(patch.$o)) {
    const out = isObj(base) ? { ...base } : {};
    for (const k of Object.keys(patch.$o)) {
      if (k === '__proto__') continue;
      out[k] = applyPatch(own(out, k) ? out[k] : undefined, patch.$o[k]);
    }
    for (const k of Array.isArray(patch.$x) ? patch.$x : []) {
      if (k === '__proto__') continue;
      delete out[k];
    }
    return out;
  }
  if (Array.isArray(patch.$a)) {
    const prev = new Map((Array.isArray(base) ? base : []).filter(isObj).map((el) => [el.id, el]));
    const changes = isObj(patch.$c) ? patch.$c : {};
    return patch.$a.map((id) => (own(changes, id) ? applyPatch(prev.get(id), changes[id]) : prev.get(id)));
  }
  if (isObj(patch.$i)) {
    const n = Number(patch.$n) || 0;
    const out = (Array.isArray(base) ? base : []).slice(0, n);
    while (out.length < n) out.push(null);
    for (const k of Object.keys(patch.$i)) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && i < n) out[i] = applyPatch(out[i], patch.$i[k]);
    }
    return out;
  }
  return base;
}

export const applyStateDiff = applyPatch;
