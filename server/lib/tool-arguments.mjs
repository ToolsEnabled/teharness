// Some model servers write every value of a tool call as text: "line":"3" where the tool asks for an integer. A value
// is put into the type that the tool's schema asks for, when its text can mean nothing else. A field that may be text,
// or that does not say its type, stays as it is, and so does text that does not fit: the tool then says what is wrong.
// The other way round too: a file whose content is JSON can arrive as an object. A field that can only be text gets text.
// TESolo holds the same rules in `tesolo_context.py`; both are checked against `tests/fixtures/tool-arguments.json`.

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const MAX_DEPTH = 8;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The types that a schema allows, or null when it does not say. */
function typesOf(schema) {
  if (!isObject(schema)) return null;
  if (schema.type !== undefined) return [schema.type].flat();
  const ways = schema.anyOf || schema.oneOf;
  if (!Array.isArray(ways) || !ways.length) return null;
  const types = ways.map(typesOf);
  return types.includes(null) ? null : types.flat();
}

function fromText(text, types) {
  const said = text.trim();
  if (types.includes('boolean') && (said === 'true' || said === 'false')) return said === 'true';
  if (types.includes('null') && said === 'null') return null;
  if ((types.includes('integer') || types.includes('number')) && NUMBER.test(said)) {
    const number = Number(said);
    if (Number.isSafeInteger(number) || (types.includes('number') && Number.isFinite(number) && !/^-?\d+$/.test(said))) return number;
  }
  if ((types.includes('object') && said.startsWith('{')) || (types.includes('array') && said.startsWith('['))) {
    try { return JSON.parse(said); } catch {}
  }
  return text;
}

/** What a field that can only be text gets when the model server read its text as JSON: the text again. */
function toText(value, types) {
  if (!types || !types.includes('string') || value === null || value === undefined) return value;
  const kind = Array.isArray(value) ? 'array' : typeof value;
  if (types.includes(kind) || (kind === 'number' && types.includes('integer'))) return value;
  return kind === 'object' || kind === 'array' ? JSON.stringify(value) : String(value);
}

export function argumentsBySchema(value, schema, depth = 0) {
  if (!isObject(schema) || depth > MAX_DEPTH) return value;
  const types = typesOf(schema);
  const typed = typeof value === 'string' && types && !types.includes('string') ? fromText(value, types) : toText(value, types);
  if (Array.isArray(typed)) return isObject(schema.items) ? typed.map((item) => argumentsBySchema(item, schema.items, depth + 1)) : typed;
  if (!isObject(typed) || !isObject(schema.properties)) return typed;
  return Object.fromEntries(Object.entries(typed).map(([key, item]) => [key,
    Object.hasOwn(schema.properties, key) ? argumentsBySchema(item, schema.properties[key], depth + 1) : item]));
}
