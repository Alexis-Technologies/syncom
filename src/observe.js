'use strict';

// The observers of records (`storage.observe(sid, path?, listener)`): per
// record, what to call with its changes of a turn. One `transaction`
// listener of the storage's own feeds them all, attached at the first
// observer — the event is built only while something listens, so observers
// cost nothing before. A listener is contained like an event listener: a
// throw, or a promise that rejects, is logged (`listener.error`), never the
// storage's. Requires paths.js only.

const { isUnder } = require('./paths.js');

// syncom's own listener on an emitter of syncom's (src/symbols.js LISTEN): left by the application's bare `off()`.
const LISTEN = Symbol.for('syncom.listen');

// Whether a change of a record concerns `path`: the field itself, what
// hangs under it, a prefix of it (a reset above), or the whole record.
const touches = (change, path) =>
  change.field === undefined || change.field === path || isUnder(change.field, path) || isUnder(path, change.field);

const touching = (list, path) => {
  const mine = [];
  for (let i = 0; i < list.length; i++) {
    if (touches(list[i], path)) mine.push(list[i]);
  }
  return mine;
};

class Observers {
  #emitter;
  #logger;
  #bySid = new Map();
  #feeding = null;

  // `emitter` raises the `transaction` events; `logger()` is asked when a listener fails.
  constructor(emitter, logger) {
    this.#emitter = emitter;
    this.#logger = logger;
  }

  /** Listeners registered, over every record. */
  get count() {
    let count = 0;
    for (const set of this.#bySid.values()) count += set.size;
    return count;
  }

  /** Watches record `sid` (`path` null: the whole record); returns the function that stops watching. */
  add(sid, path, listener) {
    const watch = { path, listener };
    let set = this.#bySid.get(sid);
    if (set === undefined) this.#bySid.set(sid, (set = new Set()));
    set.add(watch);
    if (this.#feeding === null) {
      this.#feeding = (event) => this.#feed(event);
      this.#emitter[LISTEN]('transaction', this.#feeding);
    }
    return () => {
      set.delete(watch);
      if (set.size === 0 && this.#bySid.get(sid) === set) this.#bySid.delete(sid);
    };
  }

  // A turn's changes handed to the observers of the records they are of.
  #feed(event) {
    const bySid = new Map();
    for (const change of event.changes) {
      if (!this.#bySid.has(change.sid)) continue;
      let list = bySid.get(change.sid);
      if (list === undefined) bySid.set(change.sid, (list = []));
      list.push(change);
    }
    for (const entry of bySid) {
      const sid = entry[0];
      const list = entry[1];
      // A copy: a listener may observe or let go, which changes the set walked.
      const watches = [...this.#bySid.get(sid)];
      for (const { path, listener } of watches) {
        const mine = path === null ? list : touching(list, path);
        if (mine.length === 0) continue;
        try {
          const out = listener(mine, event);
          if (out && typeof out.then === 'function') out.catch((error) => this.#warn(sid, error));
        } catch (error) {
          this.#warn(sid, error);
        }
      }
    }
  }

  #warn(sid, error) {
    this.#logger().warn({ event: 'listener.error', name: 'observe', sid, err: error });
  }
}

module.exports = { touches, Observers };
