'use strict';

// Entity definitions and the injected validator — what the schema plugin
// (./schema.js) reads `createDatabase({ schema, validator })` into, once, at open. No
// requires beyond the core's errors: this file ships to the browser, and
// scripts/size.js fails on any import that is not a relative file.
//
// `createDatabase({ schema: { entities } })` names the collections. Each entity may
// carry a `schema` — any Standard Schema (`~standard`: metaschema, zod,
// valibot, arktype), a compiled validator function (ajv), or a plain object
// that `createDatabase({ validator })` knows how to compile (JSON Schema, TypeBox) —
// plus the indexes the record catalog keeps. The engine never requires a
// validation library: it reads one property and calls one function, and
// everything a validator returns or throws is normalized here, once, so the
// write path sees `async (record) => validated` and nothing else.

const { ValidationError, ArgumentError, describeIssues } = require('../errors.js');

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const SCHEMA_KEYS = new Set(['version', 'entities', 'snapshot', 'migrations', 'ahead', 'aheadMax', 'lens']);
const AHEAD = new Set(['apply', 'hold']);
// How many versions ahead of its own a node that holds waits for, where nothing is said: a rollout's, and no more — what
// waits keeps the log, and a version nobody will ever run kept it for good.
const AHEAD_MAX = 10;
const LENS = new Set(['migrations', 'validate', 'both']);
const ENTITY_KEYS = [
  'schema',
  'sidField',
  'validate',
  'index',
  'unique',
  'fields',
  'search',
  'sid',
  'refs',
  'methods',
  'statics',
];
const ENTITY_KEY = new Set(ENTITY_KEYS);

const fail = (entity, text) => new ArgumentError(`createDatabase({ schema }): entity ${entity}: ${text}`);

// One issue as syncom keeps it, from either shape it meets: a Standard
// Schema issue (`path` of keys or `{ key }` segments) or an ajv error
// (`instancePath` as a JSON pointer, `keyword`).
const segment = (part) => {
  const key = isObject(part) ? part.key : part;
  return typeof key === 'symbol' ? String(key) : key;
};

const pointer = (text) => {
  const parts = text.split('/');
  const path = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== '') path.push(parts[i].replaceAll('~1', '/').replaceAll('~0', '~'));
  }
  return path;
};

const toIssue = (issue) => {
  // What a validator handed back may be anything, a symbol too: String() names it where a template would throw.
  if (!isObject(issue)) return { path: [], message: String(issue) };
  let path = [];
  if (Array.isArray(issue.path)) {
    for (let i = 0; i < issue.path.length; i++) {
      // A hole of the validator's path is skipped, as the `map` this loop replaced skipped it.
      if (!(i in issue.path)) continue;
      path.push(segment(issue.path[i]));
    }
  } else if (typeof issue.instancePath === 'string') {
    path = pointer(issue.instancePath);
  }
  const message = typeof issue.message === 'string' ? issue.message : 'invalid';
  const code = typeof issue.code === 'string' ? issue.code : issue.keyword;
  return typeof code === 'string' ? { path, message, code } : { path, message };
};

// The issues an error carries at most: a validator collects every one (a peer's record of a thousand wrong items
// once made a thousand, built, logged and emitted per op), and what passes the bound is one issue that says how many.
const MAX_ISSUES = 20;

const toIssues = (issues) => {
  if (!Array.isArray(issues) || issues.length === 0) return [{ path: [], message: 'invalid' }];
  const out = [];
  let more = 0;
  for (let i = 0; i < issues.length; i++) {
    // A hole is no issue, as the `map` this loop replaced skipped it; holes alone are a failure saying nothing.
    if (!(i in issues)) continue;
    if (out.length < MAX_ISSUES) out.push(toIssue(issues[i]));
    else more++;
  }
  if (more > 0) out.push({ path: [], message: `and ${more} more`, code: 'truncated' });
  return out.length > 0 ? out : [{ path: [], message: 'invalid' }];
};

// The issues of `entity` as the error a write rejects with, syncom's message over them.
const invalid = (entity, issues, cause) =>
  new ValidationError(describeIssues(entity, issues), { entity, issues, cause });

// Whatever a validator threw, as a ValidationError: its own, one carrying
// ajv-style `errors`, or anything else as a single issue with the cause kept.
const failure = (entity, error) => {
  if (error instanceof ValidationError) return error;
  if (Array.isArray(error?.errors)) return invalid(entity, toIssues(error.errors));
  const message = typeof error?.message === 'string' ? error.message : String(error);
  return invalid(entity, [{ path: [], message }], error);
};

const isThenable = (value) => Boolean(value) && typeof value.then === 'function';

// `'~standard' in schema` is how the specification says to tell a Standard
// Schema from anything else; the property is often an accessor, so it is
// read once here.
const isStandard = (schema) => isObject(schema) && '~standard' in schema;

const fromStandard = (standard, entity) => async (data) => {
  let result = undefined;
  try {
    result = standard.validate(data);
    if (isThenable(result)) result = await result;
  } catch (error) {
    throw failure(entity, error);
  }
  if (!isObject(result)) throw invalid(entity, [{ path: [], message: 'the validator returned no result' }]);
  if (result.issues !== undefined) throw invalid(entity, toIssues(result.issues));
  return result.value;
};

// A function validator: ajv's (`false` plus `fn.errors`, or an async reject
// carrying `errors`), an assertion that throws, or a transformer that returns
// the value. `true` and `undefined` both mean "as given".
const fromFunction = (fn, entity) => async (data) => {
  let result = undefined;
  try {
    result = fn(data);
    if (isThenable(result)) result = await result;
  } catch (error) {
    throw failure(entity, error);
  }
  if (result === false) throw invalid(entity, toIssues(fn.errors));
  return result === true || result === undefined ? data : result;
};

const normalizeValidator = (schema, entity, validator) => {
  if (isStandard(schema)) {
    const standard = schema['~standard'];
    const isUsable = isObject(standard) && typeof standard.validate === 'function';
    if (!isUsable) throw fail(entity, '~standard has no validate()');
    return fromStandard(standard, entity);
  }
  if (typeof schema === 'function') return fromFunction(schema, entity);
  if (!isObject(schema)) throw fail(entity, 'schema must be an object or a function');
  if (validator === null) {
    throw fail(entity, 'a schema without ~standard needs createDatabase({ validator }) or validate: false');
  }
  const compiled = validator.compile(schema, { entity });
  if (typeof compiled !== 'function') throw fail(entity, 'validator.compile() must return a function');
  return fromFunction(compiled, entity);
};

// What the engine reads off a schema object: the field map (metaschema
// `fields`, zod `shape`, valibot `entries`) and metaschema's `indexes`.

const lowerCamel = (name) => name.charAt(0).toLowerCase() + name.slice(1);

const fieldMap = (schema) => {
  if (!isObject(schema)) return null;
  if (isObject(schema.fields)) return schema.fields;
  if (isObject(schema.shape)) return schema.shape;
  if (isObject(schema.entries)) return schema.entries;
  return null;
};

// The key the record sid is handed to the validator under: `sid` when the
// schema has it, metaschema's `<entityName>Id` when it has that, nothing
// (`false`) for a schema that shows its fields and has neither, and `sid`
// for one that shows nothing (a function, a JSON Schema).
const deriveSidField = (schema, entity) => {
  const map = fieldMap(schema);
  if (map === null) return 'sid';
  if (Object.hasOwn(map, 'sid')) return 'sid';
  const key = `${lowerCamel(entity)}Id`;
  return Object.hasOwn(map, key) ? key : false;
};

const isField = (value) => typeof value === 'string' && value.length > 0;

// A copy of a non-empty array of field names, or null.
const fieldList = (value) => {
  if (!Array.isArray(value) || value.length === 0) return null;
  const list = [];
  for (let i = 0; i < value.length; i++) {
    // A caller's sparse list keeps working: a hole is skipped, as the `every` this loop replaced skipped it.
    if (!(i in value)) continue;
    if (!isField(value[i])) return null;
    list.push(value[i]);
  }
  return list.length > 0 ? list : null;
};

// An array of field names, each once, in the order first given.
const fieldNames = (value, entity, what) => {
  if (!Array.isArray(value)) throw fail(entity, `${what} must be an array of field names`);
  const names = new Set();
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) continue; // a hole, skipped as the `every` this loop replaced skipped it
    if (!isField(value[i])) throw fail(entity, `${what} must be an array of field names`);
    names.add(value[i]);
  }
  return [...names];
};

// `index: ['orgId', ['orgId', 'createdAt']]` — a field, or a compound key
// of fields, each: `{ index }` every field named (what a catalog row keeps),
// `{ indexes }` the keys as given, singles as one-field keys, each once.
const explicitIndex = (value, entity) => {
  if (!Array.isArray(value)) throw fail(entity, 'index must be an array of field names and compound keys');
  const keys = [];
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) continue; // a hole, skipped as the `every` this loop replaced skipped it
    const key = isField(value[i]) ? [value[i]] : fieldList(value[i]);
    if (key === null) throw fail(entity, 'index takes field names and arrays of them');
    keys.push(key);
  }
  return indexSet(keys);
};

// The fields of every key, each once, and the keys each once.
const indexSet = (keys) => {
  const index = new Set();
  const indexes = dedupe(keys);
  for (let i = 0; i < indexes.length; i++) {
    for (let j = 0; j < indexes[i].length; j++) index.add(indexes[i][j]);
  }
  return { index: [...index], indexes };
};

// The fields `$text` searches, joined into the record's catalog row and
// handed to the injected text index (`createDatabase({ search })`); never derived from
// a schema — no validator has a notion of "searchable".
const explicitSearch = (value, entity) => fieldNames(value, entity, 'search');

// Who checks a unique key: the catalog alone, or the storage too (a reservation per value); null for the database's
// `unique` option.
const CHECKS = new Set(['catalog', 'storage']);
const checkOf = (value, entity) => {
  if (value === undefined) return null;
  if (!CHECKS.has(value)) throw fail(entity, "a unique key's check is 'catalog' or 'storage'");
  return value;
};

// `unique: ['email', ['board', 'title'], { fields: ['slug'], check: 'storage' }]` — a field, a compound key, or a
// key with its own check: `{ keys, checks }`, the checks beside the keys (null where the key says none).
const explicitUnique = (value, entity) => {
  if (!Array.isArray(value)) throw fail(entity, 'unique must be an array');
  const keys = [];
  const checks = [];
  for (const key of value) {
    const isOwn = isObject(key);
    if (isOwn) {
      for (const name of Object.keys(key)) {
        if (name !== 'fields' && name !== 'check') throw fail(entity, `a key takes fields and check, not ${name}`);
      }
    }
    const fields = isOwn ? key.fields : key;
    const list = isField(fields) ? [fields] : fieldList(fields);
    if (list === null) throw fail(entity, 'unique takes field names, arrays of them and { fields, check }');
    keys.push(list);
    checks.push(isOwn ? checkOf(key.check, entity) : null);
  }
  return { keys, checks };
};

// Indexes as metaschema lays them out: a pseudo-field with a field list
// under `unique`, `index` or `primary` in `schema.indexes` (a `primary` is
// a storage hint here — the primary key is the record sid), and `unique:
// true` / `index: true` on a field. A `many` relation, or anything else, is
// left alone.
const derivedIndexes = (schema, entity) => {
  const keys = [];
  const unique = [];
  const checks = [];
  if (!isObject(schema)) return { ...indexSet(keys), unique, checks };
  if (isObject(schema.indexes)) {
    const names = Object.keys(schema.indexes);
    for (let i = 0; i < names.length; i++) {
      const spec = schema.indexes[names[i]];
      if (!isObject(spec)) continue;
      const key = fieldList(spec.unique);
      if (key !== null) {
        unique.push(key);
        checks.push(checkOf(spec.check, entity));
        continue;
      }
      // A compound index stays a compound key, in the order the schema lays it.
      const fields = fieldList(spec.index) ?? fieldList(spec.primary);
      if (fields !== null) keys.push(fields);
    }
  }
  if (isObject(schema.fields)) {
    const names = Object.keys(schema.fields);
    for (let i = 0; i < names.length; i++) {
      const field = names[i];
      const spec = schema.fields[field];
      if (!isObject(spec)) continue;
      if (spec.unique === true) {
        unique.push([field]);
        checks.push(null);
      } else if (spec.index === true) keys.push([field]);
    }
  }
  return { ...indexSet(keys), unique, checks };
};

// The keys each once, the first of a key kept, with its check (`checks` beside `keys`, or none).
const dedupe = (keys, checks = null, kept = null) => {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const tag = key.join('\0');
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(key);
    if (kept !== null) kept.push(checks[i]);
  }
  return out;
};

// A composite sid: `{ fields, separator? }` — the record sid is the fields' values joined by the
// separator ('.' unless given), every character of which must be of the sid class.
const SEPARATOR = /^[A-Za-z0-9._@-]+$/;
const compositeSid = (value, entity) => {
  if (value === undefined) return null;
  if (!isObject(value)) throw fail(entity, 'sid must be { fields, separator? }');
  const fields = fieldList(value.fields);
  if (fields === null) throw fail(entity, 'sid.fields must be a non-empty array of field names');
  const separator = value.separator === undefined ? '.' : value.separator;
  if (typeof separator !== 'string' || !SEPARATOR.test(separator)) {
    throw fail(entity, 'sid.separator must be of the sid class ([A-Za-z0-9._@-])');
  }
  return { fields, separator };
};

// The references a definition declares — `refs: { author: 'Author', tags: ['Tag'] }`: a field that
// names one record of a collection, or many — as `{ [field]: { entity, many } }`; null for none.
const explicitRefs = (value, entity) => {
  if (!isObject(value)) throw fail(entity, 'refs must be an object of field: entity | [entity]');
  const refs = {};
  const fields = Object.keys(value);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const spec = value[field];
    const isMany = Array.isArray(spec);
    let target = spec;
    if (isMany) target = spec.length === 1 ? spec[0] : null;
    if (!isField(field) || !isField(target)) throw fail(entity, `refs.${field} must name an entity, or [entity]`);
    refs[field] = { entity: target, many: isMany };
  }
  return fields.length === 0 ? null : refs;
};

// `methods` (on every Document of the collection) and `statics` (on the collection): an object of
// functions, or null for none. Whether a name clashes with a member is the database's to refuse.
const functionsOf = (value, entity, what) => {
  if (value === undefined) return null;
  if (!isObject(value)) throw fail(entity, `${what} must be an object of functions`);
  const names = Object.keys(value);
  const out = {};
  for (let i = 0; i < names.length; i++) {
    if (typeof value[names[i]] !== 'function') throw fail(entity, `${what}.${names[i]} must be a function`);
    out[names[i]] = value[names[i]];
  }
  return names.length === 0 ? null : out;
};

// What metaschema's own type names are not: a field whose type is another entity of the model is a
// reference (`company: 'Company'`, `{ type: 'Company' }`, `{ many: 'Address' }`). Decided once the
// entities are all known (`deriveRefs`), explicit `refs` left as they are.
const relationsOf = (schema, names) => {
  const map = fieldMap(schema);
  if (map === null) return null;
  const refs = {};
  let found = 0;
  const fields = Object.keys(map);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const spec = map[field];
    let target = null;
    let isMany = false;
    if (typeof spec === 'string') target = spec;
    else if (isObject(spec)) {
      if (typeof spec.many === 'string') {
        target = spec.many;
        isMany = true;
      } else if (typeof spec.type === 'string') target = spec.type;
    }
    if (target === null || !names.has(target)) continue;
    refs[field] = { entity: target, many: isMany };
    found++;
  }
  return found === 0 ? null : refs;
};

/** The entity's references completed from its schema's relations, once every entity name is known. */
const deriveRefs = (def, names) => {
  if (def.refs !== null || def.schema === undefined) return def;
  const derived = relationsOf(def.schema, names);
  return derived === null ? def : { ...def, refs: derived };
};

const normalizeEntity = (name, def, validator) => {
  if (!isObject(def)) throw fail(name, 'must be an object');
  for (const key of Object.keys(def)) {
    if (!ENTITY_KEY.has(key)) throw fail(name, `unknown key '${key}' (expected ${ENTITY_KEYS.join(', ')})`);
  }
  const { schema, validate, fields } = def;
  const sid = compositeSid(def.sid, name);
  if (validate !== undefined && validate !== false) throw fail(name, 'validate may only be false');
  if (fields !== undefined && !isObject(fields)) throw fail(name, 'fields must be an object');
  const sidField = def.sidField === undefined ? deriveSidField(schema, name) : def.sidField;
  if (sidField !== false && !isField(sidField)) throw fail(name, 'sidField must be a field name or false');
  const derived = def.index === undefined || def.unique === undefined ? derivedIndexes(schema, name) : null;
  const { index, indexes } = def.index === undefined ? derived : explicitIndex(def.index, name);
  const given = def.unique === undefined ? null : explicitUnique(def.unique, name);
  const checks = [];
  const unique = dedupe(
    given === null ? derived.unique : given.keys,
    given === null ? derived.checks : given.checks,
    checks,
  );
  const shouldValidate = schema !== undefined && validate !== false;
  return {
    name,
    schema,
    standard: isStandard(schema),
    validator: shouldValidate ? normalizeValidator(schema, name, validator) : null,
    sidField,
    sid,
    index,
    indexes,
    unique,
    checks,
    fields: fields ?? null,
    search: def.search === undefined ? [] : explicitSearch(def.search, name),
    refs: def.refs === undefined ? null : explicitRefs(def.refs, name),
    methods: functionsOf(def.methods, name, 'methods'),
    statics: functionsOf(def.statics, name, 'statics'),
  };
};

const addEntity = (entities, name, def, compiler) => {
  if (!isField(name)) throw new ArgumentError('createDatabase({ schema }): entity names must be non-empty strings');
  entities.set(name, normalizeEntity(name, def, compiler));
};

const isMigration = (value) =>
  isObject(value) && typeof value.up === 'function' && (value.down === undefined || typeof value.down === 'function');

// `migrations` keyed by the version each one migrates TO (`2` takes a record
// from 1 to 2): a storage-wide `{ up }`, or `{ [entity]: { up } }`. `down`
// is accepted and reserved. A Map of version → `{ up }` | Map<entity, { up }>.
const normalizeMigrations = (migrations, version) => {
  if (migrations === undefined) return null;
  if (!isObject(migrations)) {
    throw new ArgumentError('createDatabase({ schema }): migrations must be an object keyed by version');
  }
  const chain = new Map();
  for (const key of Object.keys(migrations)) {
    const to = Number(key);
    if (!Number.isInteger(to) || to < 2 || `${to}` !== key) {
      throw new ArgumentError(`createDatabase({ schema }): migrations: '${key}' is not a version of 2 or more`);
    }
    if (to > version) {
      throw new ArgumentError(`createDatabase({ schema }): migrations: ${key} is beyond version ${version}`);
    }
    const value = migrations[key];
    if (isMigration(value)) {
      chain.set(to, { up: value.up });
      continue;
    }
    if (!isObject(value)) {
      throw new ArgumentError(`createDatabase({ schema }): migrations[${key}] must be { up } or { [entity]: { up } }`);
    }
    const perEntity = new Map();
    const entities = Object.keys(value);
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const migration = value[entity];
      if (!isMigration(migration)) {
        throw new ArgumentError(`createDatabase({ schema }): migrations[${key}].${entity} must be { up }`);
      }
      perEntity.set(entity, { up: migration.up });
    }
    chain.set(to, perEntity);
  }
  return chain;
};

// The entity definitions a database adds after it opened (`addCollections`):
// each normalized as one of the schema's would be. The validator is the one
// `createDatabase({ validator })` gave, read once at setup.
const defineEntity = (name, def, validator, names = new Set()) => {
  if (!isField(name)) throw new ArgumentError('addCollections(): collection names must be non-empty strings');
  const known = new Set(names);
  known.add(name);
  return deriveRefs(normalizeEntity(name, def, validator === undefined ? null : validator), known);
};

// `schema.aheadMax`: a count of versions, or Infinity; for a node that holds, since one that applies waits for nothing.
const aheadMaxOf = (value, ahead) => {
  if (value === undefined) return AHEAD_MAX;
  if (value !== Infinity && !(Number.isInteger(value) && value >= 1)) {
    throw new ArgumentError('createDatabase({ schema }): aheadMax must be a positive integer or Infinity');
  }
  if (ahead !== 'hold') throw new ArgumentError("createDatabase({ schema }): aheadMax is for ahead 'hold'");
  return value;
};

/**
 * `createDatabase({ schema, validator })` normalized: `{ version, entities, snapshot,
 * migrations, ahead, aheadMax, lens }` — the entities a Map of `{ name, schema,
 * standard, validator, sidField, sid, index, unique, fields, search }`, `snapshot` whatever
 * JSON describes the schema (hashed by the storage, exchanged in hello),
 * `migrations` the up-chain, `ahead` what to do with an op from a newer
 * version, `aheadMax` how many versions newer one a peer pushes may be held, `lens` which steps read an older record. Unknown keys, a malformed
 * definition and a schema this engine cannot validate are TypeErrors here, at
 * open — a schema that silently never validates would be a validation that
 * silently never runs.
 */
const normalizeSchema = (schema, { validator } = {}) => {
  if (validator !== undefined && (!isObject(validator) || typeof validator.compile !== 'function')) {
    throw new ArgumentError('createDatabase({ validator }): validator must have a compile() method');
  }
  const compiler = validator === undefined ? null : validator;
  const entities = new Map();
  if (schema === undefined || schema === null) {
    const none = { version: 1, entities, snapshot: undefined, migrations: null };
    return { ...none, ahead: 'apply', aheadMax: AHEAD_MAX, lens: 'both' };
  }
  if (!isObject(schema)) throw new ArgumentError('createDatabase({ schema }): schema must be an object');
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYS.has(key)) throw new ArgumentError(`createDatabase({ schema }): unknown key '${key}'`);
  }
  const version = schema.version === undefined ? 1 : schema.version;
  if (!Number.isInteger(version) || version < 1) {
    throw new ArgumentError('createDatabase({ schema }): version must be a positive integer');
  }
  const ahead = schema.ahead === undefined ? 'apply' : schema.ahead;
  if (!AHEAD.has(ahead)) throw new ArgumentError("createDatabase({ schema }): ahead must be 'apply' or 'hold'");
  const aheadMax = aheadMaxOf(schema.aheadMax, ahead);
  const lens = schema.lens === undefined ? 'both' : schema.lens;
  if (!LENS.has(lens)) {
    throw new ArgumentError("createDatabase({ schema }): lens must be 'migrations', 'validate' or 'both'");
  }
  const migrations = normalizeMigrations(schema.migrations, version);
  if (lens === 'validate' && migrations !== null) {
    throw new ArgumentError("createDatabase({ schema }): lens 'validate' skips the migrations the schema declares");
  }
  const source = schema.entities;
  if (source !== undefined && source !== null) {
    if (typeof source.entries === 'function') {
      for (const entry of source.entries()) {
        const name = entry[0];
        const def = entry[1];
        addEntity(entities, name, def, compiler);
      }
    } else if (isObject(source)) {
      const names = Object.keys(source);
      for (let i = 0; i < names.length; i++) addEntity(entities, names[i], source[names[i]], compiler);
    } else throw new ArgumentError('createDatabase({ schema }): entities must be an object or a Map');
  }
  // A schema's relations name entities of the model: read once every name is known.
  const names = new Set(entities.keys());
  for (const entry of entities) {
    const name = entry[0];
    const def = entry[1];
    entities.set(name, deriveRefs(def, names));
  }
  return { version, entities, snapshot: schema.snapshot, migrations, ahead, aheadMax, lens };
};

module.exports = { toIssues, normalizeValidator, deriveSidField, derivedIndexes, defineEntity, normalizeSchema };
