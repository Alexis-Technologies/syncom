'use strict';

const { SyncomError, DataError } = require('./errors.js');
const { fsiNamespace } = require('./engine.js');
const { randomText } = require('./random.js');
const { processInfo } = require('./runtime.js');
// Exclusive open. Two storages over one directory would both read the log's
// vector and both mint the next `origin:seq` — the same number for two
// different ops, which a peer drops as a duplicate and nothing ever
// reconciles. So a directory is held by one instance at a time: through the
// Web Locks API in a browser (the browser releases it when the tab dies),
// through the `lock.json` key of the database's root namespace otherwise —
// Node's `navigator.locks` is one THREAD's (a worker's lock is not seen by
// another thread of the process: verified on 24.14), so it holds nothing here.
//
// The lock key is a lease. `lock.json` is made once, exclusively, and never
// written again: `{ id, pid, threadId, host, started, since, ttl }`. Its holder
// beats under a key of its own (`lock.<id>.beat`, `{ at }`) every third of
// `ttl` — a key no one else writes, so a beat never lays itself over a lock
// another opener took (the kv has no compare-and-set). A lock is stale when
// its process is known gone (another pid of this host, dead; this very pid
// with another start time: the pid's last incarnation, a container restarted
// with the same pid), or when it was not beaten for `ttl` (a worker thread
// that died or was terminated, a pid another process took, another host).
// The holder fences itself: a beat that failed is `late` and tried again
// every `poll` ms; two thirds of `ttl` without one that landed — a blocked
// event loop, a laptop that slept, a clock that jumped, which `check()` tells
// before every write — is a beat no longer safe to lay plainly (an opener may
// be taking the lock over this very moment), so the holder takes its lock
// again under the takeover's guard, which is the exclusive step a taker needs
// too: the lock and its beat still its own, it beats there and goes on (the
// writes waited); the guard or the lock another opener's, the lease is lost,
// once. The lease is keyed (`acquireKey`): the database's lock is it over the
// root's `lock.json`, a named lock (src/named-lock.js) over a key of the
// `locks` namespace. Requires errors.js, engine.js, random.js and runtime.js
// only: shared code.

const LOCK_FILE = 'lock.json';
// The one opener taking a stale lock over holds this key while it does (made exclusively, stale like a lock).
const TAKEOVER_FILE = 'lock.json.takeover';
const BEAT_PREFIX = 'lock.';
const BEAT_SUFFIX = '.beat';
const DEFAULT_STALE = 30 * 1000;
// The namespace of the named locks (src/named-lock.js): a holder's, never copied.
const LOCKS_NAMESPACE = 'locks';
// Two start times of one process, read in two threads, differ by a rounding at most; two incarnations of a pid by
// the restart between them, which takes longer than this.
const STARTED_SLACK = 1000;

/** The key a holder of the database's lock beats under. */
const beatKeyOf = (id) => `${BEAT_PREFIX}${id}${BEAT_SUFFIX}`;

// The keys of the database's lock, in the root namespace.
const ROOT_KEYS = Object.freeze({ lock: LOCK_FILE, guard: TAKEOVER_FILE, beat: beatKeyOf });

/** Whether `key` of the root namespace is the lock's: the lock, the takeover's guard, a holder's beat. */
const isLockKey = (key) =>
  key === LOCK_FILE || key === TAKEOVER_FILE || (key.startsWith(BEAT_PREFIX) && key.endsWith(BEAT_SUFFIX));

const locked = (path, why = 'is locked by another instance') =>
  new SyncomError(`Storage at ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path });

const leaseLost = (path, reason, cause) =>
  new SyncomError(
    `Storage at ${path}: the lock was ${reason === 'taken' ? 'taken by another instance' : 'not renewed in time'}`,
    {
      code: 'ALX_ERR_LEASE_LOST',
      path,
      reason,
      cause,
    },
  );

// An owner id no other opener draws: the time it was made, and random text of the platform's generator.
const random = () => `${Date.now().toString(36)}${randomText(12)}`;

// Whether the process that wrote a lockfile is still running: true, false,
// or null when there is no way to tell (no pid, or no `process.kill`).
const alive = (pid) => {
  const kill = globalThis.process?.kill;
  if (!Number.isInteger(pid) || typeof kill !== 'function') return null;
  try {
    kill.call(globalThis.process, pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const isPositive = (value) => typeof value === 'number' && value > 0;

// Whether a lock (or the takeover's guard) is stale, judged by `me` — this process: `{ pid, host, started }` —
// with `beat` the holder's last beat as read (null for none) and `staleAfter` the opener's own lease where the lock
// names none. A lock of another host is judged by its beat alone: its pid says nothing here.
const stale = (lock, beat, staleAfter, me) => {
  const ttl = isPositive(lock.ttl) ? lock.ttl : staleAfter;
  const last = typeof beat?.at === 'number' ? beat.at : lock.since;
  const isAged = typeof last !== 'number' || Date.now() - last > ttl;
  const isOtherHost = typeof lock.host === 'string' && typeof me.host === 'string' && lock.host !== me.host;
  if (isOtherHost) return isAged;
  if (lock.pid !== me.pid) return alive(lock.pid) === false || isAged;
  const isEarlierIncarnation =
    typeof lock.started === 'number' &&
    typeof me.started === 'number' &&
    Math.abs(lock.started - me.started) > STARTED_SLACK;
  return isEarlierIncarnation || isAged;
};

const parseLock = (raw) => {
  if (raw === null) return null;
  try {
    const lock = JSON.parse(raw);
    return typeof lock === 'object' && lock !== null ? lock : null;
  } catch {
    return null;
  }
};

// The lock as read: its text, what it parses to, and the text of its holder's beat (null for none).
const readState = async (store, keys) => {
  const raw = await store.get(keys.lock);
  const lock = parseLock(raw);
  const beatRaw = typeof lock?.id === 'string' ? await store.get(keys.beat(lock.id)) : null;
  return { raw, lock, beatRaw, beat: parseLock(beatRaw) };
};

// A pause the open's signal cuts short, its timer and listener let go of either way.
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return void resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

// Web Locks: `request` holds the lock for as long as the callback's promise
// is pending; `ifAvailable` answers with `null` instead of waiting, and a
// wait ends with `timeout` (the request's signal aborts: ALX_ERR_LOCKED, as
// the poll's deadline says it) — it once waited forever, whatever was asked.
const webLock = (locks, name, mode, timeout, given, stillLocked) => {
  const held = Promise.withResolvers();
  const isTimed = mode === 'wait' && Number.isFinite(timeout);
  const timer = isTimed ? AbortSignal.timeout(timeout) : null;
  const waits = [];
  if (timer !== null) waits.push(timer);
  if (given) waits.push(given);
  const signal = waits.length === 0 ? undefined : AbortSignal.any(waits);
  const options = mode === 'fail' ? { ifAvailable: true } : { signal };
  return new Promise((resolve, reject) => {
    locks
      .request(name, options, (lock) => {
        if (lock === null) return void resolve(null);
        resolve({ release: async () => held.resolve() });
        return held.promise;
      })
      .catch((error) => {
        if (given?.aborted) return void reject(given.reason);
        reject(timer?.aborted ? stillLocked() : error);
      });
  });
};

// An exclusive create of `key`: whether this opener made it.
const createKey = async (store, key, body) => {
  try {
    await store.create(key, body);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return false;
  }
};

// The takeover's guard, made exclusively; one an opener left as it died mid-takeover is stale like a lock (its
// process gone, or past its `ttl`), removed if it is still the same and tried once more.
const takeGuard = async (store, key, body, staleAfter, me) => {
  if (await createKey(store, key, body)) return true;
  const raw = await store.get(key);
  const guard = parseLock(raw);
  if (guard !== null && !stale(guard, null, staleAfter, me)) return false;
  if (raw !== null && (await store.get(key)) === raw) await store.remove(key);
  return createKey(store, key, body);
};

// One try at a lock that is free or stale (`seen` the lock as read): whether this opener holds it now. A free lock
// is an exclusive create, which one opener alone wins. A stale or unreadable one is taken over by one opener at a
// time, under the guard: two that read the same stale lock once both "removed it" — the second removing the lock
// the first had just made — and both held the database. Under the guard the lock is removed only if it and its
// holder's beat are still the ones read (a beat that landed since says its holder lives), with that beat, then made.
const claimLock = async (store, keys, seen, body, staleAfter, me) => {
  if (seen.raw === null) return createKey(store, keys.lock, body);
  if (!(await takeGuard(store, keys.guard, body, staleAfter, me))) return false;
  try {
    const now = await readState(store, keys);
    if (now.raw !== seen.raw || now.beatRaw !== seen.beatRaw) return false;
    await store.remove(keys.lock);
    if (typeof seen.lock?.id === 'string') await store.remove(keys.beat(seen.lock.id)).catch(() => {});
    return await createKey(store, keys.lock, body);
  } finally {
    await store.remove(keys.guard);
  }
};

// Web Locks only where a lock outlives nothing but the tab: Node's `navigator.locks` is a thread's.
const webLocks = () => {
  const isInBrowser = typeof globalThis.self !== 'undefined' || typeof globalThis.window !== 'undefined';
  const locks = isInBrowser ? globalThis.navigator?.locks : null;
  return locks && typeof locks.request === 'function' ? locks : null;
};

const unsupported = (message, details) => new DataError(message, { code: 'ALX_ERR_LOCK_UNSUPPORTED', details });

// Whether the lease over `keys` of `store` is a live holder's now: read, never taken — what an opener that must not
// take the lock asks (several writers of one writer's lock, one writer of the slots).
const peekKey = async ({ store, keys, staleAfter = DEFAULT_STALE }) => {
  const info = processInfo();
  const me = { pid: globalThis.process?.pid ?? null, host: info.host, started: info.started };
  const seen = await readState(store, keys);
  return seen.lock !== null && !stale(seen.lock, seen.beat, staleAfter, me);
};

/** The names Web Locks holds now (`locks.query()`); none where the platform does not say. */
const webHeld = async (locks) => {
  const names = [];
  if (typeof locks.query !== 'function') return names;
  const { held = [] } = await locks.query();
  for (let i = 0; i < held.length; i++) names.push(held[i].name);
  return names;
};

/** Whether the database at `path` is held by one writer now: its lock read (Web Locks asked), never taken. */
const peekLock = async ({ store, path, staleAfter = DEFAULT_STALE }) => {
  const locks = webLocks();
  if (locks === null) return peekKey({ store, keys: ROOT_KEYS, staleAfter });
  return (await webHeld(locks)).indexOf(`syncom:${path}`) !== -1;
};

// The lease over the `keys` of `store` — the database's lock, or a named one: polled while another holds it under
// 'wait', its holder's lease once this opener made it. `errors` says what the lock is: `held()`, `still(timeout)`,
// `lost(path, reason, cause)`.
const acquireKey = async ({ store, keys, path, mode, staleAfter, poll, timeout, signal, onLost, errors }) => {
  const id = random();
  const info = processInfo();
  const me = { pid: globalThis.process?.pid ?? null, host: info.host, started: info.started };
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  for (;;) {
    if (signal?.aborted) throw signal.reason;
    const seen = await readState(store, keys);
    if (seen.lock === null || stale(seen.lock, seen.beat, staleAfter, me)) {
      const body = JSON.stringify({
        id,
        pid: me.pid,
        threadId: info.threadId,
        host: me.host,
        started: me.started,
        since: Date.now(),
        ttl: staleAfter,
      });
      if (await claimLock(store, keys, seen, body, staleAfter, me)) {
        return new KvLease({ store, keys, lostOf: errors.lost, path, id, ttl: staleAfter, poll, onLost, me });
      }
    } else if (mode === 'fail') {
      throw errors.held();
    }
    if (Date.now() >= deadlineMs) throw errors.still(timeout);
    // Jittered, so openers waiting on one lock do not poll it in step; never past the deadline.
    await sleep(Math.min(poll * (0.75 + Math.random() / 2), deadlineMs - Date.now()), signal);
  }
};

// The lease this opener holds once it made the lock: beaten every third of `ttl` on a timer that keeps no process
// alive; `check()` is whether it may write now — `true`, `false` once lost (taken, or a reclaim that failed: told to
// `onLost` once), or a promise of the answer while it takes the lock again past the fence; `subscribe` hears every
// beat (`renewed`) and the first failure of a run (`late`), `expiresAt` when the lock lapses unless beaten again,
// `halt()` stops the beats and keeps the lock.
class KvLease {
  #store;
  #keys;
  #lostOf;
  #path;
  #id;
  #ttl;
  #poll;
  #onLost;
  #me;
  #fence;
  #listeners = new Set();
  #lastRenewed = Date.now();
  #isHolding = true;
  #isLate = false;
  // The beat on its way, awaited by `halt()`: a beat that lands after a sweep would make the directory again.
  #inflight = null;
  // The lock taken again under the guard, past the fence: what every write waits for meanwhile.
  #reclaiming = null;
  #timer = null;

  constructor({ store, keys, lostOf, path, id, ttl, poll, onLost, me }) {
    this.#store = store;
    this.#keys = keys;
    this.#lostOf = lostOf;
    this.#path = path;
    this.#id = id;
    this.#ttl = ttl;
    this.#poll = poll;
    this.#onLost = onLost;
    this.#me = me;
    this.#fence = Math.floor((ttl * 2) / 3);
    this.#schedule(this.#interval());
  }

  /** The owner id the lock names. */
  get id() {
    return this.#id;
  }

  get expiresAt() {
    return this.#isHolding ? this.#lastRenewed + this.#ttl : null;
  }

  check() {
    if (!this.#isHolding) return false;
    if (this.#reclaiming === null && Date.now() - this.#lastRenewed <= this.#fence) return true;
    return this.#reclaim();
  }

  /** Stops beating without letting go — before a sweep takes the directory — once the beat on its way is done. */
  async halt() {
    this.#stop();
    await this.#inflight;
    await this.#reclaiming;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async release() {
    const wasHolding = this.#isHolding;
    this.#stop();
    await this.#inflight;
    await this.#reclaiming;
    this.#listeners.clear();
    const current = parseLock(await this.#store.get(this.#keys.lock));
    const isOurs = current?.id === this.#id;
    if (isOurs) await this.#store.remove(this.#keys.lock);
    if (wasHolding || isOurs) await this.#store.remove(this.#keys.beat(this.#id)).catch(() => {});
  }

  #interval() {
    return Math.max(1, Math.floor(this.#ttl / 3));
  }

  #tell(event) {
    for (const listener of this.#listeners) listener(event);
  }

  #stop() {
    this.#isHolding = false;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #lost(reason, cause) {
    if (!this.#isHolding) return;
    this.#stop();
    if (this.#onLost !== null) this.#onLost(this.#lostOf(this.#path, reason, cause));
  }

  #schedule(ms) {
    if (!this.#isHolding) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#beat(), ms);
    this.#timer.unref?.();
  }

  #beat() {
    this.#timer = null;
    if (!this.#isHolding || this.#inflight !== null || this.#reclaiming !== null) return;
    if (Date.now() - this.#lastRenewed > this.#fence) return void this.#reclaim();
    this.#inflight = this.#beatOnce().finally(() => {
      this.#inflight = null;
    });
  }

  #renewed(at) {
    this.#lastRenewed = at;
    this.#isLate = false;
    this.#tell({ state: 'renewed' });
    this.#schedule(this.#interval());
  }

  async #beatOnce() {
    try {
      const current = parseLock(await this.#store.get(this.#keys.lock));
      if (!this.#isHolding) return;
      if (current?.id !== this.#id) return void this.#lost('taken', null);
      const at = Date.now();
      await this.#store.put(this.#keys.beat(this.#id), JSON.stringify({ at }));
      if (this.#isHolding) this.#renewed(at);
    } catch (error) {
      this.#failed(error);
    }
  }

  // A beat that failed: tried again every `poll` ms, the first of a run told as `late`; past the fence, taken again.
  #failed(error) {
    if (!this.#isHolding) return;
    if (!this.#isLate) {
      this.#isLate = true;
      this.#tell({ state: 'late', error });
    }
    if (Date.now() - this.#lastRenewed > this.#fence) return void this.#reclaim();
    this.#schedule(this.#poll);
  }

  // Past the fence: the lock taken again under the guard, once, whoever asks meanwhile waiting for the answer.
  #reclaim() {
    if (this.#reclaiming !== null) return this.#reclaiming;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#reclaiming = (async () => {
      await this.#inflight;
      return this.#reclaimOnce();
    })().finally(() => {
      this.#reclaiming = null;
    });
    return this.#reclaiming;
  }

  async #reclaimOnce() {
    const me = this.#me;
    const guard = JSON.stringify({ id: this.#id, pid: me.pid, host: me.host, started: me.started, since: Date.now() });
    try {
      // A taker that judged this lock stale needs the guard too: whoever makes it first decides.
      if (!(await takeGuard(this.#store, this.#keys.guard, guard, this.#ttl, me))) {
        this.#lost('taken', null);
        return false;
      }
      try {
        const current = parseLock(await this.#store.get(this.#keys.lock));
        if (current?.id !== this.#id) {
          this.#lost('taken', null);
          return false;
        }
        const at = Date.now();
        await this.#store.put(this.#keys.beat(this.#id), JSON.stringify({ at }));
        if (!this.#isHolding) return false;
        this.#renewed(at);
        return true;
      } finally {
        await this.#store.remove(this.#keys.guard);
      }
    } catch (error) {
      this.#lost('late', error);
      return false;
    }
  }
}

/**
 * Holds `path` for this instance: a lease (`{ release(), check(), halt(), subscribe(), expiresAt }`). `mode` is `'fail'`
 * (an `Error` with `code: 'ALX_ERR_LOCKED'` when another instance holds it) or `'wait'` (poll until it is free or
 * stale — or `timeout` ms have passed, then `ALX_ERR_LOCKED` too). The store must have `create` (exclusive), so two
 * openers racing for a free lock lose deterministically: without it each wrote the lock, read its own back and both
 * held it, so such a store is refused (`ALX_ERR_LOCK_UNSUPPORTED`; `lock: false` opens without a lock). `store` is
 * the database's root namespace (src/engine.js `kvNamespace`); an `fsi` with the `path` as its directory is taken
 * instead where one is given. `staleAfter` is the lease's length (30 s): what this holder promises to beat within,
 * and what a lock that names none is judged by. `onLost(error)` hears once that the lease went (ALX_ERR_LEASE_LOST).
 */
const acquireLock = async ({
  store,
  fsi,
  path,
  mode,
  staleAfter = DEFAULT_STALE,
  poll = 100,
  timeout = Infinity,
  signal = null,
  onLost = null,
}) => {
  const errors = {
    held: () => locked(path),
    still: (ms) => locked(path, `is still locked after ${ms} ms`),
    lost: leaseLost,
  };
  const locks = webLocks();
  if (locks !== null) {
    const lock = await webLock(locks, `syncom:${path}`, mode, timeout, signal, () => errors.still(timeout));
    if (lock === null) throw errors.held();
    return lock;
  }
  const lockStore = store ?? fsiNamespace(fsi, path);
  if (typeof lockStore.create !== 'function') {
    const message = `Storage at ${path} cannot be locked: its backend has no exclusive create (lock: false opens it)`;
    throw unsupported(message, { path });
  }
  return acquireKey({
    store: lockStore,
    keys: ROOT_KEYS,
    path,
    mode,
    staleAfter,
    poll,
    timeout,
    signal,
    onLost,
    errors,
  });
};

module.exports = {
  LOCK_FILE,
  TAKEOVER_FILE,
  DEFAULT_STALE,
  LOCKS_NAMESPACE,
  beatKeyOf,
  isLockKey,
  parseLock,
  sleep,
  webLock,
  webLocks,
  unsupported,
  peekKey,
  webHeld,
  peekLock,
  acquireKey,
  acquireLock,
};
