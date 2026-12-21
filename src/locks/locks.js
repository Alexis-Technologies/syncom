'use strict';

// Named locks (@alexify/syncom/locks): `createDatabase({ plugins: [locks] })` hands the core `db.locks`, Web Locks'
// shape over the database's medium — `request(name, [options], fn)` holds the name while `fn` runs, `query()` says
// what this instance holds and waits for. One lock of a name at a time among every instance over the medium: Web
// Locks in a browser, the engine's own where it has one (MongoDB's `mutex`), else the `locks` kv namespace, held as
// the database's lock is (src/named-lock.js `acquireNamed`: a lease beaten by its holder, stale by its process or by its
// beat). Every grant hands a fencing token above every one before. In one instance, the requests of a name queue
// (FIFO), as Web Locks' do; a request from inside `fn` of the same name would wait for itself, and is an
// ArgumentError where there is an async context (Node). A lock lost while held aborts `lock.signal`, and `request()`
// rejects with the loss whatever `fn` answered; `close()` aborts what waits and what is held. A name leaves nothing
// here once it is let go of — one async context tells every name's `fn` apart (it was a context a name, kept for
// good: 434 B a name) — and the count the medium keeps of it goes once nobody asked for the name in a week
// (`sweepCounts`, at the first release here and every 256th). Requires named-lock.js, errors.js, runtime.js and
// symbols.js only.

const { isLockName, acquireNamed, namedErrors, sweepCounts } = require('../named-lock.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { taskScope } = require('../runtime.js');
const { SOURCE } = require('../symbols.js');

const DEFAULT_TIMEOUT = 60_000;
// How many releases between two sweeps of the counts nobody asked for in a week.
const SWEEP_EVERY = 256;
// The longest period a timer takes, in ms.
const MAX_TIMER = 2 ** 31 - 1;
const OPTIONS = new Set(['ifAvailable', 'timeout', 'signal']);
// What `/shared` asks for a lock store over a handle of the engine of its own: `locks[OVER](db)`.
const OVER = Symbol.for('syncom.locks.over');

const closed = () => new SyncomError('Storage is closed', { code: 'ALX_ERR_CLOSED' });

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSignal = (value) => typeof value?.aborted === 'boolean' && typeof value.addEventListener === 'function';

// A request's options checked, the defaults filled in.
const optionsOf = (given) => {
  if (!isPlainObject(given)) throw new ArgumentError('locks.request(name, options, fn): options is an object');
  for (const key of Object.keys(given)) {
    if (!OPTIONS.has(key)) throw new ArgumentError(`locks.request(): unknown option '${key}'`);
  }
  const { ifAvailable = false, timeout = DEFAULT_TIMEOUT, signal } = given;
  if (typeof ifAvailable !== 'boolean') throw new ArgumentError('locks.request(): ifAvailable is a boolean');
  if (typeof timeout !== 'number' || !(timeout >= 0)) {
    throw new ArgumentError('locks.request(): timeout is a number of ms (Infinity waits for good)');
  }
  if (signal !== undefined && !isSignal(signal)) throw new ArgumentError('locks.request(): signal is an AbortSignal');
  return { ifAvailable, timeout, signal };
};

// The turn of a name in this instance: once `prior` settled, or `late()` past the deadline, or the reason of `stop`.
const waitTurn = (prior, deadlineMs, stop, late) =>
  new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => done(reject, stop.reason);
    const done = (settle, value) => {
      if (timer !== null) clearTimeout(timer);
      stop.removeEventListener('abort', onAbort);
      settle(value);
    };
    if (stop.aborted) return void reject(stop.reason);
    stop.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(deadlineMs)) {
      timer = setTimeout(() => done(reject, late()), Math.max(0, deadlineMs - Date.now()));
    }
    // A turn's promise only ever resolves: the one before let go, whatever its `fn` did.
    const turned = () => done(resolve);
    prior.then(turned, turned);
  });

// The lease a named lock is held by: the database's own `lock.staleAfter` and `lock.poll`.
const leaseOf = (lock) => ({ staleAfter: lock?.staleAfter ?? 30_000, poll: lock?.poll ?? 100 });

// The same of a `lock` option nobody checked yet (a shared database's own, where its instance follows): each a
// number a timer takes.
const checkedLease = (lock) => {
  const lease = leaseOf(lock);
  for (const key of ['staleAfter', 'poll']) {
    if (!Number.isInteger(lease[key]) || lease[key] < 1 || lease[key] > MAX_TIMER) {
      throw new ArgumentError(`locks: lock.${key} is a number of ms, 1 to ${MAX_TIMER}`);
    }
  }
  return lease;
};

// How a hold ended: let go of, lost (another instance took it, its renewals gave up), or let go of by the close —
// `closed`: every lock held at a deploy's close was counted `lost`, and an alert on lost locks went off at each.
const endOf = (record) => {
  if (record.lost === null) return 'released';
  return record.lost?.code === 'ALX_ERR_CLOSED' ? 'closed' : 'lost';
};

class Locks {
  #db;
  #path;
  #lease;
  #logger;
  // The database's telemetry writer, asked for when a lock is timed (`() => writer | null`): never by a lock's name.
  #otel;
  // The queue of a name in this instance: the promise its last request's turn settles.
  #lanes = new Map();
  // What this instance holds, by name, in the order it was granted.
  #held = new Map();
  // The requests waiting, in the order they came.
  #pending = new Set();
  // The async context of every `fn`, its name the frame's tag: what tells a request from inside its own `fn`.
  #scope = taskScope();
  // How many locks were let go of here, and the sweep they are due (one at a time).
  #released = 0;
  // The release at which the next sweep runs.
  #sweepAt = 0;
  #sweeping = null;
  #closing = new AbortController();
  #isClosed = false;

  constructor({ db, path, lease, logger, otel }) {
    this.#db = db;
    this.#path = path;
    this.#lease = lease;
    this.#logger = logger;
    this.#otel = otel;
  }

  /**
   * Holds `name` while `fn(lock)` runs (`lock`: `{ name, token, signal }`; null under `ifAvailable` where the name is
   * held) and answers what `fn` answers. `options`: `{ ifAvailable, timeout = 60 000, signal }`.
   */
  request(name, options, fn) {
    const given = typeof options === 'function' ? {} : options;
    const run = typeof options === 'function' ? options : fn;
    try {
      // A name that starts with `@` is syncom's own: a slot of several writers (`@slot.<n>`), the maintenance.
      if (!isLockName(name) || name.charCodeAt(0) === 64) {
        throw new ArgumentError(
          'locks.request(name): a name is letters, digits, _ @ - . (128 at most, no leading . or @)',
        );
      }
      if (typeof run !== 'function') throw new ArgumentError('locks.request(name, [options], fn): fn is a function');
      return this.#request(name, optionsOf(given ?? {}), run);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * What this instance holds (`{ name, token, since, expiresAt }`, in the order granted: `since` when, `expiresAt`
   * when its lease lapses unless renewed — null where a lock is never lost, Web Locks) and waits for
   * (`{ name, since }`, as asked: `since` when).
   */
  query() {
    const held = [];
    for (const record of this.#held.values()) {
      const expiresAt = record.lease.expiresAt ?? null;
      held.push({ name: record.name, token: record.token, since: record.since, expiresAt });
    }
    const pending = [];
    for (const waiting of this.#pending) pending.push({ name: waiting.name, since: waiting.since });
    return { held, pending };
  }

  /** How many names this instance holds and how many requests wait — `db.stats().locks`: numbers, never a name. */
  stats() {
    return { held: this.#held.size, pending: this.#pending.size };
  }

  /** Every request waiting rejected ALX_ERR_CLOSED, every lock held aborted with it and let go of. */
  async close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    const error = closed();
    this.#closing.abort(error);
    const held = [];
    for (const record of this.#held.values()) held.push(record);
    for (let i = 0; i < held.length; i++) {
      this.#lose(held[i], error);
      await this.#release(held[i]);
    }
    // A sweep under way reads the medium its owner closes next.
    await this.#sweeping;
  }

  /**
   * The same locks over another handle of the engine (`/shared`'s own): a store of its own, closed by its owner.
   * `lock` is the lease its owner was asked for (`openShared({ lock })`): a follower's own database is opened
   * without one, and held `shared.locks` by the default lease whatever the application said.
   */
  [OVER](db, lock) {
    const lease = lock === undefined ? this.#lease : checkedLease(lock);
    return new Locks({ db, path: this.#path, lease, logger: this.#logger, otel: this.#otel });
  }

  async #request(name, options, fn) {
    if (this.#isClosed) throw closed();
    if (this.#scope.holds(name)) {
      throw new ArgumentError(`locks.request(${name}) from inside its own fn would wait for itself`);
    }
    // Held or asked for here: not available, whatever the medium says.
    if (options.ifAvailable && this.#lanes.has(name)) return fn(null);
    const prior = this.#lanes.get(name);
    const turn = Promise.withResolvers();
    const lane = prior === undefined ? turn.promise : prior.then(() => turn.promise);
    this.#lanes.set(name, lane);
    const waiting = { name, since: Date.now() };
    this.#pending.add(waiting);
    let record = null;
    try {
      record = await this.#acquire(name, options, prior);
    } finally {
      this.#pending.delete(waiting);
      if (record === null) this.#leave(name, lane, turn);
    }
    if (record === null) return fn(null);
    try {
      return await this.#run(record, fn);
    } finally {
      this.#leave(name, lane, turn);
    }
  }

  #leave(name, lane, turn) {
    turn.resolve();
    if (this.#lanes.get(name) === lane) this.#lanes.delete(name);
  }

  // The lock taken from the medium once this instance's turn came: the record held, or null where `ifAvailable`
  // found it held.
  async #acquire(name, { ifAvailable, timeout, signal }, prior) {
    const errors = namedErrors(this.#path, name);
    const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
    const stop = signal === undefined ? this.#closing.signal : AbortSignal.any([this.#closing.signal, signal]);
    // No time left to wait (`timeout: 0`): one try, and a name held is the timeout's answer.
    let isOneTry = ifAvailable;
    const askedMs = Date.now();
    try {
      if (prior !== undefined) await waitTurn(prior, deadlineMs, stop, () => errors.still(timeout));
      if (stop.aborted) throw stop.reason;
      const left = Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : Infinity;
      if (left <= 0) isOneTry = true;
      const record = { name, token: 0, lease: null, controller: new AbortController(), lost: null, isReleased: false };
      record.since = 0;
      record.lease = await acquireNamed({
        db: this.#db,
        path: this.#path,
        name,
        mode: isOneTry ? 'fail' : 'wait',
        staleAfter: this.#lease.staleAfter,
        poll: this.#lease.poll,
        timeout: Math.max(0, left),
        signal: stop,
        onLost: (error) => this.#lose(record, error),
      });
      record.token = record.lease.token;
      record.since = Date.now();
      this.#timed('wait', record.since - askedMs, 'granted');
      if (this.#isClosed) {
        await this.#release(record);
        throw closed();
      }
      this.#held.set(name, record);
      return record;
    } catch (error) {
      const isHeld = error?.code === 'ALX_ERR_LOCKED';
      // How the wait ended: the medium's failure alone is an `error` — the caller's signal is `aborted`, a close
      // `closed` (an alert on errors went off at every deploy, and at every request a caller cut short).
      let result = 'error';
      if (isHeld) result = ifAvailable ? 'unavailable' : 'timeout';
      else if (this.#closing.signal.aborted) result = 'closed';
      else if (signal?.aborted) result = 'aborted';
      this.#timed('wait', Date.now() - askedMs, result);
      if (!isHeld) throw error;
      if (ifAvailable) return null;
      // The time its caller asked for, whichever medium gave the wait up: an engine's own lease and a port said
      // what was LEFT of it when they were asked — "still held after 39 ms" of a timeout of 40. Who holds it, and
      // why the medium said so (MongoDB's `busy`), as the medium's refusal names them.
      throw errors.still(timeout, error.holder ?? null, error.reason ?? null);
    }
  }

  // How long a request waited, or a lock was held, by how it ended — recorded where the database has telemetry.
  #timed(phase, elapsed, result) {
    const otel = this.#otel();
    if (otel?.enabled) otel.recordLock(phase, elapsed, result);
  }

  // The lock held as a span where the database has telemetry — `syncom.lock`, from the grant to the release, what
  // `fn` writes its children — its name an identity key (off under `includeIdentity: false`), how it ended its result.
  #run(record, fn) {
    const otel = this.#otel();
    if (!otel?.enabled) return this.#hold(record, fn);
    const attributes = { 'syncom.lock.name': record.name, 'syncom.lock.token': record.token };
    return otel.withSpan('syncom.lock', attributes, async (handle) => {
      try {
        const value = await this.#hold(record, fn);
        otel.endSpan(handle, { 'syncom.result': 'released' });
        return value;
      } catch (error) {
        const result = endOf(record);
        // A lock the database's close let go of is no failure of the span.
        if (result !== 'closed') otel.recordError(handle, error);
        otel.endSpan(handle, { 'syncom.result': result });
        throw error;
      }
    });
  }

  // `fn` under the lock, in the name's async context; the lock let go of once it settled, and its loss said over
  // whatever `fn` answered.
  async #hold(record, fn) {
    const lock = Object.freeze({ name: record.name, token: record.token, signal: record.controller.signal });
    let value;
    let failure = null;
    let isFailed = false;
    try {
      value = await this.#scope.run(() => fn(lock), record.name);
    } catch (error) {
      failure = error;
      isFailed = true;
    }
    await this.#release(record);
    if (record.lost !== null) throw record.lost;
    if (isFailed) throw failure;
    return value;
  }

  #lose(record, error) {
    if (record.lost !== null) return;
    record.lost = error;
    record.controller.abort(error);
  }

  async #release(record) {
    if (this.#held.get(record.name) === record) this.#held.delete(record.name);
    if (record.isReleased) return;
    record.isReleased = true;
    if (record.since > 0) this.#timed('held', Date.now() - record.since, endOf(record));
    try {
      await record.lease.release();
    } catch (error) {
      // The medium failed: the lock is stale once its beats stop, or its lease lapses.
      this.#logger.warn({ event: 'locks.release.failed', lock: record.name, err: error });
    }
    // The first release here, then once as many releases went by as the namespace held keys at the last sweep (256 at
    // least): a database of many names (a lock an order) keeps the counts of a week's, whichever process let them go —
    // and a sweep every 256th release read every count each time, G² / 256 reads for G names.
    const release = this.#released++;
    if (release >= this.#sweepAt && this.#sweeping === null && !this.#isClosed) {
      this.#sweeping = this.#sweep(release);
    }
  }

  // The counts of the names nobody asked for in a week, out of the medium; never a release's failure. The next sweep
  // counts from the release that began this one, never from when it ended (the releases go on meanwhile).
  async #sweep(release) {
    try {
      const { removed, listed } = await sweepCounts({ db: this.#db });
      this.#sweepAt = release + Math.max(SWEEP_EVERY, listed);
      if (removed > 0) this.#logger.debug({ event: 'locks.swept', path: this.#path, count: removed });
    } catch (error) {
      this.#sweepAt = release + SWEEP_EVERY;
      this.#logger.warn({ event: 'locks.sweep.failed', err: error });
    } finally {
      this.#sweeping = null;
    }
  }
}

/** The plugin: `db.locks`, the named locks of a database over its medium. */
const locks = Object.freeze({
  name: 'locks',
  setup: ({ db, path, settings, logger, storage }) => ({
    // The writer is the database's, read through its seam when a lock is timed: it is not there yet at the setup.
    locks: new Locks({ db, path, lease: leaseOf(settings.lock), logger, otel: () => storage[SOURCE]?.otel ?? null }),
  }),
});

module.exports = { locks };
