'use strict';

// The record as its entity's validator sees it, and the validated value as
// the op carries it — what the write path (src/commit.js) does with a
// definition the schema plugin handed it. The definitions themselves — the
// validators adapted, the sid field derived, the indexes read off a schema —
// are the plugin's (src/schema/define.js); the core only applies them. The
// core's side of the schema, so it lives with the schema: commit.js and
// database.js require it without the plugin, the lens with it. Requires
// shape.js, paths.js and argument-errors.js only: it ships to the browser.

const { deepEqual } = require('../shape.js');
const { valueAt, ancestorsOf } = require('../paths.js');
const { ArgumentError } = require('../argument-errors.js');

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// The sid `data` names under its entity's definition, and the data without it:
// a composite sid (`sid: { fields, separator }`) derived from the fields it
// names — every one present, a string, a number or a boolean, as text, none
// holding the separator (`a.b` + `c` and `a` + `b.c` would be one sid) — else
// the value of the sid field when the data carries a string there; null when
// the data names none (the sid is minted). A composite that cannot be derived
// is `{ sid: null, field, reason }` — `missing`, `kind` or `separator` — the
// caller's ALX_ERR_INVALID_SID (`sidReason` says why); a derived sid outside the sid
// class is the caller's too.
const namedSid = (def, data) => {
  const composite = def.sid ?? null;
  if (composite !== null) {
    const parts = [];
    for (let i = 0; i < composite.fields.length; i++) {
      const field = composite.fields[i];
      const value = data[field];
      if (value === undefined || value === null) return { sid: null, data, field, reason: 'missing' };
      const kind = typeof value;
      const isScalar = kind === 'string' || kind === 'number' || kind === 'boolean';
      if (!isScalar) return { sid: null, data, field, reason: 'kind' };
      const text = kind === 'string' ? value : `${value}`;
      if (text.includes(composite.separator)) return { sid: null, data, field, reason: 'separator' };
      parts.push(text);
    }
    return { sid: parts.join(composite.separator), data, field: null, reason: null };
  }
  const field = def.sidField;
  if (field === false || typeof data[field] !== 'string') return null;
  const rest = {};
  for (const key of Object.keys(data)) {
    if (key !== field) rest[key] = data[key];
  }
  return { sid: data[field], data: rest, field: null, reason: null };
};

/** Why a composite sid could not be derived (`namedSid` with `sid: null`), for the ALX_ERR_INVALID_SID's message. */
const sidReason = (named) => {
  if (named.reason === 'separator') return `${named.field} holds the sid's separator`;
  if (named.reason === 'kind') return `${named.field} must be a string, a number or a boolean for its sid`;
  return `needs ${named.field} for its sid (sid.fields)`;
};

// Under its sid field, without `$type` — the collection is the engine's, not
// the schema's. `sid` null (check() on a value without one) passes no sid.
const project = (def, sid, data) => {
  const projected = {};
  if (def.sidField !== false && sid !== null) projected[def.sidField] = sid;
  for (const key of Object.keys(data)) {
    if (key !== '$type') projected[key] = data[key];
  }
  return projected;
};

// Back: the sid field dropped, `$type` restored — whatever the validator
// stripped or renamed, a record never loses its collection. Taken as JSON:
// an op is JSON in the log and on the wire, so a value only JSON can carry
// (a Date from a decoder) is what the cache, the disk and the peers all see.
const unproject = (def, output, type) => {
  if (!isObject(output)) {
    throw new ArgumentError(`createDatabase({ schema }): entity ${def.name}: the validator must return an object`);
  }
  const plain = {};
  for (const key of Object.keys(output)) {
    if (key !== '$type' && key !== def.sidField) plain[key] = output[key];
  }
  const data = JSON.parse(JSON.stringify(plain));
  data.$type = type;
  return data;
};

// A `set` carries only the fields it names. Of the validated record keep the
// keys of the delta (in their validated form, read by path: the validator
// sees the paths composed) and the top-level keys whose value is not what
// the record read as before the write (defaults, alias targets, a
// migration's rename) — but not a key a delta path lies under, which the
// path's own write covers (a whole-object write of it would reset the
// siblings). A delta key the validator dropped drops out of the delta — the
// op never carries it — and a key the validator left as it was is never
// touched, so a `set` stays a `set`: promoting it to a whole-record write
// would reset the record's base and erase concurrent sets and counters
// from other peers.
const foldSet = (delta, validated, before) => {
  const next = {};
  const covered = new Set();
  for (const key of Object.keys(delta)) {
    if (key === '$type') continue;
    const value = valueAt(validated, key);
    if (value !== undefined) next[key] = value;
    for (const prefix of ancestorsOf(key)) covered.add(prefix);
  }
  for (const key of Object.keys(validated)) {
    if (key === '$type' || Object.hasOwn(next, key) || covered.has(key)) continue;
    if (!deepEqual(validated[key], before[key])) next[key] = validated[key];
  }
  return next;
};

module.exports = {
  namedSid,
  sidReason,
  project,
  unproject,
  foldSet,
};
