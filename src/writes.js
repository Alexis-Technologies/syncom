'use strict';

// The facade's write helpers (src/database.js lends them its api): an entity's `methods`/`statics` checked against
// what a Document and a Collection answer to already (`checkOrm`), the methods an api plugin puts on every collection
// checked the same way (`withCollectionMethods`), a delete's payload (`tombstone`), an operator delta run as the calls
// it expands to over a transaction's api (`operate`), and `modify(sid, fn)` as the difference `fn` left (`modifyIn`).
// Requires document.js, collection.js, operators.js, plugin.js, shape.js, errors.js only.

const { Document } = require('./document.js');
const { Collection } = require('./collection.js');
const { expand } = require('./operators.js');
const { missing } = require('./plugin.js');
const { isPlainObject, asJson, deepEqual } = require('./shape.js');
const { SyncomError, ArgumentError } = require('./errors.js');

// The collection methods of no plugin: what a database opened without one lays on its collections.
const NO_COLLECTION_METHODS = Object.freeze({
  methods: Object.freeze({}),
  writers: Object.freeze([]),
  owners: Object.freeze({}),
});
// Names a method may never take: a thenable collection, a constructor or a prototype swapped.
const NEVER_METHODS = new Set(['then', 'constructor', '__proto__', 'prototype']);

// An entity's `methods` go on its Documents and its `statics` on its Collection: a name a
// Document or a Collection answers to already — a plugin's collection method among them
// (the table `withCollectionMethods` built: its `methods`, and `owners`, the plugin each came with) — would shadow
// it, so it is refused where the definition is taken, the plugin named: `/all` registers plugins the schema's author
// never listed, and a static that worked without one stops the open with it.
const checkOrm = (def, label, table = NO_COLLECTION_METHODS) => {
  for (const name of Object.keys(def.methods ?? {})) {
    if (name in Document.prototype || name === 'sid') {
      throw new ArgumentError(`${label}: entity ${def.name}: methods.${name} is a member of every Document already`);
    }
  }
  for (const name of Object.keys(def.statics ?? {})) {
    if (name in Collection.prototype) {
      throw new ArgumentError(`${label}: entity ${def.name}: statics.${name} is a member of every Collection already`);
    }
    if (Object.hasOwn(table.methods, name)) {
      const plugin = table.owners[name];
      throw new ArgumentError(
        `${label}: entity ${def.name}: statics.${name} is the collection method ${name}() of the '${plugin}' plugin — rename the static, or open without the plugin`,
      );
    }
  }
};

// The table of collection methods with a plugin's `collection` hook laid in — `{ methods: { name: fn }, writers:
// [name…] }`, the writers the methods among them that write (what a follower of /shared forwards to its leader) —
// frozen; a hook of another shape, a method named like a member of every Collection or claimed twice is refused at
// the open, as a plugin's storage method is.
const withCollectionMethods = (table, hook, plugin) => {
  const where = `createDatabase(): plugin '${plugin}'`;
  if (!isPlainObject(hook) || !isPlainObject(hook.methods)) {
    throw new ArgumentError(`${where}: collection takes { methods, writers }`);
  }
  const methods = { ...table.methods };
  const owners = { ...table.owners };
  for (const name of Object.keys(hook.methods)) {
    if (typeof hook.methods[name] !== 'function') {
      throw new ArgumentError(`${where}: collection method ${name} is not a function`);
    }
    if (NEVER_METHODS.has(name) || name in Collection.prototype || Object.hasOwn(methods, name)) {
      throw new ArgumentError(`${where}: collection method ${name}() is a member of every Collection already`);
    }
    methods[name] = hook.methods[name];
    owners[name] = plugin;
  }
  const writers = [...table.writers];
  const given = hook.writers ?? [];
  if (!Array.isArray(given)) throw new ArgumentError(`${where}: collection writers is an array of method names`);
  for (let i = 0; i < given.length; i++) {
    if (!Object.hasOwn(hook.methods, given[i])) {
      throw new ArgumentError(`${where}: collection writer ${String(given[i])} names none of its methods`);
    }
    writers.push(given[i]);
  }
  return Object.freeze({
    methods: Object.freeze(methods),
    writers: Object.freeze(writers),
    owners: Object.freeze(owners),
  });
};

// A delete's payload: the data the tombstone carries, when given (a plain object).
const tombstone = (data) => {
  if (data === undefined) return {};
  if (!isPlainObject(data)) throw new ArgumentError('delete() takes a plain object as data');
  return { data };
};

// An operator delta (src/operators.js) inside a transaction: the calls it
// expands to, decided over the record as it reads and the kind of each
// field — both current, the queue being held — run over the transaction's
// write API; a plugin's method the database was not opened with is
// ALX_ERR_PLUGIN_MISSING. `$set` and the rewrites go as one `set` op, never through
// `update()` again (a field named like an operator is a field here).
const operate = async (api, tx, sid, delta, options, view) => {
  const entry = await tx.current(sid);
  const calls = expand(delta, view, (field) => tx.kindOf(entry, field));
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const method = call[0];
    if (method === 'update') await tx.commit('set', sid, { data: call[1] }, { actor: options.actor });
    else if (method === 'unset') await api.unset(sid, call[1], options);
    else if (method === 'inc') await api.inc(sid, call[1], call[2], options);
    else if (method === 'add' || method === 'remove') await api[method](sid, call[1], call[2], options);
    else if (typeof api[method] !== 'function') throw missing(`${method}()`);
    else if (method === 'push') await api.push(sid, call[1], call[2], options);
    else await api.splice(sid, call[1], call[2], call[3], call[4], options);
  }
};

// `modify(sid, fn)` inside a transaction: `fn` over a copy of the record as it
// reads, inside the queue — nothing lands between the reading and the ops —
// and what it leaves (what it returns, or the copy when it returns nothing)
// written as the ops that take the record there: a field changed is a `set`
// of a register (another kind refuses it, ALX_ERR_FIELD_KIND), a field gone an
// `unset`, `null` a delete. Resolves to the record as it reads after, or
// null; no record is ALX_ERR_NOT_FOUND.
const modifyIn = async (tx, sid, fn, options) => {
  const before = await tx.get(sid);
  if (before === null) throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid });
  const copy = asJson(before);
  let after = await fn(copy);
  if (after === undefined) after = copy;
  if (after === null) {
    await tx.delete(sid, options);
    return null;
  }
  if (!isPlainObject(after)) throw new ArgumentError('modify() must return an object, null or undefined');
  const delta = {};
  let changed = 0;
  const gone = [];
  for (const key of Object.keys(after)) {
    if (Object.hasOwn(before, key) && deepEqual(before[key], after[key])) continue;
    delta[key] = after[key];
    changed++;
  }
  // The collection is not the function's to change: a `$type` left out stays.
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key) && key !== '$type') gone.push(key);
  }
  if (gone.length > 0) await tx.unset(sid, gone, options);
  if (changed > 0) await tx.update(sid, delta, options);
  return changed > 0 || gone.length > 0 ? tx.get(sid) : before;
};

module.exports = { NO_COLLECTION_METHODS, checkOrm, withCollectionMethods, tombstone, operate, modifyIn };
