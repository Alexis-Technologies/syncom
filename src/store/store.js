'use strict';

// Framework stores (@alexify/syncom/store): a source of syncom's — a query
// cursor, a live Record, a record read through `get()`, a presence room, or
// any emitter and a reader — as one object two contracts read: Svelte's
// store (`subscribe(run)` calls `run(value)` at once and on every change,
// and returns the stop function) and React's `useSyncExternalStore(store.
// subscribe, store.getSnapshot)` (the snapshot keeps its identity until a
// change). Vue and Solid wrap the same object (docs/guide/frameworks.md).
// The source is watched from the first subscriber to the last, and a store
// with none answers the last value it saw. Requires argument-errors.js only: no framework is
// imported, and the sources are duck-typed.

const { ArgumentError } = require('../argument-errors.js');

// syncom's own listener (src/symbols.js LISTEN: left by the application's bare `off()`/`clear()`), on an emitter
// of syncom's; `on` on any other.
const LISTEN = Symbol.for('syncom.listen');
const listen = (target, name, listener) =>
  typeof target[LISTEN] === 'function' ? target[LISTEN](name, listener) : target.on(name, listener);

const createStore = (start, { initial, onError = null } = {}) => {
  let value = initial;
  let error = null;
  let stop = null;
  // Bumped on every start and stop: a read that resolves for an older
  // watch is dropped.
  let generation = 0;
  const runs = new Set();
  let resolveReady = null;
  const ready = new Promise((resolve) => (resolveReady = resolve));
  const set = (mine) => (next) => {
    if (mine !== generation) return;
    value = next;
    error = null;
    resolveReady(next);
    // A run may subscribe or unsubscribe as it is told: the runs of the moment are told, each once.
    const told = [...runs];
    for (let i = 0; i < told.length; i++) told[i](value);
  };
  const fail = (mine) => (failure) => {
    if (mine !== generation) return;
    error = failure;
    if (onError !== null) onError(failure);
  };
  const store = {
    subscribe(run) {
      if (typeof run !== 'function') throw new ArgumentError('subscribe() takes a function');
      if (stop === null) {
        const mine = ++generation;
        stop = start(set(mine), fail(mine));
      }
      runs.add(run);
      run(value);
      return () => {
        if (!runs.delete(run) || runs.size > 0 || stop === null) return;
        const halt = stop;
        stop = null;
        generation++;
        halt();
      };
    },
    getSnapshot: () => value,
    get value() {
      return value;
    },
    get error() {
      return error;
    },
    ready,
  };
  return Object.freeze(store);
};

// A value or a promise of one, handed to `set` once it is there.
const deliver = (read, set, fail) => {
  try {
    const out = read();
    if (out !== null && typeof out === 'object' && typeof out.then === 'function') out.then(set, fail);
    else set(out);
  } catch (error) {
    fail(error);
  }
};

// The field at a path of a reading: `profile/city` is `data.profile.city`,
// as the record reads.
const at = (data, path) => {
  if (path === null || data === null || data === undefined) return data;
  let out = data;
  for (const segment of path.split('/')) {
    if (out === null || typeof out !== 'object') return undefined;
    out = out[segment];
  }
  return out;
};

const isCursor = (source) => typeof source?.watch === 'function' && typeof source.fetch === 'function';
const isLocal = (source) => source?.local === true && typeof source.observe === 'function';
const isState = (source) => source?.state === true && typeof source.observe === 'function';
const isPresence = (source) => typeof source?.states === 'function' && typeof source.encode === 'function';
const isRecord = (source) =>
  typeof source?.sid === 'string' && typeof source.data === 'function' && typeof source.on === 'function';
const isStorage = (source) => typeof source?.observe === 'function' && typeof source.get === 'function';

const fromCursor = (cursor, options) =>
  createStore((set, fail) => cursor.watch((rows) => set(rows), { onError: fail }), options);

// A local document, or a state at a path: read at the start, told after every change.
const fromObserved = (source, key, options) =>
  createStore((set, fail) => {
    const stop = source.observe(key, (value) => set(value));
    source.get(key).then(set, fail);
    return stop;
  }, options);

const fromPresence = (presence, options) =>
  createStore((set) => {
    const changed = () => set(presence.states());
    listen(presence, 'change', changed);
    set(presence.states());
    return () => presence.off('change', changed);
  }, options);

// A live Record: its data, a copy per change — the Record mutates its own.
const fromRecord = (record, options) =>
  createStore((set, fail) => {
    let isUpdated = false;
    const update = (data) => {
      isUpdated = true;
      set(data === null ? null : { ...data });
    };
    listen(record, 'update', update);
    record.data().then((data) => {
      if (isUpdated) return;
      return void set(data === null ? null : { ...data });
    }, fail);
    return () => record.off('update', update);
  }, options);

// A record as `get()` reads it — the lens and the read hooks applied — read
// again after every turn that changed it; the newest read wins.
const fromGet = (storage, sid, { path = null, ...options } = {}) => {
  if (path !== null && typeof path !== 'string') throw new ArgumentError('toStore() takes a path as a string');
  return createStore((set, fail) => {
    let reads = 0;
    const read = () => {
      const mine = ++reads;
      storage.get(sid).then((data) => {
        if (mine !== reads) return;
        return void set(at(data, path));
      }, fail);
    };
    const stop = storage.observe(sid, path, read);
    read();
    return stop;
  }, options);
};

/**
 * A store over `source`: a cursor (its rows), a live Record (its data), a
 * presence (its states), or a storage and a record sid (the record as
 * `get()` reads it, or the field at `options.path`).
 */
const toStore = (source, ...args) => {
  if (isCursor(source)) return fromCursor(source, args[0]);
  if (isPresence(source)) return fromPresence(source, args[0]);
  if (isLocal(source) && typeof args[0] === 'string') return fromObserved(source, args[0], args[1]);
  if (isState(source)) return fromObserved(source, typeof args[0] === 'string' ? args[0] : null, args[1]);
  if (isRecord(source)) return fromRecord(source, args[0]);
  if (isStorage(source) && typeof args[0] === 'string') return fromGet(source, args[0], args[1]);
  throw new ArgumentError(
    'toStore() takes a cursor, a Record, a presence, a local store and a key, a state, or a storage and a record sid',
  );
};

/** A store over any emitter: `read()` (a value or a promise of one) at the start and after each of `events`. */
const fromEvents = (emitter, events, read, options) => {
  if (!emitter || typeof emitter.on !== 'function' || typeof emitter.off !== 'function') {
    throw new ArgumentError('fromEvents() takes an emitter');
  }
  if (!Array.isArray(events) || typeof read !== 'function') {
    throw new ArgumentError('fromEvents() takes events and a reader');
  }
  return createStore((set, fail) => {
    const changed = () => deliver(read, set, fail);
    for (const event of events) emitter.on(event, changed);
    changed();
    return () => {
      for (const event of events) emitter.off(event, changed);
    };
  }, options);
};

// RxJS's interop key: `Symbol.observable` where a library defined it, '@@observable' otherwise — `from()` reads either.
const OBSERVABLE = typeof Symbol.observable === 'symbol' ? Symbol.observable : '@@observable';

const nextOf = (observer) => {
  if (typeof observer === 'function') return observer;
  if (typeof observer?.next === 'function') return (value) => observer.next(value);
  return null;
};

/**
 * An interop Observable over a store — what Angular's `async` pipe and `toSignal()`, RxJS's `from()` and anything
 * else that reads `subscribe({ next })` take: `next` per value the store gives (the first at once), never `error`
 * or `complete` (a live source; a failure stays on `store.error`), `unsubscribe()` leaving the store (its source
 * let go with the last subscriber), the observable itself at `Symbol.observable`.
 */
const toObservable = (store) => {
  if (store === null || typeof store !== 'object' || typeof store.subscribe !== 'function') {
    throw new ArgumentError('toObservable() takes a store');
  }
  const observable = {
    subscribe(observer) {
      const next = nextOf(observer);
      let isClosed = false;
      const stop = store.subscribe((value) => {
        if (!isClosed && next !== null) next(value);
      });
      return {
        get closed() {
          return isClosed;
        },
        unsubscribe() {
          if (isClosed) return;
          isClosed = true;
          stop();
        },
      };
    },
  };
  observable[OBSERVABLE] = () => observable;
  return Object.freeze(observable);
};

module.exports = { toStore, fromEvents, toObservable };
