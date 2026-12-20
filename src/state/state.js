'use strict';

// Persistent app state (@alexify/syncom/state): one object a node keeps by
// name — `createState(db, 'ui')` — read and written by path (`get('theme')`,
// `set('panel/width', 320)`, `set('count', (n) => n + 1)`), kept as the
// record `state.<name>` (every path a register of its own: two nodes that
// write different paths of one state both keep theirs, the record
// replicates like any other) or, with `{ local: true }`, as the local
// document `state.<name>` (the whole object, this node's alone; needs the
// `local` plugin). `observe(path, listener)` follows the path; `toStore()`
// takes a state. Requires paths.js, shape.js, symbols.js and
// argument-errors.js only: it ships to the browser.

const { valueAt, isField } = require('../paths.js');
const { isPlainObject } = require('../shape.js');
const { CREATE } = require('../symbols.js');
const { ArgumentError } = require('../argument-errors.js');

const PREFIX = 'state.';

const pathArg = (method, path) => {
  if (path === undefined || path === null) return null;
  if (!isField(path)) throw new ArgumentError(`${method}() takes a path (segments joined by '/', never _id)`);
  return path;
};

// `value` laid into a copy of `object` at `path`, the objects on the way made where absent.
const laid = (object, path, value) => {
  const out = isPlainObject(object) ? { ...object } : {};
  const parts = path.split('/');
  let at = out;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = isPlainObject(at[parts[i]]) ? { ...at[parts[i]] } : {};
    at[parts[i]] = next;
    at = next;
  }
  if (value === undefined) delete at[parts[parts.length - 1]];
  else at[parts[parts.length - 1]] = value;
  return out;
};

const next = (method, given, current) => {
  const value = typeof given === 'function' ? given(current === undefined ? null : current) : given;
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    throw new ArgumentError(`${method}() takes a JSON value, or a function of the value that answers one`);
  }
  return value;
};

// A state over a record: a path is a field of the record (a register of its own). The record is made by its first
// path's set — never a whole-record write, whose reset would drop the paths another node set before the two met
// (a new device's first launch) — and the whole state deleted is the record written empty, not a tombstone: a
// field op never brings a deleted record back (delete wins), and a path set after delete() on any node must land.
const overRecord = (db, sid) => ({
  get: async (path) => {
    const data = await db.get(sid);
    if (data === null) return path === null ? {} : undefined;
    if (path === null) {
      const out = {};
      for (const key of Object.keys(data)) {
        if (key !== '$type') out[key] = data[key];
      }
      return out;
    }
    return valueAt(data, path);
  },
  set: (path, given) =>
    db.transact(async (tx) => {
      const data = await tx.get(sid);
      if (path === null) {
        const value = next('set', given, data === null ? null : data);
        if (!isPlainObject(value)) throw new ArgumentError('set() of the whole state takes an object');
        await tx.set(sid, value);
        return value;
      }
      const value = next('set', given, data === null ? undefined : valueAt(data, path));
      // Two arguments where the record stands: a recorded transaction (/shared) carries its args as JSON, an
      // `undefined` third one as null.
      if (data === null) await tx.update(sid, { [path]: value }, { [CREATE]: true });
      else await tx.update(sid, { [path]: value });
      return value;
    }),
  delete: (path) =>
    db.transact(async (tx) => {
      if (!(await tx.has(sid))) return;
      if (path === null) await tx.set(sid, {});
      else await tx.unset(sid, [path]);
    }),
  observe: (path, listener) => db.observe(sid, path, listener),
});

// A state over a local document: the whole object, read and written at once
// — through the store's `set(key, fn)`, one change of the document at a time,
// so two sets made at once both land.
const overLocal = (store, key) => ({
  get: async (path) => {
    const held = await store.get(key);
    if (path === null) return held === null ? {} : held;
    return held === null ? undefined : valueAt(held, path);
  },
  set: async (path, given) => {
    let value = undefined;
    await store.set(key, (held) => {
      if (path === null) {
        value = next('set', given, held);
        if (!isPlainObject(value)) throw new ArgumentError('set() of the whole state takes an object');
        return value;
      }
      value = next('set', given, held === null ? undefined : valueAt(held, path));
      return laid(held, path, value);
    });
    return value;
  },
  delete: async (path) => {
    if (path === null) return store.delete(key);
    // Nothing held: nothing to take a path out of (`undefined` back leaves the document as it is).
    await store.set(key, (held) => (held === null ? undefined : laid(held, path, undefined)));
  },
  observe: (path, listener) => store.observe(key, listener),
});

/**
 * The state `name` of `db`: `get(path?)`, `set(path?, value | fn)`,
 * `delete(path?)`, `observe(path?, listener)` — a path of segments joined
 * by `/`, or nothing for the whole object. Over the record `state.<name>`
 * (replicated, every path its own register), or over the local document
 * `state.<name>` with `{ local: true }`.
 */
const createState = (db, name, { local = false } = {}) => {
  if (!db || typeof db.get !== 'function' || typeof db.transact !== 'function') {
    throw new ArgumentError('createState() takes a database');
  }
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}$/.test(name)) {
    throw new ArgumentError('createState() takes a name: letters, digits, _ . -');
  }
  const sid = `${PREFIX}${name}`;
  const inner = local ? overLocal(db.local, sid) : overRecord(db, sid);
  const state = {
    name,
    sid,
    local,
    /** A marker for `toStore()`: a state. */
    state: true,
    // A refusal of the arguments is a rejection, as from the database.
    get: async (path) => inner.get(pathArg('get', path)),
    set: async (path, value) => {
      // `set(value)`: the whole state.
      if (value === undefined && (typeof path !== 'string' || !isField(path))) return inner.set(null, path);
      return inner.set(pathArg('set', path), value);
    },
    delete: async (path) => inner.delete(pathArg('delete', path)),
    observe: (path, listener) => {
      if (typeof path === 'function' && listener === undefined) {
        listener = path;
        path = null;
      }
      if (typeof listener !== 'function') throw new ArgumentError('observe() takes a listener');
      const at = pathArg('observe', path);
      // What the listener hears: the value at the path, read after the change; a read that fails or a listener
      // that throws is contained, as every listener is.
      return inner.observe(at, () => {
        inner
          .get(at)
          .then(listener)
          .catch((error) => db.logger.warn({ event: 'listener.error', name: 'observe', err: error }));
      });
    },
  };
  return Object.freeze(state);
};

module.exports = { createState };
