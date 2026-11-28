'use strict';

const { SyncomError, DataError } = require('./errors.js');
const { fsiNamespace } = require('./engine.js');
const { randomText } = require('./random.js');
// Exclusive open. Two storages over one directory would both read the log's
// vector and both mint the next `origin:seq` — the same number for two
// different ops, which a peer drops as a duplicate and nothing ever
// reconciles. So a directory is held by one instance at a time: through the
// Web Locks API where there is one (the browser releases it when the tab
// dies), through the `lock.json` key of the database's root namespace
// otherwise. Requires errors.js and engine.js only: shared code.

const LOCK_FILE = 'lock.json';
// The one opener taking a stale lock over holds this key while it does (made exclusively, stale like a lock).
const TAKEOVER_FILE = 'lock.json.takeover';
const DEFAULT_STALE = 30 * 60 * 1000;

const locked = (path, why = 'is locked by another instance') =>
  new SyncomError(`Storage at ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path });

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

// A lockfile is stale when its process is gone, or — when that cannot be
// told — when it is older than `staleAfter`.
const stale = (lock, staleAfter) => {
  const owner = alive(lock.pid);
  if (owner !== null) return !owner;
  return typeof lock.since !== 'number' || Date.now() - lock.since > staleAfter;
};

// The lockfile's text, or null when there is none.
const readRaw = (store) => store.get(LOCK_FILE);

const parseLock = (raw) => {
  if (raw === null) return null;
  try {
    const lock = JSON.parse(raw);
    return typeof lock === 'object' && lock !== null ? lock : null;
  } catch {
    return null;
  }
};

const readLock = async (store) => parseLock(await readRaw(store));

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
const webLock = (locks, name, path, mode, timeout, given) => {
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
        reject(timer?.aborted ? locked(path, `is still locked after ${timeout} ms`) : error);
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
// process gone, or past `staleAfter`), removed if it is still the same and tried once more.
const takeGuard = async (store, body, staleAfter) => {
  if (await createKey(store, TAKEOVER_FILE, body)) return true;
  const raw = await store.get(TAKEOVER_FILE);
  const guard = parseLock(raw);
  if (guard !== null && !stale(guard, staleAfter)) return false;
  if (raw !== null && (await store.get(TAKEOVER_FILE)) === raw) await store.remove(TAKEOVER_FILE);
  return createKey(store, TAKEOVER_FILE, body);
};

// One try at a lock that is free or stale (`raw` the file as read, null for none): whether this opener holds it now.
// A free lock is an exclusive create, which one opener alone wins. A stale or unreadable one is taken over by one
// opener at a time, under the guard: two that read the same stale lock once both "removed it" — the second removing
// the lock the first had just made — and both held the database. Under the guard the file is removed only if it is
// still the one read, then created.
const claimLock = async (store, raw, body, staleAfter) => {
  if (raw === null) return createKey(store, LOCK_FILE, body);
  if (!(await takeGuard(store, body, staleAfter))) return false;
  try {
    if ((await readRaw(store)) === raw) await store.remove(LOCK_FILE);
    return await createKey(store, LOCK_FILE, body);
  } finally {
    await store.remove(TAKEOVER_FILE);
  }
};

/**
 * Holds `path` for this instance: `{ release() }`. `mode` is `'fail'` (an
 * `Error` with `code: 'ALX_ERR_LOCKED'` when another instance holds it) or `'wait'`
 * (poll until it is free or stale — or `timeout` ms have passed, then
 * `ALX_ERR_LOCKED` too). The store must have `create` (exclusive), so two
 * openers racing for a free lock lose deterministically: without it each
 * wrote the lock, read its own back and both held it, so such a store is
 * refused (`ALX_ERR_LOCK_UNSUPPORTED`; `lock: false` opens without a lock).
 * `store` is the database's root namespace (src/engine.js `kvNamespace`); an
 * `fsi` with the `path` as its directory is taken instead where one is given.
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
}) => {
  const lockStore = store ?? fsiNamespace(fsi, path);
  // Web Locks only where a lock outlives nothing but the tab: Node has a
  // `navigator.locks` too, scoped to one process, which is not what two
  // processes over one directory need.
  const isInBrowser = typeof globalThis.self !== 'undefined' || typeof globalThis.window !== 'undefined';
  const locks = isInBrowser ? globalThis.navigator?.locks : null;
  if (locks && typeof locks.request === 'function') {
    const lock = await webLock(locks, `syncom:${path}`, path, mode, timeout, signal);
    if (lock === null) throw locked(path);
    return lock;
  }
  if (typeof lockStore.create !== 'function') {
    throw new DataError(
      `Storage at ${path} cannot be locked: its backend has no exclusive create (lock: false opens it)`,
      {
        code: 'ALX_ERR_LOCK_UNSUPPORTED',
        details: { path },
      },
    );
  }
  const id = random();
  const pid = globalThis.process?.pid ?? null;
  const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  const holder = {
    release: async () => {
      const now = await readLock(lockStore);
      if (now?.id === id) await lockStore.remove(LOCK_FILE);
    },
  };
  for (;;) {
    if (signal?.aborted) throw signal.reason;
    const raw = await readRaw(lockStore);
    const current = parseLock(raw);
    if (current === null || stale(current, staleAfter)) {
      const body = JSON.stringify({ pid, id, since: Date.now() });
      if (await claimLock(lockStore, raw, body, staleAfter)) return holder;
    } else if (mode === 'fail') {
      throw locked(path);
    }
    if (Date.now() >= deadlineMs) throw locked(path, `is still locked after ${timeout} ms`);
    // Jittered, so openers waiting on one lock do not poll it in step.
    await sleep(poll * (0.75 + Math.random() / 2), signal);
  }
};

module.exports = { LOCK_FILE, acquireLock };
