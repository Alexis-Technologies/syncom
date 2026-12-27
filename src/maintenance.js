'use strict';

// The maintenance of a database: what writes for it as a whole — a tombstone cleanup, a pipeline, a connector —
// runs on one instance. With one writer that is the writer (`alone`); with several (`writers: 'many'`) it is the
// holder of the named lock `@maintenance` (src/named-lock.js), asked for in the background from the first live thing
// on, held while it can be, asked for again once lost — the same shape a shared database's leader has (`db`,
// `isLeader()`, `live(make)`), so `cleanup(db, { leader: db.maintenance })`, a pipeline and a connector take it as
// they take `openShared()`'s: every live thing is made again over the database at every change of the lock, and
// does its work only while `isLeader()`. A live thing is the application's code: one that throws as it is made
// again, or as it is stopped, is its own failure — said (`maintenance.live.failed`, `maintenance.stop.failed`) and
// left without a stop, the others made as ever; it once ended the walk, left every live thing after it unmade and
// went up as an unhandled rejection. No requires.

// How long a failed ask waits before the next, in ms.
const RETRY = 1000;

// What `live()`'s `make` answered: a stop function, or a promise of one — called once it is there.
const callStop = (fn) => (typeof fn === 'function' ? fn() : null);
const NOOP = () => {};

class Maintenance {
  #db;
  #acquire;
  #logger;
  #told;
  #held = null;
  #lives = new Set();
  #asking = null;
  #retry = null;
  #isClosed = false;
  // How often the lock changed hands here: granted, or lost.
  #changes = 0;
  // The asks that failed in a row, said once.
  #failures = 0;
  // Cuts an ask that waits short at the close.
  #stop = new AbortController();

  // `acquire(onLost, signal)` holds the lock (or rejects); null: this instance is the database's one writer, always
  // leading. `told(isLeader)` hears every change of the lock (the database's telemetry).
  constructor(db, acquire, logger, told = NOOP) {
    this.#db = db;
    this.#acquire = acquire;
    this.#logger = logger;
    this.#told = told;
  }

  get db() {
    return this.#db;
  }

  /** Whether the maintenance is this instance's now. */
  isLeader() {
    return this.#acquire === null ? !this.#isClosed : this.#held !== null;
  }

  /** Where the maintenance stands: whether this instance leads, how often the lock changed hands here, how many live things follow it. */
  stats() {
    return { leader: this.isLeader(), changes: this.#changes, live: this.#lives.size };
  }

  /** `make(db)` now and again at every change of the lock; answers what stops it for good. */
  live(make) {
    // The first making is its caller's own call: a throw of it is the caller's to hear.
    const entry = { make, stop: make(this.#db) ?? null };
    this.#heed(entry.stop);
    this.#lives.add(entry);
    this.#ask();
    return () => {
      if (this.#lives.delete(entry)) this.#stopOf(entry.stop);
    };
  }

  // A stop a making promised: its failure is said now, whoever stops it later.
  #heed(stop) {
    if (stop === null || typeof stop.then !== 'function') return;
    stop.then(NOOP, (error) => this.#logger.warn({ event: 'maintenance.live.failed', err: error }));
  }

  // What a making answered, called: a stop that throws — at once, or once its promise answered — is said.
  #stopOf(stop) {
    const failed = (error) => this.#logger.warn({ event: 'maintenance.stop.failed', err: error });
    try {
      if (typeof stop === 'function') stop();
      else if (stop !== null && typeof stop?.then === 'function') stop.then(callStop, NOOP).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  #ask() {
    if (this.#acquire === null || this.#asking !== null || this.#held !== null || this.#isClosed) return;
    this.#asking = this.#acquire((error) => this.#lost(error), this.#stop.signal)
      .then(
        (lock) => this.#granted(lock),
        (error) => {
          this.#asking = null;
          if (this.#isClosed) return;
          // Said once a run of failures (once a second it was 3 600 lines an hour while the medium was away), and
          // its end said too (`maintenance.ask.recovered`).
          this.#failures++;
          if (this.#failures === 1) this.#logger.warn({ event: 'maintenance.ask.failed', err: error });
          this.#retry = setTimeout(() => this.#ask(), RETRY);
          this.#retry.unref?.();
        },
      )
      // What a grant runs is contained where it runs (`#changed`); this is the last word on the chain, so nothing of
      // it is ever an unhandled rejection.
      .catch((error) => this.#logger.warn({ event: 'maintenance.live.failed', err: error }));
  }

  #granted(lock) {
    this.#asking = null;
    if (this.#isClosed) return void lock.release().catch(NOOP);
    if (this.#failures > 0) this.#logger.info({ event: 'maintenance.ask.recovered', failures: this.#failures });
    this.#failures = 0;
    this.#held = lock;
    this.#changed(lock.token ?? null, null, null);
    return undefined;
  }

  #lost(error = null) {
    this.#held = null;
    if (this.#isClosed) return;
    this.#changed(null, 'lost', error);
    this.#ask();
  }

  /**
   * The lead given up — the instance lost the slot it writes through (src/database.js `#lostLease`): it writes
   * nothing more, and another instance takes the lock. Its live things stop; it asks for the lock no more.
   */
  async giveUp(error = null) {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#stop.abort();
    if (this.#retry !== null) clearTimeout(this.#retry);
    await this.#asking;
    const held = this.#held;
    this.#held = null;
    if (held !== null) {
      this.#changes++;
      this.#logger.info({ event: 'maintenance.leader', leader: false, token: null, reason: 'lease', err: error });
      this.#tellSafely(false);
      for (const entry of this.#lives) this.#stopOf(entry.stop);
      try {
        await held.release();
      } catch (cause) {
        this.#logger.warn({ event: 'maintenance.stop.failed', err: cause });
      }
    }
    for (const entry of this.#lives) entry.stop = null;
  }

  #tellSafely(isLeader) {
    try {
      this.#told(isLeader);
    } catch (error) {
      this.#logger.warn({ event: 'maintenance.told.failed', err: error });
    }
  }

  // The lock changed hands — said (`maintenance.leader`, a loss with its `reason` and `err`) — and every live
  // thing is stopped and made again over it, each on its own: one that throws is said and left without a stop, the
  // rest made as ever.
  #changed(token, reason, cause) {
    this.#changes++;
    const isLeader = this.#held !== null;
    if (reason === null) this.#logger.info({ event: 'maintenance.leader', leader: isLeader, token });
    else this.#logger.info({ event: 'maintenance.leader', leader: isLeader, token, reason, err: cause });
    this.#tellSafely(isLeader);
    for (const entry of this.#lives) {
      this.#stopOf(entry.stop);
      try {
        entry.stop = entry.make(this.#db) ?? null;
        this.#heed(entry.stop);
      } catch (error) {
        entry.stop = null;
        this.#logger.warn({ event: 'maintenance.live.failed', err: error });
      }
    }
  }

  /** The live things stopped, the lock let go of (the database's close). */
  async close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#stop.abort();
    if (this.#retry !== null) clearTimeout(this.#retry);
    for (const entry of this.#lives) this.#stopOf(entry.stop);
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
