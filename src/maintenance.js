'use strict';

// The maintenance of a database: what writes for it as a whole — a tombstone cleanup, a pipeline, a connector —
// runs on one instance. With one writer that is the writer (`alone`); with several (`writers: 'many'`) it is the
// holder of the named lock `@maintenance` (src/named-lock.js), asked for in the background from the first live thing
// on, held while it can be, asked for again once lost — the same shape a shared database's leader has (`db`,
// `isLeader()`, `live(make)`), so `cleanup(db, { leader: db.maintenance })`, a pipeline and a connector take it as
// they take `openShared()`'s: every live thing is made again over the database at every change of the lock, and
// does its work only while `isLeader()`. No requires.

// How long a failed ask waits before the next, in ms.
const RETRY = 1000;

// What `live()`'s `make` answered: a stop function, or a promise of one — called once it is there.
const callStop = (fn) => (typeof fn === 'function' ? fn() : null);
const NOOP = () => {};
const stopOf = (stop) => {
  if (typeof stop === 'function') return void stop();
  if (stop !== null && typeof stop?.then === 'function') stop.then(callStop, NOOP);
};

class Maintenance {
  #db;
  #acquire;
  #logger;
  #held = null;
  #lives = new Set();
  #asking = null;
  #retry = null;
  #isClosed = false;
  // Cuts an ask that waits short at the close.
  #stop = new AbortController();

  // `acquire(onLost, signal)` holds the lock (or rejects); null: this instance is the database's one writer, always
  // leading.
  constructor(db, acquire, logger) {
    this.#db = db;
    this.#acquire = acquire;
    this.#logger = logger;
  }

  get db() {
    return this.#db;
  }

  /** Whether the maintenance is this instance's now. */
  isLeader() {
    return this.#acquire === null ? !this.#isClosed : this.#held !== null;
  }

  /** `make(db)` now and again at every change of the lock; answers what stops it for good. */
  live(make) {
    const entry = { make, stop: make(this.#db) ?? null };
    this.#lives.add(entry);
    this.#ask();
    return () => {
      if (this.#lives.delete(entry)) stopOf(entry.stop);
    };
  }

  #ask() {
    if (this.#acquire === null || this.#asking !== null || this.#held !== null || this.#isClosed) return;
    this.#asking = this.#acquire(() => this.#lost(), this.#stop.signal).then(
      (lock) => this.#granted(lock),
      (error) => {
        this.#asking = null;
        if (this.#isClosed) return;
        this.#logger.warn({ event: 'maintenance.ask.failed', err: error });
        this.#retry = setTimeout(() => this.#ask(), RETRY);
        this.#retry.unref?.();
      },
    );
  }

  #granted(lock) {
    this.#asking = null;
    if (this.#isClosed) return void lock.release().catch(NOOP);
    this.#held = lock;
    this.#changed();
    return undefined;
  }

  #lost() {
    this.#held = null;
    if (this.#isClosed) return;
    this.#changed();
    this.#ask();
  }

  #changed() {
    for (const entry of this.#lives) {
      stopOf(entry.stop);
      entry.stop = entry.make(this.#db) ?? null;
    }
  }

  /** The live things stopped, the lock let go of (the database's close). */
  async close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#stop.abort();
    if (this.#retry !== null) clearTimeout(this.#retry);
    for (const entry of this.#lives) stopOf(entry.stop);
    this.#lives.clear();
    // An ask on its way is cut short by the abort: waited for, so nothing of it outlives the close — a lock it was
    // granted meanwhile is let go of by `#granted`.
    await this.#asking;
    const held = this.#held;
    this.#held = null;
    if (held !== null) await held.release();
  }
}

module.exports = { Maintenance };
